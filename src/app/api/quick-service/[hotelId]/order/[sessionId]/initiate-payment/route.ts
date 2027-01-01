import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyQuickServiceOrderCookie } from "@/lib/order-cookie";
import { initiateGatewayPayment } from "@/lib/payment-verification";
import { enforceRateLimitsFailOpen, getClientIp } from "@/lib/rate-limit";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ hotelId: string; sessionId: string }> }
) {
  try {
    const { hotelId, sessionId } = await params;
    const sb = createAdminClient();

    const ip = getClientIp(req);
    const rate = await enforceRateLimitsFailOpen(
      [
        { key: `payinit:session:${sessionId}`, maxAttempts: 10, windowMs: 60_000 },
        { key: `payinit:ip:${hotelId}:${ip}`, maxAttempts: 80, windowMs: 60_000 },
      ],
      sb
    );
    if (!rate.allowed) {
      return NextResponse.json(
        {
          error: "Too many payment attempts. Please wait a moment and try again.",
          retryAfter: rate.retryAfterSeconds,
        },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } }
      );
    }

    const { data: session, error: sessionErr } = await sb
      .from("table_sessions")
      .select("id, start_time")
      .eq("id", sessionId)
      .eq("hotel_id", hotelId)
      .maybeSingle();

    if (sessionErr || !session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    if (!verifyQuickServiceOrderCookie(req, hotelId, sessionId, session.start_time)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const host = req.headers.get("host") || "localhost:3000";
    const protocol = host.includes("localhost") ? "http" : "https";
    const originUrl = `${protocol}://${host}`;

    const result = await initiateGatewayPayment({
      hotelId,
      sessionId,
      originUrl,
    });

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          ...(result.already_paid ? { already_paid: true } : {}),
        },
        { status: result.status }
      );
    }

    if (result.gateway === "razorpay") {
      return NextResponse.json({
        gateway: result.gateway,
        order_id: result.order_id,
        amount: result.amount,
        key_id: result.key_id,
        hotel_name: result.hotel_name,
        currency: result.currency,
      });
    }

    return NextResponse.json({
      gateway: result.gateway,
      native_upi: result.native_upi,
      qr_data: result.qr_data,
    });
  } catch (err: any) {
    console.error("Payment initiation error:", err);
    const msg = err?.error?.description || err?.message || "Failed to initiate payment";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
