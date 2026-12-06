/**
 * Автоматическое подтверждение профиля по официальным источникам.
 *
 * Логика:
 *  - НПД: действующий статус подтверждает только ФНС по 12-значному ИНН.
 *  - ИП/ООО: действующий статус реестра подтверждает DaData.
 *  - Физлица без НПД и любые неопределённые ответы остаются на ручной модерации.
 *  - Для всех автоматических подтверждений профиль должен быть заполнен
 *    (название, описание, аватар, город, не менее 3 фото портфолио).
 *
 * Недоступность провайдера никогда не превращается в автоматическое одобрение.
 *
 * Триггеры:
 *  - При регистрации кондитера (если сразу заполнен профиль)
 *  - При повторной отправке на модерацию
 *  - По cron (опционально) для всех pending с заполненным профилем
 *
 * Безопасность:
 *   • Все запросы используют supabaseAdmin напрямую.
 *   • legalInfo валидируется через type narrowing (не raw any).
 *   • При ошибке DaData возвращаем { autoApproved: false } без исключения —
 *     пусть cron продолжит работу со следующими кондитерами.
 */

import { supabaseAdmin } from "./supabase/admin";
import { rateLimit } from "./rate-limit";
import { checkNpdStatus, FnsNpdError } from "./fns-npd";

export interface AutoApproveResult {
  autoApproved: boolean;
  reason?: string;
  confectionerId: string;
  verificationStatus: string;
  /** True only for infrastructure/provider failures, not ordinary manual-review cases. */
  technicalError?: boolean;
}

interface ConfectionerRow {
  id: string;
  userId: string;
  businessName: string | null;
  description: string | null;
  avatar: string | null;
  city: string | null;
  legalInfo: unknown;
  taxMode: string | null;
  portfolioImages: string[] | null;
  verificationStatus: string | null;
}

interface LegalInfo {
  status?: string;
  inn?: string;
  type?: string;
}

interface SupabaseError {
  message: string;
}

/**
 * Безопасное приведение legalInfo (jsonb) к LegalInfo.
 */
function coerceLegalInfo(raw: unknown): LegalInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  return {
    status: typeof obj.status === "string" ? obj.status : undefined,
    inn: typeof obj.inn === "string" ? obj.inn : undefined,
    type: typeof obj.type === "string" ? obj.type : undefined,
  };
}

/**
 * Проверить, можно ли авто-подтвердить кондитера.
 */
export async function tryAutoApprove(confectionerId: string): Promise<AutoApproveResult> {
  const { data: confRow, error } = await supabaseAdmin
    .from("confectioners")
    .select(`
      id, userId, businessName, description, avatar, city,
      legalInfo, taxMode, portfolioImages, verificationStatus
    `)
    .eq("id", confectionerId)
    .maybeSingle() as { data: ConfectionerRow | null; error: SupabaseError | null };

  if (error) {
    console.error("[auto-approve] lookup failed:", error.message);
    return {
      autoApproved: false,
      reason: `Ошибка БД: ${error.message}`,
      technicalError: true,
      confectionerId,
      verificationStatus: "pending",
    };
  }

  if (!confRow) {
    return {
      autoApproved: false,
      reason: "Кондитер не найден",
      confectionerId,
      verificationStatus: "pending",
    };
  }

  const verificationStatus = confRow.verificationStatus || "pending";

  // Уже подтверждён?
  if (verificationStatus === "approved") {
    return {
      autoApproved: true,
      reason: "Уже подтверждён",
      confectionerId,
      verificationStatus: "approved",
    };
  }

  // Проверка полноты профиля
  const portfolioImages = confRow.portfolioImages || [];
  const profileChecks: Array<{ ok: boolean; msg: string }> = [
    { ok: !!confRow.businessName, msg: "Нет названия бизнеса" },
    {
      ok: !!confRow.description && confRow.description.length >= 30,
      msg: "Описание короче 30 символов",
    },
    { ok: !!confRow.avatar, msg: "Нет аватара" },
    { ok: !!confRow.city, msg: "Нет города" },
    { ok: portfolioImages.length >= 3, msg: "Меньше 3 фото в портфолио" },
  ];
  for (const check of profileChecks) {
    if (!check.ok) {
      return {
        autoApproved: false,
        reason: `Профиль не заполнен: ${check.msg}`,
        confectionerId,
        verificationStatus,
      };
    }
  }

  // Разбираем юридические данные до выбора провайдера: taxMode=NPD может
  // быть задан раньше заполнения legalInfo, поэтому отсутствие объекта не должно
  // приводить к обращению к неинициализированной переменной или к автоодобрению.
  const legal = coerceLegalInfo(confRow.legalInfo);

  // Самозанятые подтверждаются исключительно ФНС, а не DaData.
  // NPD — отдельный legalStatus/taxMode; PHYSICAL без НПД остаётся на ручной модерации.
  const isNpd = legal?.status === "NPD" || confRow.taxMode === "NPD" || legal?.type === "SELF_EMPLOYED";
  if (isNpd) {
    const npdInn = legal?.inn;
    if (!npdInn) {
      return { autoApproved: false, reason: "Для подтверждения НПД укажите 12-значный ИНН", confectionerId, verificationStatus };
    }

    const providerLimit = await rateLimit({ key: "fns-npd:provider-outbound", limit: 2, windowMs: 60_000 });
    if (!providerLimit.success) {
      return { autoApproved: false, reason: "Лимит обращений к ФНС на эту минуту исчерпан; проверка будет повторена позже", confectionerId, verificationStatus };
    }

    try {
      const npd = await checkNpdStatus(npdInn);
      const { error: auditError } = await supabaseAdmin.from("npd_status_checks").insert({
        user_id: confRow.userId,
        inn: npd.inn,
        request_date: npd.requestDate,
        status: npd.status,
        message: npd.message,
        checked_at: npd.checkedAt,
      });
      if (auditError) console.warn("[auto-approve] NPD audit insert unavailable:", auditError.message);

      if (!npd.status) {
        return { autoApproved: false, reason: npd.message || "ФНС не подтвердила действующий статус НПД", confectionerId, verificationStatus };
      }

      const { error: updateErr } = await supabaseAdmin.from("confectioners").update({
        verified: true,
        verificationStatus: "approved",
        verifiedBy: "system_fns_npd",
        verifiedAt: npd.checkedAt,
        rejectionReason: null,
      }).eq("id", confectionerId);
      if (updateErr) {
        return { autoApproved: false, reason: "ФНС подтвердила НПД, но не удалось обновить профиль", technicalError: true, confectionerId, verificationStatus };
      }

      try {
        const { sendConfectionerVerificationEmail } = await import("./email-confectioner");
        await sendConfectionerVerificationEmail(confectionerId, "approved");
      } catch (e) {
        console.warn("[auto-approve] NPD approval email failed:", e instanceof Error ? e.message : String(e));
      }

      console.info(`[auto-approve] Confectioner ${confRow.businessName} approved via FNS NPD status`);
      return { autoApproved: true, reason: "Статус НПД подтверждён ФНС", confectionerId, verificationStatus: "approved" };
    } catch (e) {
      const message = e instanceof FnsNpdError ? e.message : (e instanceof Error ? e.message : String(e));
      return { autoApproved: false, reason: `Проверка НПД через ФНС не завершена: ${message}`, technicalError: true, confectionerId, verificationStatus };
    }
  }

  // Проверка юр.статуса — авто-approve только для ИП и ООО
  if (!legal) {
    return {
      autoApproved: false,
      reason: "Нет юридической информации",
      confectionerId,
      verificationStatus,
    };
  }

  // Физлица не могут быть авто-подтверждены
  if (legal.status === "PHYSICAL" || legal.type === "SELF_EMPLOYED" || confRow.taxMode === "SELF_EMPLOYED") {
    return {
      autoApproved: false,
      reason: legal.type === "SELF_EMPLOYED" || confRow.taxMode === "SELF_EMPLOYED"
        ? "Для самозанятых требуется отдельное подтверждение статуса НПД через ФНС"
        : "Физлица требуют ручной модерации",
      confectionerId,
      verificationStatus,
    };
  }

  // Нужен ИНН для проверки через DaData
  if (!legal.inn) {
    return {
      autoApproved: false,
      reason: "Не указан ИНН для проверки через DaData",
      confectionerId,
      verificationStatus,
    };
  }

  // Проверяем через DaData
  try {
    const { verifyOrganization } = await import("./dadata");
    const verification = await verifyOrganization(legal.inn);

    if (!verification.isAllowed) {
      return {
        autoApproved: false,
        reason: `Организация недействующая: ${verification.reason || "статус не ACTIVE"}`,
        confectionerId,
        verificationStatus,
      };
    }

    if (verification.status !== "ACTIVE") {
      return {
        autoApproved: false,
        reason: `Статус организации: ${verification.status}`,
        confectionerId,
        verificationStatus,
      };
    }

    // Всё хорошо — авто-подтверждаем
    const { error: updateErr } = await supabaseAdmin
      .from("confectioners")
      .update({
        verified: true,
        verificationStatus: "approved",
        verifiedBy: "system_auto",
        verifiedAt: new Date().toISOString(),
        rejectionReason: null,
      })
      .eq("id", confectionerId);

    if (updateErr) {
      console.error("[auto-approve] update failed:", updateErr.message);
      return {
        autoApproved: false,
        reason: `Ошибка при обновлении: ${updateErr.message}`,
        technicalError: true,
        confectionerId,
        verificationStatus,
      };
    }

    // Email-уведомление
    try {
      const { sendConfectionerVerificationEmail } = await import("./email-confectioner");
      await sendConfectionerVerificationEmail(confectionerId, "approved");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn("[auto-approve] Email failed:", msg);
    }

    console.info(
      `[auto-approve] ✓ Confectioner ${confRow.businessName} auto-approved via DaData (INN: ${legal.inn})`
    );

    return {
      autoApproved: true,
      reason: `Авто-подтверждено через DaData (ИНН ${legal.inn}, статус ACTIVE)`,
      confectionerId,
      verificationStatus: "approved",
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn("[auto-approve] DaData check failed:", msg);
    return {
      autoApproved: false,
      reason: `Ошибка DaData: ${msg}`,
      technicalError: true,
      confectionerId,
      verificationStatus,
    };
  }
}

/**
 * Cron-задача: проверить все pending-кондитеров на авто-подтверждение.
 * Запускать через /api/cron/auto-approve (каждые 30 минут).
 *
 * Safety: один сбойший кондитер не прерывает цикл —
 * логируем и переходим к следующему.
 */
export async function autoApproveAllPending(): Promise<{
  checked: number;
  autoApproved: number;
  failed: number;
  details: AutoApproveResult[];
}> {
  const { data: pendingRows, error } = await supabaseAdmin
    .from("confectioners")
    .select("id")
    .eq("verificationStatus", "pending") as { data: Array<{ id: string }> | null; error: SupabaseError | null };

  if (error) {
    console.error("[auto-approve] list pending failed:", error.message);
    return { checked: 0, autoApproved: 0, failed: 1, details: [] };
  }

  const pendingConfectioners = pendingRows || [];
  const details: AutoApproveResult[] = [];
  let autoApproved = 0;
  let failed = 0;

  for (const conf of pendingConfectioners) {
    try {
      const result = await tryAutoApprove(conf.id);
      details.push(result);
      if (result.autoApproved) {
        autoApproved++;
      }
      if (result.technicalError) {
        failed++;
      }
    } catch (e) {
      failed++;
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[auto-approve] Failed for ${conf.id}:`, msg);
    }
  }

  return {
    checked: pendingConfectioners.length,
    autoApproved,
    failed,
    details,
  };
}
