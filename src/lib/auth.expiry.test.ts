/*
 * node-environment: jose v6 (webapi-сборка) проверяет payload через
 * instanceof Uint8Array — в jsdom-реалме TextEncoder даёт объект чужого реалма.
 */
// @vitest-environment node
/**
 * Регрессия нативной GoTrue JWT-проверки:
 *   • истёкший access JWT → null;
 *   • чужая подпись и legacy app-JWT без session_id → null;
 *   • корректный GoTrue JWT (HS256, aud/role authenticated, sub, session_id) принимается.
 *
 * Секрет задаётся до импорта auth.ts: модуль проверяет его на уровне загрузки.
 */
import { describe, it, expect, vi } from "vitest";

// vi.hoisted: статические импорты всплывают ВВЕРХ — auth.ts читает секреты
// на уровне модуля (getSecretEnv, fail-closed). Без hoisted env-присваивания
// выполнились бы ПОСЛЕ импорта auth.ts (классическая ловушка vitest).
vi.hoisted(() => {
  process.env.JWT_SECRET ||= "unit_test_jwt_secret_value_32_chars_min_aaaaaaaa";
});

import { SignJWT } from "jose";
import { verifyAccessToken } from "@/lib/auth";

const accessSecret = new TextEncoder().encode(process.env.JWT_SECRET);
const legacyRefreshSecret = new TextEncoder().encode("legacy-refresh-secret-only-for-rejection-test");

function signExpired(secret: Uint8Array, payload: Record<string, unknown>): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
    .setExpirationTime(Math.floor(Date.now() / 1000) - 60) // exp в прошлом
    .sign(secret);
}

const basePayload = { userId: "u-1", email: "expired@test.local", roles: ["CUSTOMER"] };

describe("auth: истёкший/поддельный токен → null (fail-closed)", () => {
  it("access-токен с истёкшим exp → null", async () => {
    const token = await signExpired(accessSecret, basePayload);
    await expect(verifyAccessToken(token)).resolves.toBeNull();
  });

  it("access-токен, подписанный чужим секретом → null", async () => {
    const foreign = new TextEncoder().encode("attacker_controlled_secret_value_32_chars_aaaa");
    const token = await new SignJWT(basePayload)
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .setExpirationTime("7d")
      .sign(foreign);
    await expect(verifyAccessToken(token)).resolves.toBeNull();
  });

  it("валидный нативный GoTrue access JWT верифицируется", async () => {
    const token = await new SignJWT({
      sub: "u-1",
      session_id: "22222222-2222-4222-8222-222222222222",
      role: "authenticated",
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("u-1")
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("7d")
      .sign(accessSecret);
    const payload = await verifyAccessToken(token);
    expect(payload).not.toBeNull();
    expect(payload?.sub).toBe("u-1");
    expect(payload?.session_id).toBe("22222222-2222-4222-8222-222222222222");
  });

  it("legacy app-JWT без GoTrue session_id не принимается", async () => {
    const token = await new SignJWT({
      sub: "u-1",
      userId: "u-1",
      sid: "legacy-session",
      role: "authenticated",
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("u-1")
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("7d")
      .sign(accessSecret);
    await expect(verifyAccessToken(token)).resolves.toBeNull();
  });

  it("legacy refresh JWT signed with the old secret is not accepted as an access JWT", async () => {
    const token = await new SignJWT(basePayload)
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .setExpirationTime("30d")
      .sign(legacyRefreshSecret);
    await expect(verifyAccessToken(token)).resolves.toBeNull();
  });

  it("мусорная строка → null (без throw)", async () => {
    await expect(verifyAccessToken("not-a-jwt")).resolves.toBeNull();
  });
});
