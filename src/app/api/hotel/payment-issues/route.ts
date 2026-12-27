import { NextResponse } from "next/server";
import { getAuthErrorStatus, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import type { PaymentAttempt, TableSession } from "@/lib/types";

export async function GET() {
  try {
    const { hotelId } = await requireHotelOwner();
    const sb = createAdminClient();

    const { data: attempts, error } = await sb
      .from("payment_attempts")
      .select("*")
      .eq("hotel_id", hotelId)
      .in("status", ["refund_required", "mismatch_pending"])
      .order("created_at", { ascending: false });

    if (error) throw error;

    const rows = (attempts || []) as PaymentAttempt[];
    const sessionIds = Array.from(
      new Set(rows.map((r) => r.session_id).filter((id): id is string => Boolean(id)))
    );

    const sessionMap = new Map<string, Partial<TableSession>>();
    if (sessionIds.length > 0) {
      const { data: sessions } = await sb
        .from("table_sessions")
        .select("id, table_number, order_number, status, total, customer_name, customer_phone, order_type, paid_amount_paise")
        .eq("hotel_id", hotelId)
        .in("id", sessionIds);

      for (const s of sessions || []) {
        sessionMap.set(s.id, s);
      }
    }

    const enriched = rows.map((attempt) => {
      const session = attempt.session_id ? sessionMap.get(attempt.session_id) ?? null : null;
      const expectedPaise = session?.total
        ? Math.round(Number(session.total) * 100)
        : attempt.expected_amount_paise;
      const paidPaise = attempt.paid_amount_paise ?? 0;
      const balanceDuePaise =
        attempt.issue_type === "underpayment"
          ? Math.max(0, expectedPaise - paidPaise)
          : 0;
      const refundDuePaise =
        attempt.issue_type === "overpayment"
          ? Math.max(0, paidPaise - expectedPaise)
          : attempt.status === "refund_required"
            ? paidPaise
            : 0;

      return {
        id: attempt.id,
        gateway: attempt.gateway,
        gatewayOrderId: attempt.gateway_order_id,
        gatewayPaymentId: attempt.gateway_payment_id,
        expectedAmountPaise: expectedPaise,
        paidAmountPaise: paidPaise,
        balanceDuePaise,
        refundDuePaise,
        status: attempt.status,
        issueType: attempt.issue_type,
        issueDescription: attempt.issue_description,
        createdAt: attempt.created_at,
        sessionDeleted: !attempt.session_id || !session,
        session: session
          ? {
              id: session.id,
              tableNumber: session.table_number ?? null,
              orderNumber: session.order_number ?? null,
              status: session.status,
              total: Number(session.total ?? 0),
              customerName: session.customer_name ?? null,
              customerPhone: session.customer_phone ?? null,
              orderType: session.order_type ?? "dine_in",
            }
          : null,
      };
    });

    return NextResponse.json({ issues: enriched });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load payment issues" },
      { status: getAuthErrorStatus(err, 500) }
    );
  }
}
