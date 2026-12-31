import { NextRequest, NextResponse } from "next/server";
import { revalidateTag } from "next/cache";
import { getAuthErrorStatus, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { assignOrderNumber, markAsPaid } from "@/lib/session-service";
import { enqueueAndKickWhatsappBill } from "@/lib/whatsapp-outbox";
import { isQuickServiceSession } from "@/lib/payment-verification";
import type { PaymentAttempt, TableSession } from "@/lib/types";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ attemptId: string }> }
) {
  try {
    const { user, hotelId } = await requireHotelOwner();
    const { attemptId } = await params;
    const body = await req.json();
    const action = body?.action as "resolve_refund" | "collect_balance" | undefined;
    const note = typeof body?.note === "string" ? body.note.trim().slice(0, 500) : "";

    if (action !== "resolve_refund" && action !== "collect_balance") {
      return NextResponse.json({ error: "Invalid resolution action" }, { status: 400 });
    }

    const sb = createAdminClient();
    const nowIso = new Date().toISOString();

    const { data: attempt, error: fetchErr } = await sb
      .from("payment_attempts")
      .select("*")
      .eq("id", attemptId)
      .eq("hotel_id", hotelId)
      .maybeSingle<PaymentAttempt>();

    if (fetchErr || !attempt) {
      return NextResponse.json({ error: "Payment issue not found" }, { status: 404 });
    }

    if (attempt.status !== "refund_required" && attempt.status !== "mismatch_pending") {
      return NextResponse.json({ error: "Payment issue is already resolved" }, { status: 409 });
    }

    if (action === "resolve_refund") {
      const { data: updated, error: updateErr } = await sb
        .from("payment_attempts")
        .update({
          status: "resolved",
          resolution_note: note || "Refund marked resolved by owner",
          resolved_by: user.id,
          resolved_at: nowIso,
          updated_at: nowIso,
        })
        .eq("id", attempt.id)
        .eq("hotel_id", hotelId)
        .in("status", ["refund_required", "mismatch_pending"])
        .select("*")
        .maybeSingle();

      if (updateErr || !updated) {
        return NextResponse.json({ error: "Failed to resolve payment issue" }, { status: 409 });
      }

      return NextResponse.json({ success: true, attempt: updated });
    }

    // action === "collect_balance"
    const method = body?.method as "Cash" | "UPI" | "Card" | "Waived" | undefined;
    if (!method || !["Cash", "UPI", "Card", "Waived"].includes(method)) {
      return NextResponse.json(
        { error: "Balance collection method must be Cash, UPI, Card, or Waived" },
        { status: 400 }
      );
    }

    let session: TableSession | null = null;
    if (attempt.session_id) {
      const { data: s } = await sb
        .from("table_sessions")
        .select("*")
        .eq("id", attempt.session_id)
        .eq("hotel_id", hotelId)
        .maybeSingle<TableSession>();
      session = s;
    }

    const expectedPaise = session
      ? Math.round(Number(session.total) * 100)
      : attempt.expected_amount_paise;
    const paidOnlinePaise = attempt.paid_amount_paise ?? 0;
    const defaultBalancePaise = Math.max(0, expectedPaise - paidOnlinePaise);

    const parsedBalance =
      body?.balancePaise !== undefined && body?.balancePaise !== null
        ? Math.round(Number(body.balancePaise))
        : defaultBalancePaise;

    if (!Number.isFinite(parsedBalance) || parsedBalance < 0) {
      return NextResponse.json({ error: "Invalid balance amount" }, { status: 400 });
    }

    const collectedPaise = method === "Waived" ? 0 : parsedBalance;

    // Settle the linked session if it is still open/pending
    let cashAlreadyLoggedByMarkAsPaid = false;
    if (session) {
      const quickService = isQuickServiceSession(session);
      const paymentRef = attempt.gateway_payment_id || attempt.gateway_order_id;
      const recordedMethod: "Cash" | "UPI" | "Card" =
        paidOnlinePaise > 0 ? (session.payment_method ?? "UPI") : method === "Waived" ? "Cash" : method;

      if (!quickService) {
        if (session.status !== "closed" && session.status !== "cancelled" && !session.verified_payment_id) {
          try {
            await markAsPaid(session.id, recordedMethod, session, undefined, {
              verifiedPaymentId: paymentRef,
              paidAmountPaise: paidOnlinePaise + collectedPaise,
              paymentReference: paymentRef,
            });
            cashAlreadyLoggedByMarkAsPaid = recordedMethod === "Cash";
          } catch (err: any) {
            if (err?.message !== "ALREADY_CLOSED") throw err;
          }
        }
        if (session.table_id) {
          await sb
            .from("restaurant_tables")
            .update({ current_session_id: null })
            .eq("id", session.table_id)
            .eq("current_session_id", session.id);
        }
      } else {
        if (
          !session.verified_payment_id &&
          (session.status === "payment_pending" ||
            (session.status === "cancelled" && session.cancelled_by === "auto_cleanup"))
        ) {
          const { data: won } = await sb
            .from("table_sessions")
            .update({
              status: "open",
              payment_method: recordedMethod,
              payment_reference: paymentRef,
              verified_payment_id: paymentRef,
              paid_amount_paise: paidOnlinePaise + collectedPaise,
              closed_at: null,
              cancelled_by: null,
            })
            .eq("id", session.id)
            .eq("hotel_id", hotelId)
            .eq("status", session.status)
            .is("verified_payment_id", null)
            .select("id, order_number")
            .maybeSingle();

          let orderNumber = won?.order_number ?? session.order_number;
          if (won && won.order_number == null) {
            orderNumber = await assignOrderNumber(session.id);
          }
          if (won && session.customer_phone) {
            enqueueAndKickWhatsappBill({
              sessionId: session.id,
              hotelId,
              phoneNumber: session.customer_phone,
              orderNumber,
              total: Number(session.total || 0),
              orderType: session.order_type ?? "quick_service",
              paymentMethod: recordedMethod,
            });
          }
        } else if (session.order_number == null && (session.status === "open" || session.status === "ready_for_pickup")) {
          await assignOrderNumber(session.id);
        }
      }
    }

    const { data: updated, error: updateErr } = await sb
      .from("payment_attempts")
      .update({
        status: "resolved",
        balance_collected_paise: collectedPaise,
        balance_collection_method: method,
        resolution_note:
          note ||
          (method === "Waived"
            ? "Remaining balance waived by owner"
            : `Collected balance of ₹${(collectedPaise / 100).toFixed(2)} via ${method}`),
        resolved_by: user.id,
        resolved_at: nowIso,
        settled_at: nowIso,
        updated_at: nowIso,
      })
      .eq("id", attempt.id)
      .eq("hotel_id", hotelId)
      .in("status", ["refund_required", "mismatch_pending"])
      .select("*")
      .maybeSingle();

    if (updateErr || !updated) {
      return NextResponse.json({ error: "Failed to resolve payment mismatch" }, { status: 409 });
    }

    if (session && method === "Cash" && collectedPaise > 0 && !cashAlreadyLoggedByMarkAsPaid) {
      const { data: reg } = await sb
        .from("cash_registers")
        .select("id")
        .eq("hotel_id", hotelId)
        .eq("status", "open")
        .maybeSingle();
      if (reg) {
        await sb.from("cash_register_logs").insert({
          register_id: reg.id,
          type: "sale",
          amount: collectedPaise / 100,
          reason: `Balance collected for Session ${session.order_number ? `#${session.order_number}` : session.id.slice(0, 6)}`,
        });
      }
    }

    revalidateTag(`staff-overview-${hotelId}`);
    revalidateTag(`kitchen-orders-${hotelId}`);

    return NextResponse.json({ success: true, attempt: updated });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to resolve payment issue" },
      { status: getAuthErrorStatus(err, 500) }
    );
  }
}
