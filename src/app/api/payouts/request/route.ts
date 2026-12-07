/**
 * POST /api/payouts/request — отключённый legacy-маршрут.
 * В первом этапе Conditera не принимает заявки на выплаты и не ведёт кошелёк.
 */
import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "@/lib/auth";
import { unauthorizedResponse } from "@/lib/supabase/auth";

export const runtime = "nodejs";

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
