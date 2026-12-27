export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyQuickServiceOrderCookie } from "@/lib/order-cookie";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ hotelId: string; sessionId: string }> }
) {
  try {
    const { sessionId, hotelId } = await params;
    const sb = createAdminClient();

    const { data: session } = await sb
      .from("table_sessions")
      .select("id, status, order_number, start_time")
      .eq("id", sessionId)
      .eq("hotel_id", hotelId)
      .maybeSingle();

    if (!session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    if (!verifyQuickServiceOrderCookie(req, hotelId, sessionId, session.start_time)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    return NextResponse.json({
      id: session.id,
      status: session.status,
      order_number: session.order_number,
    });
  } catch (err) {
    console.error("Status polling error:", err);
    return NextResponse.json({ error: "Failed to fetch status" }, { status: 500 });
  }
}

