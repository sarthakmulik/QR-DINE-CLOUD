import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyQuickServiceOrderCookie } from "@/lib/order-cookie";
import { initiateGatewayPayment } from "@/lib/payment-verification";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ hotelId: string; sessionId: string }> }
) {
  try {
    const { hotelId, sessionId } = await params;
    const sb = createAdminClient();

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
