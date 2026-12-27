import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { assignOrderNumber } from "@/lib/session-service";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { hotelId } = await requireHotelOwner();
    const { id: sessionId } = await params;

    const sb = createAdminClient();

    // Verify session
    const { data: session, error: sessionErr } = await sb
      .from("table_sessions")
      .select("id, status")
      .eq("id", sessionId)
      .eq("hotel_id", hotelId)
      .single();
      
    if (sessionErr || !session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    
    if (session.status !== "payment_pending") {
      return NextResponse.json({ error: "Order is not awaiting payment" }, { status: 400 });
    }
    
    // Assign the order number safely
    await assignOrderNumber(sessionId);

    // Accept payment -> send to kitchen queue
    const { data: updated, error: updateErr } = await sb
      .from("table_sessions")
      .update({ status: "open" })
      .eq("id", sessionId)
      .eq("hotel_id", hotelId)
      .eq("status", "payment_pending")
      .select("id")
      .maybeSingle();
      
    if (updateErr || !updated) {
      return NextResponse.json({ error: "Order payment was already processed" }, { status: 409 });
    }
    
    return NextResponse.json({ success: true });
  } catch (err: any) {
    console.error("Confirm payment error:", err);
    return NextResponse.json({ error: err.message || "Failed to confirm payment" }, { status: getAuthErrorStatus(err, 500) });
  }
}
