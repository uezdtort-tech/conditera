/**
 * Legacy payout administration.
 *
 * GET оставлен только для чтения исторических записей. Создание, согласование
 * и отметка выплат отключены: в первом этапе Conditera не принимает деньги,
 * не ведёт баланс и не выполняет выплаты кондитерам.
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { getUserFromRequest } from "@/lib/auth";
import { unauthorizedResponse, forbiddenResponse } from "@/lib/supabase/auth";
import { handleRouteError, HttpError } from "@/lib/http-helpers";

export const runtime = "nodejs";

const ADMIN_PAYOUT_READ_ROLES = ["ADMIN", "SUPER_ADMIN", "INSPECTOR"] as const;
const ADMIN_PAYOUT_MANAGE_ROLES = ["ADMIN", "SUPER_ADMIN"] as const;

function hasRole(user: { roles: string[] }, roles: readonly string[]): boolean {
  return user.roles.some((role) => roles.includes(role));
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const user = await getUserFromRequest(request);
    if (!user) return unauthorizedResponse();

    let query = supabaseAdmin.from("payout_requests").select("*");
    if (!hasRole(user, ADMIN_PAYOUT_READ_ROLES)) {
      query = query.eq("user_id", user.id);
    }

    const { data, error } = await query.order("created_at", { ascending: false }).limit(50);
    if (error) {
      console.error("[admin/payouts] historical read failed:", error.message);
      throw new HttpError(500, "Не удалось получить исторические записи");
    }
    return NextResponse.json({ payouts: data, writable: false });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return unauthorizedResponse();

  return NextResponse.json(
    {
      error: "Conditera не создаёт заявки на выплаты и не переводит деньги кондитерам.",
      code: "DIRECT_SETTLEMENT_NO_PLATFORM_PAYOUTS",
    },
    { status: 409 }
  );
}

export async function PATCH(request: NextRequest): Promise<NextResponse> {
  const user = await getUserFromRequest(request);
  if (!user) return unauthorizedResponse();
  if (!hasRole(user, ADMIN_PAYOUT_MANAGE_ROLES)) {
    return forbiddenResponse("Только ADMIN/SUPER_ADMIN");
  }

  return NextResponse.json(
    {
      error: "Conditera не согласовывает и не подтверждает выплаты. Расчёт выполняется напрямую между сторонами.",
      code: "DIRECT_SETTLEMENT_NO_PLATFORM_PAYOUTS",
    },
    { status: 409 }
  );
}
