/**
 * POST /api/tenders/[id]/bid — create or update a confectioner's tender bid.
 * The database unique constraint makes repeat submissions idempotent.
 */
import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { getUserFromRequest } from "@/lib/auth";
import { safeJsonBody, HttpError, handleRouteError } from "@/lib/http-helpers";

export const runtime = "nodejs";

interface RouteParams {
  params: Promise<{ id: string }>;
}

interface BidBody {
  price?: number;
  message?: string;
}

interface TenderRow {
  id: string;
  userId: string;
  status: string | null;
}

interface ConfectionerRow {
  id: string;
  businessName: string | null;
}

const MAX_MESSAGE_LENGTH = 2000;
const MAX_PRICE = 10_000_000;

export async function GET(req: NextRequest, { params }: RouteParams): Promise<NextResponse> {
  try {
    const { id: tenderId } = await params;
    if (!tenderId || tenderId.length > 128) throw new HttpError(400, "Некорректный ID тендера");

    const user = await getUserFromRequest(req);
    if (!user) throw new HttpError(401, "Не авторизован");

    const { data: tender, error: tenderErr } = await supabaseAdmin
      .from("price_inquiries")
      .select("id, userId")
      .eq("id", tenderId)
      .maybeSingle();

    if (tenderErr) throw new HttpError(500, "Не удалось загрузить тендер");
    if (!tender) throw new HttpError(404, "Тендер не найден");

    const isAdmin = (user.roles || []).some((role) => ["ADMIN", "SUPER_ADMIN"].includes(role));
    if (tender.userId !== user.userId && !isAdmin) {
      throw new HttpError(403, "Отклики доступны только автору тендера");
    }

    const { data: bids, error: bidsErr } = await supabaseAdmin
      .from("tender_bids")
      .select("id, tenderId, confectionerId, price, message, status, createdAt, updatedAt")
      .eq("tenderId", tenderId)
      .order("createdAt", { ascending: false });

    if (bidsErr) throw new HttpError(500, "Не удалось загрузить отклики");

    const confectionerIds = [...new Set((bids || []).map((bid) => bid.confectionerId))];
    const { data: profiles, error: profilesErr } = confectionerIds.length
      ? await supabaseAdmin.from("confectioners").select("id, businessName").in("id", confectionerIds)
      : { data: [], error: null };

    if (profilesErr) throw new HttpError(500, "Не удалось загрузить профили кондитеров");
    const names = new Map<string, string | null>((profiles || []).map((profile) => [profile.id, profile.businessName] as const));

    return NextResponse.json({
      bids: (bids || []).map((bid) => ({
        ...bid,
        confectionerName: names.get(bid.confectionerId) || "Кондитер",
      })),
    });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PATCH(req: NextRequest, { params }: RouteParams): Promise<NextResponse> {
  try {
    const { id: tenderId } = await params;
    if (!tenderId || tenderId.length > 128) throw new HttpError(400, "Некорректный ID тендера");

    const user = await getUserFromRequest(req);
    if (!user) throw new HttpError(401, "Не авторизован");

    const { data: body, error: parseErr } = await safeJsonBody<{ action?: string; bidId?: string }>(req);
    if (parseErr) throw new HttpError(400, parseErr);
    if (body?.action !== "accept" || typeof body.bidId !== "string" || !body.bidId.trim()) {
      throw new HttpError(422, "Для завершения тендера укажите action=accept и bidId");
    }

    const { data, error } = await supabaseAdmin.rpc("accept_tender_bid", {
      p_tender_id: tenderId,
      p_bid_id: body.bidId.trim(),
      p_actor_user_id: user.userId,
    });

    if (error) {
      const message = error.message || "";
      if (message.includes("TENDER_OWNER_REQUIRED")) throw new HttpError(403, "Только автор тендера может выбрать исполнителя");
      if (message.includes("TENDER_NOT_FOUND") || message.includes("TENDER_BID_NOT_FOUND")) throw new HttpError(404, "Тендер или отклик не найдены");
      if (message.includes("TENDER_CLOSED_OR_EXPIRED")) throw new HttpError(409, "Тендер закрыт или срок подачи откликов истёк");
      if (message.includes("TENDER_BID_ALREADY_FINALIZED")) throw new HttpError(409, "Этот отклик уже обработан");
      console.error("[tenders/bid] accept RPC failed:", message);
      throw new HttpError(500, "Не удалось принять отклик");
    }

    const accepted = data as { confectionerId?: string; confectionerUserId?: string; price?: number; negotiationId?: string; alreadyConverted?: boolean } | null;
    if (accepted?.confectionerId) {
      try {
        const { data: profile } = await supabaseAdmin
          .from("confectioners")
          .select("userId, businessName")
          .eq("id", accepted.confectionerId)
          .maybeSingle();
        if (profile?.userId) {
          const { sendNotification } = await import("@/lib/notifications");
          await sendNotification({
            userId: profile.userId,
            template: "NEW_MESSAGE",
            vars: {
              senderName: "Заказчик",
              messagePreview: "Ваш отклик выбран заказчиком. Откройте переговоры, чтобы согласовать производственную спецификацию и подготовить заказ.",
            },
            data: { tenderId, bidId: body.bidId, negotiationId: accepted.negotiationId, type: "tender_bid_selected", price: accepted.price },
          });
        }
      } catch (notificationError) {
        console.warn("[tenders/bid] acceptance notification failed:", notificationError instanceof Error ? notificationError.message : String(notificationError));
      }
    }

    // Покупателю показываем, что выбранное предложение перешло в обычный
    // процесс переговоров. Это ещё не заказ и не платёж: кондитер должен
    // согласовать спецификацию, затем покупатель подтверждает предложение.
    try {
      const { sendNotification } = await import("@/lib/notifications");
      await sendNotification({
        userId: user.userId,
        template: "NEGOTIATION_RECEIVED",
        vars: {
          senderName: "Conditera",
          messagePreview: "Исполнитель выбран. Переговоры доступны в разделе предложений; перед оплатой необходимо согласовать спецификацию.",
        },
        data: {
          tenderId,
          bidId: body.bidId,
          negotiationId: accepted?.negotiationId,
          type: "tender_award_negotiation_created",
        },
      });
    } catch (notificationError) {
      console.warn("[tenders/bid] buyer notification failed:", notificationError instanceof Error ? notificationError.message : String(notificationError));
    }

    return NextResponse.json({ success: true, accepted: data });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(req: NextRequest, { params }: RouteParams): Promise<NextResponse> {
  try {
    const { id: tenderId } = await params;
    if (!tenderId || tenderId.length > 128) throw new HttpError(400, "Некорректный ID тендера");

    const user = await getUserFromRequest(req);
    if (!user) throw new HttpError(401, "Не авторизован");
    if (!(user.roles || []).includes("CONFECTIONER")) {
      throw new HttpError(403, "Только кондитеры могут подавать ставки на тендер");
    }

    const { checkConfectionerGate } = await import("@/lib/confectioner-gate");
    const gate = await checkConfectionerGate(user.userId);
    if (!gate.allowed) {
      return NextResponse.json(
        { error: gate.reason, verificationStatus: gate.status, requiresApproval: true },
        { status: 403 }
      );
    }

    const { data: body, error: parseErr } = await safeJsonBody<BidBody>(req);
    if (parseErr) throw new HttpError(400, parseErr);
    if (!body) throw new HttpError(400, "Тело запроса обязательно");

    if (typeof body.price !== "number" || !Number.isFinite(body.price) || body.price <= 0) {
      throw new HttpError(422, "Укажите корректную положительную цену");
    }
    if (body.price > MAX_PRICE) throw new HttpError(422, "Цена превышает допустимый предел");
    if (body.message !== undefined && typeof body.message !== "string") {
      throw new HttpError(422, "Комментарий должен быть строкой");
    }
    const message = body.message?.trim() || null;
    if (message && message.length > MAX_MESSAGE_LENGTH) {
      throw new HttpError(422, `Комментарий слишком длинный (макс. ${MAX_MESSAGE_LENGTH} символов)`);
    }

    const { data: tender, error: tenderErr } = await supabaseAdmin
      .from("price_inquiries")
      .select("id, userId, status")
      .eq("id", tenderId)
      .maybeSingle() as { data: TenderRow | null; error: { message: string } | null };

    if (tenderErr) {
      console.error("[tenders/bid] tender lookup failed:", tenderErr.message);
      throw new HttpError(500, "Не удалось загрузить тендер");
    }
    if (!tender) throw new HttpError(404, "Тендер не найден");
    if (tender.status === "closed") throw new HttpError(409, "Тендер закрыт");

    const { data: confectioner, error: confErr } = await supabaseAdmin
      .from("confectioners")
      .select("id, businessName")
      .eq("userId", user.userId)
      .maybeSingle() as { data: ConfectionerRow | null; error: { message: string } | null };

    if (confErr) {
      console.error("[tenders/bid] confectioner lookup failed:", confErr.message);
      throw new HttpError(500, "Не удалось загрузить профиль кондитера");
    }
    if (!confectioner) throw new HttpError(404, "Профиль кондитера не найден");

    const now = new Date().toISOString();
    const { data: bid, error: bidErr } = await supabaseAdmin
      .from("tender_bids")
      .upsert(
        {
          tenderId,
          confectionerId: confectioner.id,
          price: body.price,
          message,
          status: "pending",
          updatedAt: now,
        },
        { onConflict: "tenderId,confectionerId" }
      )
      .select("id, tenderId, confectionerId, price, message, status, createdAt, updatedAt")
      .single();

    if (bidErr) {
      if (bidErr.message.includes("TENDER_CLOSED_OR_NOT_FOUND")) {
        throw new HttpError(409, "Тендер уже закрыт или срок подачи откликов истёк");
      }
      if (bidErr.message.includes("TENDER_BID_FINALIZED")) {
        throw new HttpError(409, "Это предложение уже принято, отклонено или отозвано и не может быть изменено");
      }
      console.error("[tenders/bid] bid upsert failed:", bidErr.message);
      throw new HttpError(500, "Не удалось сохранить отклик");
    }

    // Audit history is supplementary; the tender_bids row is the source of truth.
    const { error: auditErr } = await supabaseAdmin.from("audit_logs").insert({
      userId: user.userId,
      action: "tender_bid",
      metadata: {
        tenderId,
        bidId: bid.id,
        confectionerId: confectioner.id,
        businessName: confectioner.businessName || "",
        price: body.price,
        message,
      },
      createdAt: now,
    });
    if (auditErr) console.warn("[tenders/bid] audit log insert failed:", auditErr.message);

    try {
      const { sendNotification } = await import("@/lib/notifications");
      await sendNotification({
        userId: tender.userId,
        template: "NEW_MESSAGE",
        vars: {
          senderName: confectioner.businessName || "Кондитер",
          messagePreview: `Новая ставка на тендер: ${body.price} ₽`,
        },
        data: { tenderId, type: "tender_bid", price: body.price, bidId: bid.id },
      });
    } catch (error) {
      console.warn("[tenders/bid] notification failed:", error instanceof Error ? error.message : String(error));
    }

    return NextResponse.json({ success: true, bid });
  } catch (error) {
    return handleRouteError(error);
  }
}
