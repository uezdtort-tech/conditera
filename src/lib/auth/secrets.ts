// Fail-closed server-side secret loading shared by GoTrue verification and the isolated 2FA challenge signer.

// === КРИТИЧНО: секреты fail-closed ===
//
// Production: отсутствие секрета или заглушка (CHANGE_ME/fallback-/dev-/dev_)
// → процесс отказывается стартовать (throw на module load).
//   Исключение — фаза сборки (NEXT_PHASE=phase-production-build, `next build`):
//   во время пререндера секреты могут быть недоступны, поэтому там — placeholder
//   + warning; runtime всё равно потребует реальное значение.
// Development: dev-значение с явным предупреждением.
function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  const normalized = value.toLowerCase();
  const valueBytes = new TextEncoder().encode(value).length;
  const isStub =
    !value ||
    /^(change_me|fallback-|dev[-_]|stub[-_]|build-placeholder|placeholder|example|dummy|your_|test[-_])/i.test(value);
  const isBuildPhase = process.env.NEXT_PHASE === "phase-production-build";

  if (process.env.NODE_ENV === "production" && (isStub || valueBytes < 32)) {
    if (isBuildPhase) {
      console.warn(
        `[auth] ${name} отсутствует/недействителен на этапе production-сборки; ` +
          "используется временный ключ только для build. Runtime потребует настоящий секрет."
      );
      return `build-placeholder-${name}-${"0".repeat(24)}`;
    }
    throw new Error(
      `[auth] ${name} отсутствует, слишком короткий или содержит заглушку в production. ` +
        "Отказ запуска. Задайте независимый секрет длиной не менее 32 символов."
    );
  }

  if (isStub || valueBytes < 32) {
    console.warn(`[auth] ${name} не задана или слишком короткая — используется dev-значение. НЕ для production!`);
    return `dev-${name}-${"0".repeat(32)}`;
  }
  if (/^dev[-_]/.test(normalized)) {
    console.warn(`[auth] ${name} использует development-only значение; не переносить в production.`);
  }
  return value;
}

// JWT_SECRET используется только для проверки нативных GoTrue JWT и
// шифрования краткоживущего 2FA challenge. Refresh-токены обрабатывает GoTrue.
export const jwtSecretValue = getRequiredEnv("JWT_SECRET");
export const JWT_SECRET = new TextEncoder().encode(jwtSecretValue);

