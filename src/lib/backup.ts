/**
 * Backup service — full PostgreSQL 17 and object-storage backup.
 *
 * Production: PostgreSQL plain-SQL dump plus product-media and Supabase Storage tarballs, all checksummed.
 * Development fallback: JSON export of an explicit critical-table allowlist.
 *
 * Production never silently falls back to the partial JSON snapshot.
 * Backups are saved to BACKUP_DIR (default: ./backups/ relative to project root).
 * Old backups are automatically cleaned up (keep last 30 days).
 *
 * Each backup is recorded in MaintenanceLog table.
 */
import { spawn } from "child_process";
import { createHash, createHmac } from "crypto";
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { createGzip } from "zlib";
import { pipeline } from "stream/promises";

const PROJECT_ROOT = process.env.CONDITERA_PROJECT_ROOT || process.cwd();
const BACKUP_DIR = process.env.BACKUP_DIR || join(PROJECT_ROOT, "backups");
const BACKUP_RETENTION_DAYS = 30;

interface BackupResult {
  success: boolean;
  backupPath: string;
  backupSizeBytes: number;
  tablesCount: number;
  recordsExported: number;
  durationMs: number;
  errorMessage?: string;
  mediaBackupPaths?: string[];
  remoteBackupPaths?: string[];
}

/**
 * Run a full database backup.
 * DEPLOY-01 §10:
 *   1. Production requires BACKUP_DATABASE_URL plus pg_dump and psql.
 *   2. Production also requires both mounted object-storage roots; missing roots fail the backup.
 * Production never falls back to a partial JSON snapshot, even when a legacy opt-in flag is present.
 * A partial JSON export is never represented as a full production backup.
 */
export async function runFullBackup(): Promise<BackupResult> {
  const startTime = Date.now();
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  // pg_dump must connect directly to PostgreSQL, never through transaction-pooling PgBouncer.
  const production = process.env.NODE_ENV === "production";
  const databaseUrl = production
    ? process.env.BACKUP_DATABASE_URL
    : process.env.BACKUP_DATABASE_URL || process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;

  if (!existsSync(/* turbopackIgnore: true */ BACKUP_DIR)) {
    mkdirSync(/* turbopackIgnore: true */ BACKUP_DIR, { recursive: true, mode: 0o700 });
  }
  try { chmodSync(BACKUP_DIR, 0o700); } catch { /* mounted directory permissions may be managed by the host */ }

  if (databaseUrl && /^postgres(?:ql)?:\/\//.test(databaseUrl) && await hasPgDump()) {
    try {
      return await pgDumpBackup(databaseUrl, timestamp, startTime);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("[backup] full backup pipeline failed:", message);
      if (production) {
        return failedBackup(startTime, "Full production backup pipeline failed (database, media, offsite upload or restore prerequisites): " + message);
      }
    }
  } else if (production) {
    return failedBackup(
      startTime,
      "Full PostgreSQL backup requires BACKUP_DATABASE_URL and the pg_dump/psql client tools; partial JSON export is disabled in production."
    );
  }

  // JSON export is retained only as a development/explicitly enabled fallback.
  return await jsonExportBackup(timestamp, startTime);
}

/**
 * Restore the just-created SQL dump into the dedicated PostgreSQL 17 cluster.
 * This is part of the production backup success contract, not a manual follow-up.
 */
export async function verifyFullBackupRestore(backupPath: string): Promise<void> {
  if (process.env.NODE_ENV !== "production") return;
  if (!process.env.BACKUP_RESTORE_DATABASE_URL) {
    throw new Error("BACKUP_RESTORE_DATABASE_URL is required for production restore verification");
  }
  const verifierPath = join(PROJECT_ROOT, "scripts", "ops", "backup-verify-restore.mjs");
  if (!existsSync(verifierPath)) {
    throw new Error("Full restore verifier is missing from the production image: " + verifierPath);
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [verifierPath], {
      env: {
        ...process.env,
        BACKUP_VERIFY_PATH: backupPath,
        BACKUP_REQUIRE_FULL_RESTORE: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      const output = Buffer.concat([...stdout, ...stderr]).toString("utf8").slice(-12000);
      console.info("[backup] isolated restore verification output:\\n" + output);
      if (code === 0) resolve();
      else reject(new Error("Isolated PostgreSQL 17 restore verification failed (exit " + code + "): " + output));
    });
  });
}

function failedBackup(startTime: number, errorMessage: string): BackupResult {
  return {
    success: false,
    backupPath: "",
    backupSizeBytes: 0,
    tablesCount: 0,
    recordsExported: 0,
    durationMs: Date.now() - startTime,
    errorMessage,
  };
}

/** Require both dump and restore clients; a backup without a restore tool is not certifiable. */
async function hasPgDump(): Promise<boolean> {
  try {
    for (const command of ["pg_dump", "psql"]) {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(/* turbopackIgnore: true */ command, ["--version"], { stdio: "ignore" });
        child.once("error", reject);
        child.once("close", (code) => code === 0 ? resolve() : reject(new Error(command + " unavailable")));
      });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Full PostgreSQL backup via plain SQL dump + gzip.
 * The dump connects with BACKUP_DATABASE_URL, bypassing PgBouncer and using a dedicated read-only backup role.
 */
function parsePgConnectionUrl(value: string): {
  args: string[];
  env: NodeJS.ProcessEnv;
} {
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("Backup connection URL must use postgres:// or postgresql://");
  }
  const username = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!url.hostname || !username || !password || !database) {
    throw new Error("BACKUP_DATABASE_URL must include host, username, password and database");
  }

  const env: NodeJS.ProcessEnv = { ...process.env, PGPASSWORD: password };
  const sslMode = url.searchParams.get("sslmode");
  const sslRootCert = url.searchParams.get("sslrootcert");
  const sslCert = url.searchParams.get("sslcert");
  const sslKey = url.searchParams.get("sslkey");
  if (sslMode) env.PGSSLMODE = sslMode;
  if (sslRootCert) env.PGSSLROOTCERT = sslRootCert;
  if (sslCert) env.PGSSLCERT = sslCert;
  if (sslKey) env.PGSSLKEY = sslKey;

  return {
    args: [
      "--host", url.hostname,
      "--port", url.port || "5432",
      "--username", username,
      "--dbname", database,
      "--no-owner",
      "--no-privileges",
    ],
    env,
  };
}

async function pgDumpBackup(
  databaseUrl: string,
  timestamp: string,
  startTime: number
): Promise<BackupResult> {
  const filename = "backup-" + timestamp + ".sql.gz";
  const filepath = join(/* turbopackIgnore: true */ BACKUP_DIR, filename);
  const stderr: Buffer[] = [];
  const connection = parsePgConnectionUrl(databaseUrl);
  const child = spawn(
    "pg_dump",
    connection.args,
    { stdio: ["ignore", "pipe", "pipe"], env: connection.env }
  );
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));

  const exitPromise = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("pg_dump exited with code " + code + ": " + Buffer.concat(stderr).toString("utf8").slice(0, 1200)));
    });
  });

  try {
    const outputPromise = pipeline(child.stdout, createGzip(), createWriteStream(filepath, { mode: 0o600 }));
    await Promise.all([outputPromise, exitPromise]);

    const mediaBackupPaths = await createMediaBackups(timestamp);
    const { getPool } = await import("@/lib/postgrest/pool");
    const pool = getPool();
    const countResult = await pool.query(
      "SELECT count(*)::int AS count FROM pg_tables " +
      "WHERE schemaname NOT IN ('pg_catalog', 'information_schema') " +
      "AND schemaname NOT LIKE 'pg_toast%'"
    );
    const tablesCount = Number(countResult.rows[0]?.count ?? 0);
    chmodSync(filepath, 0o600);
    const stats = statSync(/* turbopackIgnore: true */ filepath);
    const mediaBytes = mediaBackupPaths.reduce((sum, path) => sum + statSync(path).size, 0);
    const completeManifestPath = join(BACKUP_DIR, "backup-" + timestamp + "-complete-manifest.json");
    const allArtifacts = [filepath, ...mediaBackupPaths].map((path) => ({
      filename: path.slice(path.lastIndexOf("/") + 1),
      sizeBytes: statSync(path).size,
      sha256: "",
    }));
    for (let index = 0; index < allArtifacts.length; index++) allArtifacts[index].sha256 = await sha256File([filepath, ...mediaBackupPaths][index]);
    writeFileSync(completeManifestPath, JSON.stringify({
      format: "conditera-full-backup-v1",
      createdAt: new Date().toISOString(),
      databaseEngine: "PostgreSQL 17",
      artifacts: allArtifacts,
    }, null, 2) + "\n", { mode: 0o600 });
    const remoteBackupPaths = await uploadBackupArtifacts([filepath, ...mediaBackupPaths, completeManifestPath], timestamp);
    const durationMs = Date.now() - startTime;

    console.info(
      "[backup] full pg_dump completed: " + filename +
      " (" + (stats.size / 1024 / 1024).toFixed(2) + " MB, " +
      tablesCount + " tables, " + durationMs + "ms)"
    );

    return {
      success: true,
      backupPath: filepath,
      backupSizeBytes: stats.size + mediaBytes + statSync(completeManifestPath).size,
      tablesCount,
      recordsExported: 0,
      durationMs,
      mediaBackupPaths: [...mediaBackupPaths, completeManifestPath],
      remoteBackupPaths,
    };
  } catch (error) {
    child.kill();
    try { unlinkSync(/* turbopackIgnore: true */ filepath); } catch { /* partial file cleanup */ }
    for (const artifact of readdirSync(/* turbopackIgnore: true */ BACKUP_DIR).filter((name) => name.startsWith("backup-" + timestamp))) {
      try { unlinkSync(join(/* turbopackIgnore: true */ BACKUP_DIR, artifact)); } catch { /* partial artifact cleanup */ }
    }
    throw error;
  }
}

/**
 * Upload backup artifacts to an S3-compatible object store using AWS Signature V4.
 * Production requires independent storage; no credentials or provider are hard-coded.
 */
function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

function awsEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    "%" + char.charCodeAt(0).toString(16).toUpperCase()
  );
}

async function uploadS3Object(filepath: string, objectKey: string): Promise<string> {
  const endpointValue = process.env.BACKUP_S3_ENDPOINT!;
  const bucket = process.env.BACKUP_S3_BUCKET!;
  const region = process.env.BACKUP_S3_REGION || "eu-central-1";
  const accessKey = process.env.BACKUP_S3_ACCESS_KEY_ID!;
  const secretKey = process.env.BACKUP_S3_SECRET_ACCESS_KEY!;
  const endpoint = new URL(endpointValue);
  if (process.env.NODE_ENV === "production" && endpoint.protocol !== "https:") {
    throw new Error("BACKUP_S3_ENDPOINT must use HTTPS in production");
  }
  const keyPath = objectKey.split("/").map(awsEncode).join("/");
  const basePath = endpoint.pathname.replace(/\/$/, "");
  const canonicalUri = basePath + "/" + awsEncode(bucket) + "/" + keyPath;
  const url = new URL(endpoint.origin + canonicalUri);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = await sha256File(filepath);
  const host = url.host;
  const canonicalHeaders = "host:" + host + "\n" +
    "x-amz-content-sha256:" + payloadHash + "\n" +
    "x-amz-date:" + amzDate + "\n";
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = ["PUT", url.pathname, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = dateStamp + "/" + region + "/s3/aws4_request";
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonicalRequest).digest("hex")].join("\n");
  const dateKey = hmac("AWS4" + secretKey, dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, "s3");
  const signingKey = hmac(serviceKey, "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  const authorization = "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + scope +
    ", SignedHeaders=" + signedHeaders + ", Signature=" + signature;
  const stream = createReadStream(filepath);
  const response = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: authorization,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      "content-type": "application/octet-stream",
      "content-length": String(statSync(filepath).size),
    },
    body: stream as unknown as BodyInit,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error("S3 backup upload failed (" + response.status + "): " + detail);
  }

  // A successful PUT response alone is not proof that the remote object is readable
  // or byte-identical. Read it back and compare the streamed SHA-256 and byte count.
  const emptyHash = createHash("sha256").digest("hex");
  const verifyDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const verifyStamp = verifyDate.slice(0, 8);
  const verifyHeaders = "host:" + host + "\n" +
    "x-amz-content-sha256:" + emptyHash + "\n" +
    "x-amz-date:" + verifyDate + "\n";
  const verifySignedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const verifyCanonicalRequest = ["GET", url.pathname, "", verifyHeaders, verifySignedHeaders, emptyHash].join("\n");
  const verifyScope = verifyStamp + "/" + region + "/s3/aws4_request";
  const verifyStringToSign = [
    "AWS4-HMAC-SHA256",
    verifyDate,
    verifyScope,
    createHash("sha256").update(verifyCanonicalRequest).digest("hex"),
  ].join("\n");
  const verifyDateKey = hmac("AWS4" + secretKey, verifyStamp);
  const verifyRegionKey = hmac(verifyDateKey, region);
  const verifyServiceKey = hmac(verifyRegionKey, "s3");
  const verifySigningKey = hmac(verifyServiceKey, "aws4_request");
  const verifySignature = createHmac("sha256", verifySigningKey).update(verifyStringToSign).digest("hex");
  const verifyAuthorization = "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + verifyScope +
    ", SignedHeaders=" + verifySignedHeaders + ", Signature=" + verifySignature;
  const downloaded = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: verifyAuthorization,
      "x-amz-content-sha256": emptyHash,
      "x-amz-date": verifyDate,
    },
  });
  if (!downloaded.ok || !downloaded.body) {
    const detail = downloaded.ok ? "response body is empty" : (await downloaded.text()).slice(0, 500);
    throw new Error("S3 backup read-after-write verification failed (" + downloaded.status + "): " + detail);
  }
  const remoteHash = createHash("sha256");
  let remoteBytes = 0;
  const reader = downloaded.body.getReader();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      remoteHash.update(chunk.value);
      remoteBytes += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const actualRemoteHash = remoteHash.digest("hex");
  const expectedBytes = statSync(filepath).size;
  if (remoteBytes !== expectedBytes || actualRemoteHash !== payloadHash) {
    throw new Error(
      "S3 backup read-after-write mismatch: expected " + expectedBytes + " bytes/" + payloadHash +
      ", received " + remoteBytes + " bytes/" + actualRemoteHash
    );
  }
  console.info("[backup] S3 object read-after-write verified: " + objectKey + " (" + remoteBytes + " bytes)");
  return "s3://" + bucket + "/" + objectKey;
}

async function uploadBackupArtifacts(paths: string[], timestamp: string): Promise<string[]> {
  const configured = [
    process.env.BACKUP_S3_ENDPOINT,
    process.env.BACKUP_S3_BUCKET,
    process.env.BACKUP_S3_ACCESS_KEY_ID,
    process.env.BACKUP_S3_SECRET_ACCESS_KEY,
  ].every((value) => Boolean(value && value.trim()));
  if (!configured) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("Production backup requires BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY for off-host copies");
    }
    return [];
  }
  const prefix = (process.env.BACKUP_S3_PREFIX || "conditera/").replace(/^\/+|\/+$/g, "");
  const remote: string[] = [];
  for (const filepath of paths) {
    const filename = filepath.slice(filepath.lastIndexOf("/") + 1);
    const key = [prefix, timestamp, filename].filter(Boolean).join("/");
    remote.push(await uploadS3Object(filepath, key));
  }
  console.info("[backup] uploaded " + remote.length + " artifacts to independent S3 storage");
  return remote;
}

/**
 * Snapshot both mounted object stores alongside the database dump.
 * A production backup is incomplete if either configured storage mount is absent.
 */
async function sha256File(filepath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const input = createReadStream(filepath);
    input.on("data", (chunk) => hash.update(chunk));
    input.once("error", reject);
    input.once("end", resolve);
  });
  return hash.digest("hex");
}

async function createTarArchive(root: string, destination: string): Promise<void> {
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error("Required backup storage directory is unavailable: " + root);
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn("tar", ["-czf", destination, "-C", root, "."], { stdio: ["ignore", "ignore", "pipe"] });
    const stderr: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => code === 0
      ? resolve()
      : reject(new Error("tar archive failed for " + root + ": " + Buffer.concat(stderr).toString("utf8").slice(0, 1000))));
  });
  chmodSync(destination, 0o600);
  await new Promise<void>((resolve, reject) => {
    const verify = spawn("tar", ["-tzf", destination], { stdio: "ignore" });
    verify.once("error", reject);
    verify.once("close", (code) => code === 0
      ? resolve()
      : reject(new Error("tar archive integrity check failed: " + destination)));
  });
}

async function createMediaBackups(timestamp: string): Promise<string[]> {
  const roots = [
    { key: "productMedia", env: "PRODUCT_MEDIA_ROOT", fallback: "/app/storage" },
    { key: "supabaseStorage", env: "SUPABASE_STORAGE_BACKUP_ROOT", fallback: "/app/supabase-storage" },
  ];
  const manifest: Record<string, unknown> = {
    format: "conditera-media-backup-v1",
    createdAt: new Date().toISOString(),
    databaseEngine: "PostgreSQL 17",
    artifacts: {},
  };
  const paths: string[] = [];
  for (const item of roots) {
    const root = process.env[item.env] || (process.env.NODE_ENV === "production" ? item.fallback : "");
    if (!root) continue;
    const filename = "backup-" + timestamp + "-" + item.key + ".tar.gz";
    const filepath = join(BACKUP_DIR, filename);
    await createTarArchive(root, filepath);
    const stats = statSync(filepath);
    (manifest.artifacts as Record<string, unknown>)[item.key] = {
      filename,
      sizeBytes: stats.size,
      sha256: await sha256File(filepath),
    };
    paths.push(filepath);
  }
  if (process.env.NODE_ENV === "production" && paths.length !== roots.length) {
    throw new Error("Production backup requires both product media and Supabase Storage snapshots");
  }
  if (paths.length > 0) {
    const manifestPath = join(BACKUP_DIR, "backup-" + timestamp + "-manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    paths.push(manifestPath);
  }
  return paths;
}

/**
 * JSON export backup — real rows from the explicit critical-table allowlist.
 * This is a development fallback, not a full production database backup.
 */
const BACKUP_TABLES = [
  "profiles",
  "user_roles",
  "confectioners",
  "products",
  "orders",
  "order_items",
  "cart_items",
  "reviews",
  "video_reviews",
  "promotions",
  "recipes",
  "recipe_marketplace",
  "recipe_purchases",
  "chat_rooms",
  "chat_messages",
  "payments",
  "financial_audit_log",
  "inventory_items",
  "inventory_movements",
  "stock_movements",
  "cms_pages",
  "cms_blocks",
  "banners",
  "site_settings",
  "nav_menu_items",
  "loyalty_transactions",
  "notifications",
  "audit_log",
  "domain_events",
  "ops_tasks",
  "maintenance_logs",
  "app_incidents",
  "app_error_events",
] as const;

async function jsonExportBackup(
  timestamp: string,
  startTime: number
): Promise<BackupResult> {
  const filename = "backup-" + timestamp + ".json.gz";
  const filepath = join(/* turbopackIgnore: true */ BACKUP_DIR, filename);

  console.info("[backup] Starting partial JSON export -> " + filepath);

  const { getPool } = await import("@/lib/postgrest/pool");
  const pool = getPool();

  const tables: Record<string, unknown[]> = {};
  const warnings: string[] = [];
  let totalRecords = 0;
  let successfulTables = 0;

  for (const name of BACKUP_TABLES) {
    try {
      const res = await pool.query('SELECT * FROM public."' + name + '" LIMIT 200000');
      const records = (res.rows ?? []) as unknown[];
      tables[name] = records;
      totalRecords += records.length;
      successfulTables += 1;
      console.info("  ✓ " + name + ": " + records.length + " records");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      warnings.push(name + ": skipped (" + msg.slice(0, 120) + ")");
      console.warn("  ⚠ " + name + ": skipped");
      tables[name] = [];
    }
  }

  if (successfulTables === 0) {
    throw new Error("JSON backup failed: no tables readable (" + warnings.slice(0, 3).join("; ") + ")");
  }

  const jsonData = JSON.stringify({
    metadata: {
      timestamp: new Date().toISOString(),
      version: "2.0",
      format: "json-tables",
      tablesCount: successfulTables,
      tablesRequested: BACKUP_TABLES.length,
      totalRecords,
      databaseType: "postgresql",
      warnings,
    },
    tables,
  });

  const gzip = createGzip();
  const writeStream = createWriteStream(/* turbopackIgnore: true */ filepath);
  const { Readable } = await import("stream");
  await pipeline(Readable.from(jsonData), gzip, writeStream);

  const stats = statSync(/* turbopackIgnore: true */ filepath);
  const durationMs = Date.now() - startTime;

  console.info(
    "[backup] partial JSON export completed: " + filename +
    " (" + (stats.size / 1024).toFixed(1) + " KB, " + totalRecords + " records, " + durationMs + "ms)"
  );

  return {
    success: true,
    backupPath: filepath,
    backupSizeBytes: stats.size,
    tablesCount: successfulTables,
    recordsExported: totalRecords,
    durationMs,
  };
}

/**
 * Delete backups older than BACKUP_RETENTION_DAYS.
 * Returns count of deleted files.
 */
export async function cleanupOldBackups(): Promise<number> {
  if (!existsSync(/* turbopackIgnore: true */ BACKUP_DIR)) return 0;

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - BACKUP_RETENTION_DAYS);

  const files = readdirSync(/* turbopackIgnore: true */ BACKUP_DIR);
  let deleted = 0;

  for (const file of files) {
    const filepath = join(/* turbopackIgnore: true */ BACKUP_DIR, file);
    try {
      const stats = statSync(/* turbopackIgnore: true */ filepath);
      if (stats.mtime < cutoff) {
        unlinkSync(/* turbopackIgnore: true */ filepath);
        deleted++;
        console.info(`[backup] deleted old backup: ${file}`);
      }
    } catch (e) {
      // skip
    }
  }

  return deleted;
}

/**
 * List all existing backups (for admin panel display).
 */
export async function listBackups(): Promise<
  Array<{
    filename: string;
    sizeBytes: number;
    createdAt: Date;
  }>
> {
  if (!existsSync(/* turbopackIgnore: true */ BACKUP_DIR)) return [];

  const files = readdirSync(/* turbopackIgnore: true */ BACKUP_DIR);
  return files
    .filter((f) => f.startsWith("backup-"))
    .map((file) => {
      const filepath = join(/* turbopackIgnore: true */ BACKUP_DIR, file);
      const stats = statSync(/* turbopackIgnore: true */ filepath);
      return {
        filename: file,
        sizeBytes: stats.size,
        createdAt: stats.mtime,
      };
    })
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}
