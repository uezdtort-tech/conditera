// Isolated short-lived 2FA challenge tokens. These are not application access/refresh sessions;
// GoTrue remains the sole issuer of authenticated access and refresh tokens.
import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import { webcrypto } from "node:crypto";
import { jwtSecretValue } from "./secrets";

// =========================================================
// 2FA: короткоживущий временный токен для stage-2 логина.
// Используется между /api/auth/login (пароль верный, но 2FA нужен)
// и /api/auth/2fa/login-verify (ввод кода). Срок жизни — 5 минут.
// =========================================================
const TFA_TEMP_SECRET = new TextEncoder().encode(
  jwtSecretValue + "-tfa-temp"
);

export interface TfaTempPayload extends JWTPayload {
  userId: string;
  email: string;
  roles: string[];
  accountType: string;
  authMethod?: "two_factor" | "password_recovery";
  tfa_pending: true;
  encryptedGoTrueSession: string;
}

interface GoTrueSessionTokens { access_token: string; refresh_token: string; }

const TFA_SESSION_KEY_PROMISE = webcrypto.subtle.digest(
  "SHA-256", new TextEncoder().encode(jwtSecretValue + "-tfa-session-encryption-v1")
).then((digest) => webcrypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]));

async function encryptGoTrueSession(session: GoTrueSessionTokens): Promise<string> {
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const key = await TFA_SESSION_KEY_PROMISE;
  const plaintext = new TextEncoder().encode(JSON.stringify(session));
  const ciphertext = await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return Buffer.from(iv).toString("base64url") + "." + Buffer.from(ciphertext).toString("base64url");
}

export async function decryptTfaGoTrueSession(value: string): Promise<GoTrueSessionTokens | null> {
  try {
    const [ivPart, ciphertextPart, extra] = value.split(".");
    if (!ivPart || !ciphertextPart || extra) return null;
    const key = await TFA_SESSION_KEY_PROMISE;
    const plaintext = await webcrypto.subtle.decrypt(
      { name: "AES-GCM", iv: Buffer.from(ivPart, "base64url") },
      key,
      Buffer.from(ciphertextPart, "base64url")
    );
    const parsed = JSON.parse(new TextDecoder().decode(plaintext));
    if (typeof parsed.access_token !== "string" || typeof parsed.refresh_token !== "string") return null;
    return { access_token: parsed.access_token, refresh_token: parsed.refresh_token };
  } catch {
    return null;
  }
}

export async function createTfaLoginToken(payload: {
  userId: string;
  email: string;
  roles: string[];
  accountType: string;
  authMethod?: "two_factor" | "password_recovery";
  goTrueSession: GoTrueSessionTokens;
}): Promise<string> {
  const encryptedGoTrueSession = await encryptGoTrueSession(payload.goTrueSession);
  const { goTrueSession: _session, ...claims } = payload;
  return new SignJWT({ ...claims, encryptedGoTrueSession, tfa_pending: true } as unknown as JWTPayload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("5m") // короткий срок — 5 минут на ввод кода
    .sign(TFA_TEMP_SECRET);
}

export async function verifyTfaLoginToken(token: string): Promise<TfaTempPayload | null> {
  try {
    const { payload } = await jwtVerify(token, TFA_TEMP_SECRET);
    const typed = payload as unknown as TfaTempPayload;
    if (!typed.tfa_pending) return null;
    return typed;
  } catch {
    return null;
  }
}
