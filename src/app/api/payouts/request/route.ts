/**
 * POST /api/payouts/request — запрос выплаты кондитером
 *
 * Проверяет:
 * 1. Пользователь — кондитер
 * 2. Организация действующая (verifyForPayout)
 * 3. Сумма ≤ balance
 * 4. Есть завершённые заказы с payout_transferred_at = null И payout_reserved_at = null
 *
 * P0 (pay3, state-machine выплат):
 *   • Созданная заявка остаётся в статусе "pending" — резервирует средства
 *     (RPC deduct_confectioner_balance) и состав (CAS payout_reserved_at на
 *     каждом заказе). Фактическая выплата — только после админ-подтверждения:
 *     PATCH /api/admin/payouts {payoutId, action:"approve"}, затем
 *     action:"complete" ставит
 *     payout_transferred_at и статус "paid". Прежний немедленный "paid"
 *     без провайдера и без админа вводил в заблуждение и обходил одобрение.
 *   • P0-1 (двойная выплата батча): каждый заказ резервируется CAS-апдейтом
 *     (payout_reserved_at IS NULL → NOT NULL). Конкурентная/повторная заявка
 *     не может включить тот же заказ; при частичном сбое резерва — полная
 *     компенсация: возврат резерва RPC add_confectioner_balance + снятие
 *     payout_reserved_at + заявка → rejected. Раньше маркировка заказов шла
 *     без CAS и без проверки ошибок — один и тот же батч можно было списать
 *     дважды (баланс > суммы батча, батч > MAX_ORDERS_FOR_PAYOUT, ретрай).
 *   • Детерминированный батч: ORDER BY created_at (прежде порядок был
 *     недетерминированным — два запроса могли увидеть разные наборы).
 *
 * pay3b (payout-раунд):
 *   • Формула выплаты — единая computeOrderPayout (src/lib/payout-math.ts),
 *     та же, что начисляет эскроу-крон: clamp >= 0 (P1-E: прежде заявка
 *     считала БЕЗ clamp и могла расходиться с начислением).
 *   • Резерв заказа связан с заявкой жёстко: orders.payout_request_id
 *     (0037). Компенсация снимает резерв только СВОЕЙ заявки — раньше
 *     метка nowIso коллационировалась по равенству timestamp (same-ms
 *     коллизия двух заявок теоретически снимала чужой резерв).
 *   • 2FA backup-код списывается атомарным RPC consume_tfa_backup_code
 *     (0037): два параллельных запроса с одним кодом — проходит ровно
 *     один (P1-D: прежде read-verify-filter-write пускал оба). Fallback
 *     на прежнюю семантику при отсутствии RPC (0037 не применена).
 *   • bankDetails: суммарный размер JSON ≤ 4000 символов (прежде был
 *     лимит только на число ключей).
 *
 * Прежние фиксы (pay0-6, db1-2): eligible = payment_status='released' +
 * escrow_released_at NOT NULL; профиль по «userId» (0017, camelCase);
 * fail-closed вместо не-атомарного fallback; выплата только на ПОЛНУЮ
 * сумму батча; запись в payout_requests.
 *
 * Безопасность:
 *   • POST: требует AUTHENTICATED + CONFECTIONER + checkConfectionerGate + verifyForPayout.
 *   • POST: 2FA-проверка если tfa_required_for включает "payout".
 *   • Atomic balance decrement через RPC deduct_confectioner_balance (0013,
 *     гранты 0034: EXECUTE только service_role).
 *   • amount — целое число рублей, совпадающее с расчётом по снапшотам.
 *   • Все db-запросы на supabaseAdmin с type-safe interfaces.
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { getUserFromRequest } from "@/lib/auth";
import { verifyForPayout } from "@/lib/organization-gate";
import { computeOrderPayout } from "@/lib/payout-math";
import { safeJsonBody, HttpError, handleRouteError, readEnumField } from "@/lib/http-helpers";

export const runtime = "nodejs";

interface SupabaseError {
  message: string;
}

/** Строка confectioners (0017, camelCase). */
interface ConfectionerRow {
  id: string;
  businessName: string;
  balance: number | null;
  tariff: string | null;
  legalInfo: unknown;
  userId: string;
}

interface UserTfaRow {
  id: string;
  two_factor_enabled: boolean | null;
  two_factor_secret: string | null;
  two_factor_backup_codes: string[] | null;
  // legacy-колонки (до 0028 сплит): читаем для обратной совместимости
  tfa_enabled: boolean | null;
  tfa_secret: string | null;
  tfa_backup_codes: string[] | null;
  tfa_required_for: string[] | null;
}

interface OrderForPayoutRow {
  id: string;
  number: string;
  total: number;
  delivery_cost: number | null;
  tariff_snapshot: unknown;
  commission_rate_snapshot: number | null;
}

interface PayoutBody {
  amount?: number;
  totpCode?: string;
  backupCode?: string;
  method?: string;
  bankDetails?: unknown;
}

const MAX_ORDERS_FOR_PAYOUT = 50;
const MAX_BANK_DETAILS_KEYS = 20;
/** pay3b: суммарный размер сериализованного bankDetails (защита от раздувания JSONB) */
const MAX_BANK_DETAILS_JSON = 4000;
const PAYOUT_METHODS = ["card", "sbp", "bank_account", "invoice"] as const;

export async function POST(req: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(req);
  if (!user) return unauthorizedResponse();

  return NextResponse.json(
    {
      error: "Conditera не принимает заявки на выплаты. Покупатель и кондитер рассчитываются напрямую между собой вне финансового контура платформы.",
      code: "DIRECT_SETTLEMENT_NO_PLATFORM_PAYOUTS",
    },
    { status: 409 }
  );
}
