#!/usr/bin/env node
/**
 * Verify a full PostgreSQL dump by restoring it into a disposable database.
 * JSON exports are explicitly reported as PARTIAL because they contain only
 * an allowlisted subset of rows and do not recreate the original schema.
 */
import { readFileSync, existsSync, createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { spawn } from "node:child_process";
import pg from "pg";
import { createGunzip, gunzipSync } from "node:zlib";
import { pipeline } from "node:stream/promises";

function loadDbUrl() {
  // Verify against the exact direct PostgreSQL endpoint used by pg_dump.
  // DATABASE_URL may point at a transaction pooler and must not silently become the source of truth.
  if (process.env.BACKUP_DATABASE_URL) return process.env.BACKUP_DATABASE_URL;
  if (process.env.PGURL) return process.env.PGURL;
  if (process.env.DIRECT_DATABASE_URL) return process.env.DIRECT_DATABASE_URL;
  if (process.env.DATABASE_URL && /^postgres(?:ql)?:\/\//.test(process.env.DATABASE_URL)) return process.env.DATABASE_URL;
  for (const file of [".env.local", ".env", ".env.production"]) {
    if (!existsSync(file)) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    for (const key of ["DIRECT_DATABASE_URL", "DATABASE_URL"]) {
      const line = lines.find((value) => value.startsWith(key + "="));
      if (line) return line.slice(key.length + 1).trim().replace(/^["']|["']$/g, "");
    }
  }
  return "postgresql://postgres@127.0.0.1:54329/conditera";
}

function cleanLibpqUrl(value) {
  const url = new URL(value);
  url.searchParams.delete("schema");
  url.searchParams.delete("pgbouncer");
  return url;
}

const DATABASE_URL = cleanLibpqUrl(loadDbUrl()).toString();
const parsed = new URL(DATABASE_URL);
const RESTORE_DATABASE_URL = cleanLibpqUrl(process.env.BACKUP_RESTORE_DATABASE_URL || DATABASE_URL).toString();
const restoreAdminUrl = new URL(RESTORE_DATABASE_URL);
restoreAdminUrl.pathname = "/postgres";
const RESTORE_ADMIN_URL = restoreAdminUrl.toString();

const RESTORE_DB = process.env.BACKUP_RESTORE_DB_NAME || ("conditera_restore_verify_" + Date.now());
// This verifier drops and recreates its disposable database. Refuse every name
// outside the dedicated namespace so a bad environment value cannot target
// postgres, the live application database, or an unrelated restore database.
if (!/^conditera_restore_verify_[a-zA-Z0-9_]+$/.test(RESTORE_DB)) {
  throw new Error("BACKUP_RESTORE_DB_NAME must use the dedicated conditera_restore_verify_ prefix");
}
const restoreUrl = new URL(RESTORE_DATABASE_URL);
restoreUrl.pathname = "/" + RESTORE_DB;
const RESTORE_URL = restoreUrl.toString();
// Keep the psql restore endpoint (which may use a different direct host/port)
// pointed at the exact same disposable database created and inspected above.
const restorePsqlUrl = new URL(cleanLibpqUrl(process.env.BACKUP_RESTORE_PSQL_URL || RESTORE_DATABASE_URL));
restorePsqlUrl.pathname = "/" + RESTORE_DB;
const RESTORE_PSQL_URL = restorePsqlUrl.toString();

let failures = 0;
function check(name, ok, detail = "") {
  console.log((ok ? "✓ " : "✗ ") + name + (detail ? " — " + detail : ""));
  if (!ok) failures++;
}

async function sha256File(filepath) {
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const input = createReadStream(filepath);
    input.on("data", (chunk) => hash.update(chunk));
    input.once("error", reject);
    input.once("end", resolve);
  });
  return hash.digest("hex");
}

async function verifySupabaseRuntimeManifest(sqlBackupPath) {
  const manifestPath = join(dirname(sqlBackupPath), "manifest.txt");
  if (!existsSync(manifestPath)) throw new Error("Supabase runtime backup manifest is missing: " + manifestPath);
  const values = new Map(
    readFileSync(manifestPath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.includes("="))
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)];
      })
  );
  const format = values.get("format");
  const supportedFormats = new Set([
    "postgresql-plain-sql-gzip+supabase-storage-tar-gzip",
    "postgresql-plain-sql-gzip+cluster-globals-gzip+supabase-storage-tar-gzip",
  ]);
  if (values.get("database") !== "conditera" || !supportedFormats.has(format)) {
    throw new Error("Unsupported Supabase runtime backup manifest");
  }
  const sourceVersion = String(values.get("postgres_server_version") || "");
  if (!/^(15|16|17)\\./.test(sourceVersion)) {
    throw new Error("Supabase runtime backup source must be PostgreSQL 15, 16 or 17; newer sources require a separate compatibility plan");
  }
  const databaseName = values.get("database_dump");
  const storageName = values.get("storage_archive");
  if (databaseName !== basename(sqlBackupPath) || storageName !== "storage-objects.tar.gz") {
    throw new Error("Supabase runtime manifest artifact names do not match the backup bundle");
  }
  const databasePath = join(dirname(sqlBackupPath), databaseName);
  const storagePath = join(dirname(sqlBackupPath), storageName);
  if (!existsSync(storagePath)) throw new Error("Supabase Storage archive is missing: " + storagePath);
  const expectedDatabaseSha = values.get("database_dump_sha256");
  const expectedStorageSha = values.get("storage_archive_sha256");
  if (!/^[a-f0-9]{64}$/.test(expectedDatabaseSha || "") || !/^[a-f0-9]{64}$/.test(expectedStorageSha || "")) {
    throw new Error("Supabase runtime manifest contains invalid SHA-256 values");
  }
  const actualDatabaseSha = await sha256File(databasePath);
  const actualStorageSha = await sha256File(storagePath);
  if (actualDatabaseSha !== expectedDatabaseSha) throw new Error("Supabase PostgreSQL dump checksum mismatch");
  if (actualStorageSha !== expectedStorageSha) throw new Error("Supabase Storage archive checksum mismatch");
  if (format === "postgresql-plain-sql-gzip+cluster-globals-gzip+supabase-storage-tar-gzip") {
    const globalsName = values.get("cluster_globals");
    const encryptedGlobalsName = values.get("cluster_globals_encrypted");
    const expectedGlobalsSha = values.get("cluster_globals_sha256");
    const expectedEncryptedGlobalsSha = values.get("cluster_globals_encrypted_sha256");
    if (globalsName !== "cluster-globals.sql.gz" || encryptedGlobalsName !== "cluster-globals.sql.gz.age") {
      throw new Error("Supabase runtime manifest contains invalid cluster-globals artifact names");
    }
    if (!/^[a-f0-9]{64}$/.test(expectedGlobalsSha || "") ||
        !/^[a-f0-9]{64}$/.test(expectedEncryptedGlobalsSha || "")) {
      throw new Error("Supabase runtime manifest contains invalid cluster-globals SHA-256 values");
    }
    const globalsPath = join(dirname(sqlBackupPath), globalsName);
    const encryptedGlobalsPath = join(dirname(sqlBackupPath), encryptedGlobalsName);
    if (!existsSync(globalsPath) || !existsSync(encryptedGlobalsPath)) {
      throw new Error("Supabase PostgreSQL cluster-globals backup or encrypted artifact is missing");
    }
    const actualGlobalsSha = await sha256File(globalsPath);
    const actualEncryptedGlobalsSha = await sha256File(encryptedGlobalsPath);
    if (actualGlobalsSha !== expectedGlobalsSha) throw new Error("Supabase PostgreSQL cluster-globals checksum mismatch");
    if (actualEncryptedGlobalsSha !== expectedEncryptedGlobalsSha) throw new Error("Encrypted PostgreSQL cluster-globals checksum mismatch");
    check("Supabase runtime manifest covers PostgreSQL cluster roles and grants", true, "plain and encrypted globals SHA-256 verified");
  }
  check("Supabase runtime manifest covers PG17 database + Storage", true, "database and Storage SHA-256 verified");
}

async function verifyFullArtifactManifest(sqlBackupPath) {
  const filename = basename(sqlBackupPath);
  const match = filename.match(/^(backup-.+)\.sql\.gz$/);
  if (!match) throw new Error("Cannot derive full-backup manifest name from SQL artifact");
  const manifestPath = join(dirname(sqlBackupPath), match[1] + "-complete-manifest.json");
  if (!existsSync(manifestPath)) throw new Error("Full backup manifest is missing: " + manifestPath);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.format !== "conditera-full-backup-v1" || manifest.databaseEngine !== "PostgreSQL 17") {
    throw new Error("Unsupported or invalid full backup manifest");
  }
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length < 3) {
    throw new Error("Full backup manifest does not contain SQL and both object-storage snapshots");
  }
  const listed = new Set();
  for (const artifact of manifest.artifacts) {
    if (!artifact || typeof artifact.filename !== "string" ||
        basename(artifact.filename) !== artifact.filename ||
        !/^[a-zA-Z0-9._-]+$/.test(artifact.filename) ||
        !/^[a-f0-9]{64}$/.test(artifact.sha256) ||
        !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 0) {
      throw new Error("Invalid artifact entry in full backup manifest");
    }
    if (listed.has(artifact.filename)) throw new Error("Duplicate artifact in full backup manifest: " + artifact.filename);
    listed.add(artifact.filename);
    const artifactPath = join(dirname(sqlBackupPath), artifact.filename);
    if (!existsSync(artifactPath)) throw new Error("Backup artifact is missing: " + artifact.filename);
    const actualSize = (await import("node:fs")).statSync(artifactPath).size;
    const actualHash = await sha256File(artifactPath);
    check("artifact size " + artifact.filename, actualSize === artifact.sizeBytes,
      "expected=" + artifact.sizeBytes + " actual=" + actualSize);
    check("artifact SHA-256 " + artifact.filename, actualHash === artifact.sha256);
    if (artifact.filename.endsWith(".tar.gz")) {
      await new Promise((resolve, reject) => {
        const child = spawn("tar", ["-tzf", artifactPath], { stdio: "ignore" });
        child.once("error", reject);
        child.once("close", (code) => code === 0 ? resolve() : reject(new Error("Media archive integrity check failed: " + artifact.filename)));
      });
      check("media archive readable " + artifact.filename, true);
    }
  }
  if (!listed.has(filename)) throw new Error("Full backup manifest does not include the SQL dump being restored");
  const requiredKinds = ["-productMedia.tar.gz", "-supabaseStorage.tar.gz"];
  for (const suffix of requiredKinds) {
    if (![...listed].some((name) => name.endsWith(suffix))) {
      throw new Error("Full backup manifest is missing required storage snapshot: " + suffix);
    }
  }
  check("full backup manifest covers SQL + product media + Supabase Storage", true, listed.size + " artifacts");
}

function quoteIdent(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}

async function assertSupportedSourcePostgres(connectionString, label) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const result = await client.query("SHOW server_version_num");
    const versionNum = Number(result.rows[0]?.server_version_num);
    check(label + " runs supported PostgreSQL 15–17", Number.isFinite(versionNum) && versionNum >= 150000 && versionNum < 180000, "server_version_num=" + versionNum);
    if (!(versionNum >= 150000 && versionNum < 180000)) {
      throw new Error(label + " must be PostgreSQL 15, 16 or 17; found server_version_num=" + versionNum);
    }
  } finally {
    await client.end();
  }
}

async function assertPostgres17(connectionString, label) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const result = await client.query("SHOW server_version_num");
    const versionNum = Number(result.rows[0]?.server_version_num);
    check(label + " runs PostgreSQL 17", Number.isFinite(versionNum) && versionNum >= 170000 && versionNum < 180000, "server_version_num=" + versionNum);
    if (!(versionNum >= 170000 && versionNum < 180000)) {
      throw new Error(label + " must be PostgreSQL 17; found server_version_num=" + versionNum);
    }
  } finally {
    await client.end();
  }
}

async function createDisposableDatabase() {
  const admin = new pg.Client({ connectionString: RESTORE_ADMIN_URL });
  await admin.connect();
  try {
    await admin.query("DROP DATABASE IF EXISTS " + quoteIdent(RESTORE_DB) + " WITH (FORCE)");
    await admin.query("CREATE DATABASE " + quoteIdent(RESTORE_DB) + " TEMPLATE template0");
    console.log("created disposable database " + RESTORE_DB);
  } finally {
    await admin.end();
  }
}

async function dropDisposableDatabase() {
  const admin = new pg.Client({ connectionString: RESTORE_ADMIN_URL });
  await admin.connect();
  try {
    await admin.query("DROP DATABASE IF EXISTS " + quoteIdent(RESTORE_DB) + " WITH (FORCE)");
    const result = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [RESTORE_DB]);
    check("disposable database removed; source database untouched", result.rows.length === 0);
  } finally {
    await admin.end();
  }
}

async function runPsqlRestore(backupPath) {
  const url = new URL(RESTORE_PSQL_URL);
  const password = decodeURIComponent(url.password);
  url.password = "";
  const env = { ...process.env };
  if (password) env.PGPASSWORD = password;

  const child = spawn(
    "psql",
    ["--no-psqlrc", "--set=ON_ERROR_STOP=1", "--dbname", url.toString()],
    { stdio: ["pipe", "inherit", "inherit"], env }
  );
  const exitPromise = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error("psql restore exited with code " + code)));
  });
  const inputPromise = pipeline(createReadStream(backupPath), createGunzip(), child.stdin);
  try {
    await Promise.all([inputPromise, exitPromise]);
  } catch (error) {
    child.kill();
    throw error;
  }
}

async function tableCounts(client) {
  const tables = await client.query(
    "SELECT n.nspname AS schema_name, c.relname AS table_name " +
    "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace " +
    "WHERE c.relkind IN ('r', 'p') " +
    "AND n.nspname NOT IN ('pg_catalog', 'information_schema') " +
    "AND n.nspname NOT LIKE 'pg_toast%' " +
    "AND n.nspname NOT LIKE 'pg_temp_%' " +
    "AND NOT EXISTS (SELECT 1 FROM pg_depend d " +
    "WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e') " +
    "ORDER BY n.nspname, c.relname"
  );
  const counts = new Map();
  for (const row of tables.rows) {
    const key = row.schema_name + "." + row.table_name;
    const result = await client.query(
      "SELECT count(*)::text AS count FROM " +
      quoteIdent(row.schema_name) + "." + quoteIdent(row.table_name)
    );
    counts.set(key, result.rows[0].count);
  }
  return counts;
}

async function verifySqlBackup(backupPath) {
  console.log("Backup format: full PostgreSQL SQL dump");
  let databaseCreated = false;
  try {
    await createDisposableDatabase();
    databaseCreated = true;
    console.log("restoring compressed SQL dump with psql...");
    await runPsqlRestore(backupPath);
    check("SQL dump restored into disposable database", true);

    const source = new pg.Client({ connectionString: DATABASE_URL });
    const restored = new pg.Client({ connectionString: RESTORE_URL });
    await source.connect();
    await restored.connect();
    try {
      console.log("comparing user-table sets and exact row counts...");
      const sourceCounts = await tableCounts(source);
      const restoredCounts = await tableCounts(restored);
      const missing = [...sourceCounts.keys()].filter((key) => !restoredCounts.has(key));
      const extra = [...restoredCounts.keys()].filter((key) => !sourceCounts.has(key));
      const mismatched = [...sourceCounts.entries()]
        .filter(([key, count]) => restoredCounts.get(key) !== count)
        .map(([key, count]) => key + ": source=" + count + " restore=" + restoredCounts.get(key));
      check(
        "restored schema contains the same user tables",
        missing.length === 0 && extra.length === 0,
        "source=" + sourceCounts.size + " restored=" + restoredCounts.size +
        " missing=" + missing.length + " extra=" + extra.length
      );
      check(
        "exact row counts match across all user tables",
        mismatched.length === 0,
        mismatched.slice(0, 10).join("; ") || "all counts match"
      );
    } finally {
      await source.end();
      await restored.end();
    }
  } finally {
    if (databaseCreated) await dropDisposableDatabase();
  }
}

async function verifyJsonSnapshot(backupPath) {
  console.log("Backup format: partial JSON critical-table snapshot");
  const json = JSON.parse(createGunzipBuffer(backupPath));
  const meta = json.metadata || {};
  check(
    "JSON snapshot contains exported records",
    (meta.totalRecords || 0) > 0 || Object.values(json.tables || {}).some((table) => Array.isArray(table) && table.length > 0),
    "totalRecords=" + meta.totalRecords + " tables=" + meta.tablesCount
  );

  let databaseCreated = false;
  try {
    await createDisposableDatabase();
    databaseCreated = true;
    const restore = new pg.Client({ connectionString: RESTORE_URL });
    await restore.connect();
    const restoredCounts = {};
    let restoredTables = 0;
    try {
      for (const [table, rows] of Object.entries(json.tables || {})) {
        if (!Array.isArray(rows) || rows.length === 0) continue;
        // This is intentionally a JSON staging table, not a schema restore.
        const stagingName = "restore_" + table;
        await restore.query("CREATE TABLE " + quoteIdent(stagingName) + " (data jsonb)");
        for (const row of rows) {
          await restore.query("INSERT INTO " + quoteIdent(stagingName) + " (data) VALUES ($1::jsonb)", [JSON.stringify(row)]);
        }
        const result = await restore.query("SELECT count(*)::int AS n FROM " + quoteIdent(stagingName));
        restoredCounts[table] = result.rows[0].n;
        restoredTables++;
      }
      check("JSON rows copied into disposable staging tables", restoredTables > 0, restoredTables + " tables");
    } finally {
      await restore.end();
    }

    const source = new pg.Client({ connectionString: DATABASE_URL });
    await source.connect();
    try {
      for (const [table, rows] of Object.entries(json.tables || {})) {
        if (!Array.isArray(rows) || rows.length === 0 || restoredCounts[table] === undefined) continue;
        const result = await source.query("SELECT count(*)::int AS n FROM public." + quoteIdent(table));
        const sourceCount = result.rows[0].n;
        const ok = restoredCounts[table] === rows.length && (sourceCount >= rows.length || rows.length === 200000);
        check("JSON row count " + table, ok, "source=" + sourceCount + " backup=" + rows.length + " restore=" + restoredCounts[table]);
      }
    } finally {
      await source.end();
    }
  } finally {
    if (databaseCreated) await dropDisposableDatabase();
  }

  const requireFull = process.env.BACKUP_REQUIRE_FULL_RESTORE === "true" || process.env.NODE_ENV === "production";
  if (requireFull) {
    check("production requires a full schema-and-data restore; JSON snapshot is partial", false);
  } else {
    console.warn("PARTIAL ONLY: this JSON snapshot does not recreate the original database schema.");
  }
}

function createGunzipBuffer(backupPath) {
  // JSON fallback is capped to 256 MiB to avoid unbounded memory use in the verifier.
  const compressed = readFileSync(backupPath);
  const decompressed = gunzipSync(compressed);
  if (decompressed.length > 256 * 1024 * 1024) throw new Error("JSON snapshot exceeds 256 MiB verification limit");
  return decompressed.toString("utf8");
}


async function main() {
  let verificationLevel = "FULL";
  const requireFull = process.env.BACKUP_REQUIRE_FULL_RESTORE === "true" || process.env.NODE_ENV === "production";
  const restoreEndpointUrl = new URL(RESTORE_DATABASE_URL);
  const sourceEndpoint = parsed.hostname.toLowerCase() + ":" + (parsed.port || "5432");
  const restoreEndpoint = restoreEndpointUrl.hostname.toLowerCase() + ":" + (restoreEndpointUrl.port || "5432");
  if (requireFull && !process.env.BACKUP_RESTORE_DATABASE_URL) {
    throw new Error("BACKUP_RESTORE_DATABASE_URL is required: full restore verification must use a separate PostgreSQL cluster.");
  }
  // The remote restore host reaches production through an SSH tunnel, so both
  // endpoints can be 127.0.0.1 while distinct ports identify separate clusters.
  if (requireFull && restoreEndpoint === sourceEndpoint) {
    throw new Error("Full restore verification must use a separate PostgreSQL cluster, not another database in the source cluster.");
  }
  console.log("Source DB: " + sourceEndpoint + parsed.pathname);
  console.log("Restore cluster: " + restoreEndpoint);
  console.log("Disposable restore DB: " + RESTORE_DB + "\n");
  if (requireFull) {
    await assertSupportedSourcePostgres(DATABASE_URL, "Source database cluster");
    await assertPostgres17(RESTORE_ADMIN_URL, "Isolated restore cluster");
  }

  let backupPath = process.env.BACKUP_VERIFY_PATH;
  if (backupPath) {
    console.log("Verifying the existing backup artifact created by the application.");
  } else {
    if (process.env.NODE_ENV === "production") {
      throw new Error("production verification must consume BACKUP_VERIFY_PATH from the persistent web backup volume");
    }
    console.log("Creating backup with the real application backup service...");
    const backupModule = await import("./run-backup.mjs");
    backupPath = await backupModule.runBackupToFile();
  }
  if (!backupPath || !existsSync(backupPath)) {
    throw new Error("backup file was not created or BACKUP_VERIFY_PATH does not exist");
  }
  check("backup file available for verification", true, backupPath);

  if (backupPath.endsWith(".sql.gz")) {
    if (basename(backupPath) === "database.sql.gz" && existsSync(join(dirname(backupPath), "manifest.txt"))) {
      await verifySupabaseRuntimeManifest(backupPath);
    } else {
      await verifyFullArtifactManifest(backupPath);
    }
    await verifySqlBackup(backupPath);
  } else if (backupPath.endsWith(".json.gz")) {
    verificationLevel = "PARTIAL";
    await verifyJsonSnapshot(backupPath);
  } else {
    throw new Error("unsupported backup format: " + backupPath);
  }

  if (failures > 0) {
    console.log("\nRESTORE-VERIFY: FAILED (" + failures + ")");
    process.exitCode = 1;
  } else if (verificationLevel === "FULL") {
    console.log("\nRESTORE-VERIFY: PASSED (full schema + data restore)");
    process.exitCode = 0;
  } else {
    console.log("\nRESTORE-VERIFY: PARTIAL (JSON critical-table snapshot only; not a full database restore)");
    process.exitCode = 0;
  }
}

main().catch((error) => {
  console.error("restore-verify failed:", error);
  process.exitCode = 1;
});
