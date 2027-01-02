import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import type { TableSession } from "@/lib/types";
import { revalidateTag } from "next/cache";

/**
 * POST /api/hotel/sessions/[id]/cancel
 * Cancels an unpaid quick-service session.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { hotelId } = await requireHotelOwner();
    const { id } = await params;

    const sb = createAdminClient();

    const { data: session } = await sb
      .from("table_sessions")
      .select("*")
      .eq("id", id)
      .eq("hotel_id", hotelId)
      .maybeSingle<TableSession>();

    if (!session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    if (session.status === "closed" || session.status === "cancelled") {
      return NextResponse.json({ error: "Only active sessions can be cancelled" }, { status: 409 });
    }

    if (session.payment_method && session.status !== "payment_pending") {
      return NextResponse.json(
        { error: "Paid orders require a refund workflow and cannot be cancelled directly" },
        { status: 409 }
      );
    }

    const now = new Date().toISOString();

    const { data: cancelled, error: cancelError } = await sb
      .from("table_sessions")
      .update({
        status: "cancelled",
        closed_at: now,
        cancelled_by: "staff",
      })
      .eq("id", id)
      .eq("hotel_id", hotelId)
      .eq("status", session.status)
      .select("*")
      .maybeSingle<TableSession>();

    if (cancelError || !cancelled) {
      return NextResponse.json({ error: "Order status changed before cancellation" }, { status: 409 });
    }

    // Clear the table's current session pointer only if it still points to this cancelled session
    if (session.table_id) {
      await sb
        .from("restaurant_tables")
        .update({ current_session_id: null })
        .eq("id", session.table_id)
        .eq("current_session_id", id);
    }

    revalidateTag(`staff-overview-${hotelId}`);
    revalidateTag(`kitchen-orders-${hotelId}`);

    return NextResponse.json({
      success: true,
      session: cancelled,
    });
  } catch (e) {
    console.error("[Cancel Order] Error:", e);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to cancel order" },
      { status: getAuthErrorStatus(e, 500) }
    );
  }
}
