import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyQuickServiceOrderCookie } from "@/lib/order-cookie";
import { verifyQuickServiceGatewayPayment } from "@/lib/qs-payment";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ hotelId: string; sessionId: string }> }
) {
  try {
    const { hotelId, sessionId } = await params;
    const body = await req.json();
    const sb = createAdminClient();

    const { data: session } = await sb
      .from("table_sessions")
      .select("id, start_time")
      .eq("id", sessionId)
      .eq("hotel_id", hotelId)
      .maybeSingle();

    if (!session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    if (!verifyQuickServiceOrderCookie(req, hotelId, sessionId, session.start_time)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const result = await verifyQuickServiceGatewayPayment(hotelId, sessionId, body);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    return NextResponse.json({ success: true, order_number: result.order_number });
  } catch (err: any) {
    console.error("Payment verification error:", err);
    return NextResponse.json({ error: err.message || "Failed to verify payment" }, { status: 500 });
  }
}
