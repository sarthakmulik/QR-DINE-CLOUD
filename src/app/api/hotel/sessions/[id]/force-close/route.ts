import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { recalculateSessionTotals, markAsPaid } from "@/lib/session-service";
import type { TableSession } from "@/lib/types";

/**
 * POST /api/hotel/sessions/[id]/force-close
 * Force-closes a stuck/orphaned session and logs the action to session_audit.
 * Only available to the hotel owner who owns the session.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { hotelId } = await requireHotelOwner();
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    const reason = body.reason || "Manually force-closed by hotel staff";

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

    if (session.status === "closed") {
      return NextResponse.json({ error: "Session is already closed" }, { status: 409 });
    }

    if (session.status === "payment_pending") {
      return NextResponse.json(
        { error: "Confirm payment or cancel the order before collection" },
        { status: 409 }
      );
    }

    // Normalize + validate payment method (staff may type "cash", "upi", etc.)
    let paymentMethod: "Cash" | "UPI" | "Card" | null = null;
    if (body.paymentMethod) {
      const map: Record<string, "Cash" | "UPI" | "Card"> = { cash: "Cash", upi: "UPI", card: "Card" };
      paymentMethod = map[String(body.paymentMethod).trim().toLowerCase()] || null;
      if (!paymentMethod) {
        return NextResponse.json(
          { error: "Invalid payment method. Use Cash, UPI or Card." },
          { status: 400 }
        );
      }
    }

    // Recalculate totals before closing to ensure accuracy
    const recalculated = await recalculateSessionTotals(id);

    if (!session.table_id && Number(recalculated.total) > 0 && !session.payment_method && !paymentMethod) {
      return NextResponse.json(
        { error: "Select a payment method before collecting this order" },
        { status: 409 }
      );
    }

    const now = new Date().toISOString();

    // Unpaid order collected with a payment: markAsPaid closes the session AND logs
    // payment_method + cash register atomically, so we must not close it a second time.
    if (paymentMethod && !session.payment_method) {
      await markAsPaid(id, paymentMethod, session);
      await sb.from("session_audit").insert({
        session_id: id,
        hotel_id: hotelId,
        action: "force_closed",
        reason: `${reason} (paid via ${paymentMethod})`,
      });
      return NextResponse.json({ success: true, closedAt: now, paymentMethod });
    }

    const { data: closed, error: closeError } = await sb
      .from("table_sessions")
      .update({
        status: "closed",
        closed_at: now,
        end_time: now,
      })
      .eq("id", id)
      .eq("hotel_id", hotelId)
      .eq("status", session.status)
      .select("*")
      .maybeSingle<TableSession>();

    if (closeError || !closed) {
      return NextResponse.json({ error: "Order status changed before collection" }, { status: 409 });
    }

    // Clear the table's current session pointer only if it still points to this closed session
    if (session.table_id) {
      await sb
        .from("restaurant_tables")
        .update({ current_session_id: null })
        .eq("id", session.table_id)
        .eq("current_session_id", id);
    }

    // Write to audit log
    await sb.from("session_audit").insert({
      session_id: id,
      hotel_id: hotelId,
      action: "force_closed",
      reason,
    });

    return NextResponse.json({
      success: true,
      session: closed,
      closedAt: now,
    });
  } catch (e) {
    console.error("[Force Close] Error:", e);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to force close session" },
      { status: getAuthErrorStatus(e, 500) }
    );
  }
}
