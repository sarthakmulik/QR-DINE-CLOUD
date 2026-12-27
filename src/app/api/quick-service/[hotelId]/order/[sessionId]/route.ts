export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { mapPublicQuickServiceSession } from "@/lib/types";
import { verifyQuickServiceOrderCookie } from "@/lib/order-cookie";
import type { PaymentMethod, SessionStatus } from "@/lib/types";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ hotelId: string; sessionId: string }> }
) {
  try {
    const { sessionId, hotelId } = await params;
    const sb = createAdminClient();

    const { data: session } = await sb
      .from("table_sessions")
      .select("id, status, order_number, total, payment_method, start_time")
      .eq("id", sessionId)
      .eq("hotel_id", hotelId)
      .maybeSingle<{
        id: string;
        status: SessionStatus;
        order_number: number | null;
        total: number;
        payment_method: PaymentMethod | null;
        start_time: string;
      }>();

    if (!session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    if (!verifyQuickServiceOrderCookie(req, hotelId, sessionId, session.start_time)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    return NextResponse.json({ session: mapPublicQuickServiceSession(session) });
  } catch (error: any) {
    console.error("Fetch session error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

