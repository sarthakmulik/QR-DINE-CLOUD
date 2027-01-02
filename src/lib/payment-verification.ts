import crypto from "crypto";
import Razorpay from "razorpay";
import { createAdminClient } from "@/lib/supabase/admin";
import { assignOrderNumber, markAsPaid } from "@/lib/session-service";
import { enqueueAndKickWhatsappBill } from "@/lib/whatsapp-outbox";
import type {
  Hotel,
  PaymentAttempt,
  PaymentGatewayType,
  PaymentIssueType,
  TableSession,
} from "@/lib/types";

export interface RazorpayOrderRecord {
  id: string;
  amount: number;
  amount_paid?: number;
  currency?: string;
  status: string;
  notes?: Record<string, any> | null;
}

export interface RazorpayPaymentRecord {
  id: string;
  order_id: string;
  amount: number;
  currency?: string;
  status: string;
}

export interface PhonePeStatusResponse {
  success: boolean;
  code: string;
  message?: string;
  data?: {
    merchantId?: string;
    merchantTransactionId?: string;
    transactionId?: string;
    amount?: number;
    state?: string;
  };
}

export interface PaymentGatewayDeps {
  sb?: any;
  now?: () => Date;
  createRazorpayOrder?: (
    creds: { key_id: string; key_secret: string },
    options: {
      amount: number;
      currency: string;
      receipt: string;
      notes: { hotelId: string; sessionId: string };
    }
  ) => Promise<RazorpayOrderRecord>;
  fetchRazorpayOrder?: (
    creds: { key_id: string; key_secret: string },
    orderId: string
  ) => Promise<RazorpayOrderRecord>;
  fetchRazorpayOrderPayments?: (
    creds: { key_id: string; key_secret: string },
    orderId: string
  ) => Promise<RazorpayPaymentRecord[]>;
  fetchRazorpayPayment?: (
    creds: { key_id: string; key_secret: string },
    paymentId: string
  ) => Promise<RazorpayPaymentRecord>;
  callPhonePePay?: (params: {
    apiUrl: string;
    xVerify: string;
    base64Payload: string;
  }) => Promise<any>;
  fetchPhonePeStatus?: (params: {
    apiUrl: string;
    xVerify: string;
    merchantId: string;
  }) => Promise<PhonePeStatusResponse>;
  markAsPaidFn?: typeof markAsPaid;
  assignOrderNumberFn?: typeof assignOrderNumber;
  enqueueWhatsappBillFn?: typeof enqueueAndKickWhatsappBill;
}

export type InitiatePaymentResult =
  | {
      ok: true;
      gateway: "razorpay";
      order_id: string;
      amount: number;
      key_id: string;
      hotel_name: string;
      currency: string;
    }
  | {
      ok: true;
      gateway: "phonepe";
      native_upi: true;
      qr_data: string;
      sessionId: string;
    }
  | {
      ok: false;
      status: number;
      error: string;
      already_paid?: boolean;
      issueRecorded?: boolean;
    };

export type VerifyPaymentResult =
  | {
      ok: true;
      status: 200;
      order_number?: number | null;
      alreadyProcessed?: boolean;
    }
  | {
      ok: false;
      status: number;
      error: string;
      issueRecorded?: boolean;
      authorizedPending?: boolean;
    };

export function safeTimingEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isQuickServiceSession(session: Pick<TableSession, "order_type" | "table_number">): boolean {
  return session.order_type === "direct" && session.table_number === null;
}

function defaultDeps(deps?: PaymentGatewayDeps): Required<PaymentGatewayDeps> {
  return {
    sb: deps?.sb ?? createAdminClient(),
    now: deps?.now ?? (() => new Date()),
    createRazorpayOrder:
      deps?.createRazorpayOrder ??
      (async (creds, options) => {
        const instance = new Razorpay(creds);
        return (await instance.orders.create(options)) as unknown as RazorpayOrderRecord;
      }),
    fetchRazorpayOrder:
      deps?.fetchRazorpayOrder ??
      (async (creds, orderId) => {
        const instance = new Razorpay(creds);
        return (await instance.orders.fetch(orderId)) as unknown as RazorpayOrderRecord;
      }),
    fetchRazorpayOrderPayments:
      deps?.fetchRazorpayOrderPayments ??
      (async (creds, orderId) => {
        const instance = new Razorpay(creds);
        const res = (await instance.orders.fetchPayments(orderId)) as unknown as {
          items?: RazorpayPaymentRecord[];
        };
        return res?.items || [];
      }),
    fetchRazorpayPayment:
      deps?.fetchRazorpayPayment ??
      (async (creds, paymentId) => {
        const instance = new Razorpay(creds);
        return (await instance.payments.fetch(paymentId)) as unknown as RazorpayPaymentRecord;
      }),
    callPhonePePay:
      deps?.callPhonePePay ??
      (async ({ apiUrl, xVerify, base64Payload }) => {
        const res = await fetch(apiUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-VERIFY": xVerify,
          },
          body: JSON.stringify({ request: base64Payload }),
        });
        return res.json();
      }),
    fetchPhonePeStatus:
      deps?.fetchPhonePeStatus ??
      (async ({ apiUrl, xVerify, merchantId }) => {
        const res = await fetch(apiUrl, {
          method: "GET",
          headers: {
            "Content-Type": "application/json",
            "X-VERIFY": xVerify,
            "X-MERCHANT-ID": merchantId,
          },
        });
        return res.json();
      }),
    markAsPaidFn: deps?.markAsPaidFn ?? markAsPaid,
    assignOrderNumberFn: deps?.assignOrderNumberFn ?? assignOrderNumber,
    enqueueWhatsappBillFn: deps?.enqueueWhatsappBillFn ?? enqueueAndKickWhatsappBill,
  };
}

function formatPaiseAsInr(paise: number): string {
  return `₹${(paise / 100).toFixed(2)}`;
}

async function ensureInitiatedAttempt(
  sb: any,
  nowIso: string,
  params: {
    hotelId: string;
    sessionId: string;
    gateway: PaymentGatewayType;
    gatewayOrderId: string;
    expectedAmountPaise: number;
  }
) {
  const { data: existingOpen } = await sb
    .from("payment_attempts")
    .select("*")
    .eq("gateway", params.gateway)
    .eq("gateway_order_id", params.gatewayOrderId)
    .is("gateway_payment_id", null)
    .maybeSingle();

  if (existingOpen) {
    return existingOpen as PaymentAttempt;
  }

  const { data: inserted, error } = await sb
    .from("payment_attempts")
    .insert({
      hotel_id: params.hotelId,
      session_id: params.sessionId,
      gateway: params.gateway,
      gateway_order_id: params.gatewayOrderId,
      gateway_payment_id: null,
      expected_amount_paise: params.expectedAmountPaise,
      paid_amount_paise: null,
      status: "initiated",
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select("*")
    .maybeSingle();

  if (error?.code === "23505") {
    const { data: raced } = await sb
      .from("payment_attempts")
      .select("*")
      .eq("gateway", params.gateway)
      .eq("gateway_order_id", params.gatewayOrderId)
      .is("gateway_payment_id", null)
      .maybeSingle();
    return raced as PaymentAttempt | null;
  }
  if (error) throw error;
  return inserted as PaymentAttempt;
}

async function recordPaymentAttemptWithPayment(
  sb: any,
  nowIso: string,
  params: {
    hotelId: string;
    sessionId: string | null;
    gateway: PaymentGatewayType;
    gatewayOrderId: string;
    gatewayPaymentId: string;
    expectedAmountPaise: number;
    paidAmountPaise: number;
    status: PaymentAttempt["status"];
    issueType?: PaymentIssueType | null;
    issueDescription?: string | null;
    settledAt?: string | null;
  }
): Promise<{ attempt: PaymentAttempt; conflictOnExisting: boolean }> {
  // 1. Check if this exact payment ID is already recorded
  const { data: existingPayment } = await sb
    .from("payment_attempts")
    .select("*")
    .eq("gateway", params.gateway)
    .eq("gateway_payment_id", params.gatewayPaymentId)
    .maybeSingle();

  if (existingPayment) {
    return { attempt: existingPayment as PaymentAttempt, conflictOnExisting: true };
  }

  // 2. Claim the open 'initiated' row on this gateway order if it has no payment ID yet
  const { data: claimed } = await sb
    .from("payment_attempts")
    .update({
      paid_amount_paise: params.paidAmountPaise,
      gateway_payment_id: params.gatewayPaymentId,
      expected_amount_paise: params.expectedAmountPaise,
      status: params.status,
      issue_type: params.issueType ?? null,
      issue_description: params.issueDescription ?? null,
      settled_at: params.settledAt ?? null,
      updated_at: nowIso,
    })
    .eq("gateway", params.gateway)
    .eq("gateway_order_id", params.gatewayOrderId)
    .is("gateway_payment_id", null)
    .select("*")
    .maybeSingle();

  if (claimed) {
    return { attempt: claimed as PaymentAttempt, conflictOnExisting: false };
  }

  // 3. Different payment ID on same order OR pre-deploy order without initiated row: insert its own row
  const { data: inserted, error } = await sb
    .from("payment_attempts")
    .insert({
      hotel_id: params.hotelId,
      session_id: params.sessionId,
      gateway: params.gateway,
      gateway_order_id: params.gatewayOrderId,
      gateway_payment_id: params.gatewayPaymentId,
      expected_amount_paise: params.expectedAmountPaise,
      paid_amount_paise: params.paidAmountPaise,
      status: params.status,
      issue_type: params.issueType ?? null,
      issue_description: params.issueDescription ?? null,
      settled_at: params.settledAt ?? null,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select("*")
    .maybeSingle();

  if (error?.code === "23505") {
    const { data: raced } = await sb
      .from("payment_attempts")
      .select("*")
      .eq("gateway", params.gateway)
      .eq("gateway_payment_id", params.gatewayPaymentId)
      .maybeSingle();
    if (raced) {
      return { attempt: raced as PaymentAttempt, conflictOnExisting: true };
    }
  }
  if (error || !inserted) {
    throw error || new Error("Failed to record payment attempt");
  }

  return { attempt: inserted as PaymentAttempt, conflictOnExisting: false };
}

async function updateAttemptStatus(
  sb: any,
  nowIso: string,
  attemptId: string,
  patch: Partial<{
    status: PaymentAttempt["status"];
    issue_type: PaymentIssueType | null;
    issue_description: string | null;
    settled_at: string | null;
    paid_amount_paise: number;
    expected_amount_paise: number;
  }>
) {
  const { error } = await sb
    .from("payment_attempts")
    .update({ ...patch, updated_at: nowIso })
    .eq("id", attemptId);
  if (error) {
    throw new Error(error.message || "Failed to update payment attempt");
  }
}

async function settleCapturedPayment(
  d: Required<PaymentGatewayDeps>,
  params: {
    hotelId: string;
    sessionId: string;
    expectedTableNumber?: number;
    gateway: PaymentGatewayType;
    gatewayOrderId: string;
    gatewayPaymentId: string;
    paidAmountPaise: number;
    orderAmountPaise?: number;
    notesHotelId?: string | null;
    notesSessionId?: string | null;
    isWebhook?: boolean;
  }
): Promise<VerifyPaymentResult> {
  const { sb } = d;
  const nowIso = d.now().toISOString();
  const isWebhook = Boolean(params.isWebhook);

  // 1. Check if this gateway_payment_id already exists on payment_attempts
  const { data: existingAttempt } = await sb
    .from("payment_attempts")
    .select("*")
    .eq("gateway", params.gateway)
    .eq("gateway_payment_id", params.gatewayPaymentId)
    .maybeSingle();

  if (existingAttempt) {
    const attempt = existingAttempt as PaymentAttempt;
    const matchesOrphanOrder =
      attempt.session_id === null && attempt.gateway_order_id === params.gatewayOrderId;
    if (
      attempt.hotel_id !== params.hotelId ||
      (attempt.session_id !== params.sessionId && !matchesOrphanOrder)
    ) {
      return { ok: false, status: 409, error: "Payment ID has already been used on another order" };
    }

    if (attempt.status === "settled") {
      const { data: settledSession } = await sb
        .from("table_sessions")
        .select("order_number")
        .eq("id", params.sessionId)
        .eq("hotel_id", params.hotelId)
        .maybeSingle();
      return {
        ok: true,
        status: 200,
        alreadyProcessed: true,
        order_number: settledSession?.order_number ?? null,
      };
    }

    if (
      attempt.status === "refund_required" ||
      attempt.status === "mismatch_pending" ||
      attempt.status === "resolved"
    ) {
      if (isWebhook) {
        return {
          ok: true,
          status: 200,
          alreadyProcessed: true,
        };
      }
      return {
        ok: false,
        status: 409,
        issueRecorded: true,
        error: attempt.issue_description || "Payment requires owner resolution or refund.",
      };
    }
    // If attempt.status === 'authorized' or 'captured', fall through and settle/evaluate now.
  }

  // 2. Check legacy table_sessions payment_reference / verified_payment_id for cross-session replay
  const { data: conflictingSession } = await sb
    .from("table_sessions")
    .select("id")
    .neq("id", params.sessionId)
    .or(`verified_payment_id.eq.${params.gatewayPaymentId},payment_reference.eq.${params.gatewayPaymentId}`)
    .limit(1)
    .maybeSingle();

  if (conflictingSession) {
    return { ok: false, status: 409, error: "Payment ID has already been used on another session" };
  }

  // 3. Load session scoped to hotelId
  const { data: session } = await sb
    .from("table_sessions")
    .select("*")
    .eq("id", params.sessionId)
    .eq("hotel_id", params.hotelId)
    .maybeSingle();

  // 3a. Session was deleted (e.g. table deleted -> session_id IS NULL in payment_attempts)
  if (!session) {
    const { data: orphanedAttempts } = await sb
      .from("payment_attempts")
      .select("*")
      .eq("hotel_id", params.hotelId)
      .eq("gateway", params.gateway)
      .eq("gateway_order_id", params.gatewayOrderId)
      .limit(1);

    const orphanedAttempt = orphanedAttempts?.[0] as PaymentAttempt | undefined;
    if (!orphanedAttempt) {
      return { ok: false, status: 404, error: "Session not found" };
    }

    const desc = `Late captured payment (${params.gatewayPaymentId}) received after the order session was deleted; refund ${formatPaiseAsInr(params.paidAmountPaise)} to customer.`;
    if (existingAttempt) {
      await updateAttemptStatus(sb, nowIso, (existingAttempt as PaymentAttempt).id, {
        status: "refund_required",
        issue_type: "cancelled_order",
        issue_description: desc,
        paid_amount_paise: params.paidAmountPaise,
      });
    } else {
      await recordPaymentAttemptWithPayment(sb, nowIso, {
        hotelId: params.hotelId,
        sessionId: null,
        gateway: params.gateway,
        gatewayOrderId: params.gatewayOrderId,
        gatewayPaymentId: params.gatewayPaymentId,
        expectedAmountPaise: orphanedAttempt.expected_amount_paise || params.orderAmountPaise || params.paidAmountPaise,
        paidAmountPaise: params.paidAmountPaise,
        status: "refund_required",
        issueType: "cancelled_order",
        issueDescription: desc,
      });
    }

    if (isWebhook) {
      return { ok: true, status: 200 };
    }
    return { ok: false, status: 409, issueRecorded: true, error: desc };
  }

  if (
    params.expectedTableNumber !== undefined &&
    session.table_number !== params.expectedTableNumber
  ) {
    return { ok: false, status: 404, error: "Session not found for this table" };
  }

  const quickService = isQuickServiceSession(session);
  const currentTotalPaise = Math.round(Number(session.total) * 100);
  const attemptExpectedPaise =
    currentTotalPaise > 0
      ? currentTotalPaise
      : params.orderAmountPaise || session.expected_payment_amount_paise || params.paidAmountPaise;

  // 4. Same payment ID already settled this session -> complete any interrupted post-update writes idempotently
  if (
    session.verified_payment_id === params.gatewayPaymentId ||
    (session.payment_reference === params.gatewayPaymentId &&
      (session.status === "closed" || (quickService && (session.status === "open" || session.status === "ready_for_pickup"))))
  ) {
    let repairedOrderNumber = session.order_number ?? null;

    if (quickService && repairedOrderNumber == null) {
      repairedOrderNumber = await d.assignOrderNumberFn(session.id);
    }

    if (!quickService && session.table_id) {
      const { error: tableClearErr } = await sb
        .from("restaurant_tables")
        .update({ current_session_id: null })
        .eq("id", session.table_id)
        .eq("current_session_id", session.id);
      if (tableClearErr) {
        throw new Error(tableClearErr.message || "Failed to release table");
      }
    }

    if (existingAttempt && (existingAttempt as PaymentAttempt).status !== "settled") {
      await updateAttemptStatus(sb, nowIso, (existingAttempt as PaymentAttempt).id, {
        status: "settled",
        settled_at: nowIso,
        paid_amount_paise: params.paidAmountPaise,
      });
    }

    return {
      ok: true,
      status: 200,
      alreadyProcessed: true,
      order_number: repairedOrderNumber,
    };
  }

  // 5. Session was ALREADY paid by a DIFFERENT payment ID (or settled manually) -> ALWAYS flag for refund!
  const sessionAlreadyPaid =
    Boolean(session.verified_payment_id && session.verified_payment_id !== params.gatewayPaymentId) ||
    session.status === "closed" ||
    (quickService && (session.status === "open" || session.status === "ready_for_pickup"));

  if (sessionAlreadyPaid) {
    const existingRef = session.verified_payment_id || session.payment_reference || session.payment_method || "previous payment";
    const desc = `Second captured payment (${params.gatewayPaymentId}, ${formatPaiseAsInr(params.paidAmountPaise)}) received after session was already paid (${existingRef}). Refund required.`;

    if (existingAttempt) {
      await updateAttemptStatus(sb, nowIso, (existingAttempt as PaymentAttempt).id, {
        status: "refund_required",
        issue_type: "duplicate_payment",
        issue_description: desc,
        paid_amount_paise: params.paidAmountPaise,
      });
    } else {
      await recordPaymentAttemptWithPayment(sb, nowIso, {
        hotelId: params.hotelId,
        sessionId: session.id,
        gateway: params.gateway,
        gatewayOrderId: params.gatewayOrderId,
        gatewayPaymentId: params.gatewayPaymentId,
        expectedAmountPaise: attemptExpectedPaise,
        paidAmountPaise: params.paidAmountPaise,
        status: "refund_required",
        issueType: "duplicate_payment",
        issueDescription: desc,
      });
    }

    if (isWebhook) {
      return { ok: true, status: 200 };
    }
    return { ok: false, status: 409, issueRecorded: true, error: desc };
  }

  // 6. Verify gateway order belongs to this session
  let orderBelongsToSession = false;
  if (params.gateway === "razorpay") {
    const notesMatch =
      params.notesHotelId === params.hotelId && params.notesSessionId === session.id;
    if (!notesMatch) {
      return { ok: false, status: 400, error: "Gateway order notes do not match this hotel/session" };
    }
    if (session.razorpay_order_id === params.gatewayOrderId) {
      orderBelongsToSession = true;
    } else if (!session.razorpay_order_id) {
      // Pre-deploy in-flight session compatibility: notesMatch already proven above.
      orderBelongsToSession = true;
    } else {
      const { data: priorOrderAttempt } = await sb
        .from("payment_attempts")
        .select("id")
        .eq("hotel_id", params.hotelId)
        .eq("session_id", session.id)
        .eq("gateway", "razorpay")
        .eq("gateway_order_id", params.gatewayOrderId)
        .limit(1)
        .maybeSingle();
      orderBelongsToSession = Boolean(priorOrderAttempt);
    }
  } else {
    const currentPhonePeOrder = session.phonepe_transaction_id || session.payment_reference;
    if (currentPhonePeOrder === params.gatewayOrderId) {
      orderBelongsToSession = true;
    } else {
      const { data: priorOrderAttempt } = await sb
        .from("payment_attempts")
        .select("id")
        .eq("hotel_id", params.hotelId)
        .eq("session_id", session.id)
        .eq("gateway", "phonepe")
        .eq("gateway_order_id", params.gatewayOrderId)
        .limit(1)
        .maybeSingle();
      orderBelongsToSession = Boolean(priorOrderAttempt);
    }
  }

  if (!orderBelongsToSession) {
    return { ok: false, status: 400, error: "Payment order does not match this session" };
  }

  // 7. Cancelled session handling: reopen ONLY if Quick Service auto-cleanup cancelled it; never reopen staff-cancelled
  if (session.status === "cancelled") {
    const canReopenAutoCancelled =
      quickService &&
      session.cancelled_by === "auto_cleanup" &&
      currentTotalPaise > 0 &&
      params.paidAmountPaise === currentTotalPaise;

    if (!canReopenAutoCancelled) {
      const reason =
        session.cancelled_by === "staff"
          ? "Order was cancelled by staff; do not send to kitchen. Refund customer."
          : session.cancelled_by !== "auto_cleanup"
            ? "Order was cancelled; cannot verify auto-cleanup origin. Refund customer."
            : `Order was auto-cancelled and paid amount (${formatPaiseAsInr(params.paidAmountPaise)}) did not match bill (${formatPaiseAsInr(currentTotalPaise)}). Refund customer.`;

      if (existingAttempt) {
        await updateAttemptStatus(sb, nowIso, (existingAttempt as PaymentAttempt).id, {
          status: "refund_required",
          issue_type: "cancelled_order",
          issue_description: reason,
          paid_amount_paise: params.paidAmountPaise,
        });
      } else {
        await recordPaymentAttemptWithPayment(sb, nowIso, {
          hotelId: params.hotelId,
          sessionId: session.id,
          gateway: params.gateway,
          gatewayOrderId: params.gatewayOrderId,
          gatewayPaymentId: params.gatewayPaymentId,
          expectedAmountPaise: attemptExpectedPaise,
          paidAmountPaise: params.paidAmountPaise,
          status: "refund_required",
          issueType: "cancelled_order",
          issueDescription: reason,
        });
      }

      if (isWebhook) return { ok: true, status: 200 };
      return { ok: false, status: 409, issueRecorded: true, error: reason };
    }
  }

  // 8. Validate payable status
  const isPayable = quickService
    ? session.status === "payment_pending" ||
      (session.status === "cancelled" && session.cancelled_by === "auto_cleanup")
    : session.status === "checkout_initiated" || session.status === "bill_printed";

  if (!isPayable) {
    return { ok: false, status: 400, error: "Order is not in a payable state" };
  }

  // 9. Amount vs current bill total check (never drop captured customer payment!)
  if (currentTotalPaise <= 0 || params.paidAmountPaise !== currentTotalPaise) {
    const isUnderpayment = params.paidAmountPaise < currentTotalPaise;
    const diffPaise = Math.abs(currentTotalPaise - params.paidAmountPaise);
    const issueType: PaymentIssueType = isUnderpayment ? "underpayment" : "overpayment";
    const issueStatus = isUnderpayment ? "mismatch_pending" : "refund_required";
    const issueDescription = isUnderpayment
      ? `Bill changed after payment started: paid ${formatPaiseAsInr(params.paidAmountPaise)} (${params.gatewayPaymentId}) against current bill ${formatPaiseAsInr(currentTotalPaise)}. Collect remaining balance of ${formatPaiseAsInr(diffPaise)}.`
      : `Bill changed after payment started: paid ${formatPaiseAsInr(params.paidAmountPaise)} (${params.gatewayPaymentId}) against current bill ${formatPaiseAsInr(currentTotalPaise)}. Refund ${formatPaiseAsInr(diffPaise)}.`;

    if (existingAttempt) {
      await updateAttemptStatus(sb, nowIso, (existingAttempt as PaymentAttempt).id, {
        status: issueStatus,
        issue_type: issueType,
        issue_description: issueDescription,
        expected_amount_paise: currentTotalPaise > 0 ? currentTotalPaise : params.paidAmountPaise,
        paid_amount_paise: params.paidAmountPaise,
      });
    } else {
      await recordPaymentAttemptWithPayment(sb, nowIso, {
        hotelId: params.hotelId,
        sessionId: session.id,
        gateway: params.gateway,
        gatewayOrderId: params.gatewayOrderId,
        gatewayPaymentId: params.gatewayPaymentId,
        expectedAmountPaise: currentTotalPaise > 0 ? currentTotalPaise : params.paidAmountPaise,
        paidAmountPaise: params.paidAmountPaise,
        status: issueStatus,
        issueType,
        issueDescription,
      });
    }

    // Store paid_amount_paise on session if unset so UI/staff see payment was captured without closing bill
    if (!session.paid_amount_paise) {
      await sb
        .from("table_sessions")
        .update({ paid_amount_paise: params.paidAmountPaise })
        .eq("id", session.id)
        .is("paid_amount_paise", null);
    }

    if (isWebhook) return { ok: true, status: 200 };
    return { ok: false, status: 409, issueRecorded: true, error: issueDescription };
  }

  // 10. Record captured attempt (or upgrade authorized attempt), then WIN conditional session update FIRST
  let activeAttemptId: string;
  if (existingAttempt) {
    activeAttemptId = (existingAttempt as PaymentAttempt).id;
    await updateAttemptStatus(sb, nowIso, activeAttemptId, {
      status: "captured",
      paid_amount_paise: params.paidAmountPaise,
      expected_amount_paise: currentTotalPaise,
      issue_type: null,
      issue_description: null,
    });
  } else {
    const rec = await recordPaymentAttemptWithPayment(sb, nowIso, {
      hotelId: params.hotelId,
      sessionId: session.id,
      gateway: params.gateway,
      gatewayOrderId: params.gatewayOrderId,
      gatewayPaymentId: params.gatewayPaymentId,
      expectedAmountPaise: currentTotalPaise,
      paidAmountPaise: params.paidAmountPaise,
      status: "captured",
    });
    activeAttemptId = rec.attempt.id;

    if (rec.conflictOnExisting) {
      // Another worker concurrently claimed/inserted this same payment ID — handle idempotently
      if (rec.attempt.status === "settled") {
        const { data: latest } = await sb
          .from("table_sessions")
          .select("order_number")
          .eq("id", session.id)
          .maybeSingle();
        return { ok: true, status: 200, alreadyProcessed: true, order_number: latest?.order_number ?? null };
      }
      if (rec.attempt.status === "refund_required" || rec.attempt.status === "mismatch_pending") {
        if (isWebhook) return { ok: true, status: 200, alreadyProcessed: true };
        return {
          ok: false,
          status: 409,
          issueRecorded: true,
          error: rec.attempt.issue_description || "Payment requires resolution.",
        };
      }
    }
  }

  // 11. Conditional session settlement (only the winner runs assignOrderNumber / inventory / loyalty / WhatsApp)
  if (!quickService) {
    try {
      await d.markAsPaidFn(
        session.id,
        session.payment_method ?? "UPI",
        session,
        undefined,
        {
          verifiedPaymentId: params.gatewayPaymentId,
          paidAmountPaise: params.paidAmountPaise,
          paymentReference: params.gatewayPaymentId,
          expectedStatuses: ["checkout_initiated", "bill_printed"],
        }
      );

      await updateAttemptStatus(sb, nowIso, activeAttemptId, {
        status: "settled",
        settled_at: nowIso,
      });

      return { ok: true, status: 200 };
    } catch (err: any) {
      if (err?.message === "ALREADY_CLOSED") {
        const { data: winner } = await sb
          .from("table_sessions")
          .select("verified_payment_id, payment_reference, order_number")
          .eq("id", session.id)
          .maybeSingle();

        if (
          winner?.verified_payment_id === params.gatewayPaymentId ||
          winner?.payment_reference === params.gatewayPaymentId
        ) {
          await updateAttemptStatus(sb, nowIso, activeAttemptId, {
            status: "settled",
            settled_at: nowIso,
          });
          return {
            ok: true,
            status: 200,
            alreadyProcessed: true,
            order_number: winner?.order_number ?? null,
          };
        }

        const desc = `Second captured payment (${params.gatewayPaymentId}) lost settlement race to (${winner?.verified_payment_id || "another payment"}). Refund required.`;
        await updateAttemptStatus(sb, nowIso, activeAttemptId, {
          status: "refund_required",
          issue_type: "duplicate_payment",
          issue_description: desc,
        });
        if (isWebhook) return { ok: true, status: 200 };
        return { ok: false, status: 409, issueRecorded: true, error: desc };
      }
      throw err;
    }
  } else {
    // Quick Service: Win conditional status update BEFORE assignOrderNumber()!
    let winQuery = sb
      .from("table_sessions")
      .update({
        status: "open",
        payment_method: session.payment_method ?? "UPI",
        payment_reference: params.gatewayPaymentId,
        verified_payment_id: params.gatewayPaymentId,
        paid_amount_paise: params.paidAmountPaise,
        closed_at: null,
        cancelled_by: null,
      })
      .eq("id", session.id)
      .eq("hotel_id", params.hotelId)
      .eq("status", session.status)
      .is("verified_payment_id", null);

    if (session.status === "cancelled") {
      winQuery = winQuery.eq("cancelled_by", "auto_cleanup");
    }

    const { data: wonRow, error: winErr } = await winQuery
      .select("id, order_number")
      .maybeSingle();

    if (winErr) {
      throw winErr;
    }

    if (!wonRow) {
      const { data: winner } = await sb
        .from("table_sessions")
        .select("verified_payment_id, payment_reference, order_number")
        .eq("id", session.id)
        .maybeSingle();

      if (
        winner?.verified_payment_id === params.gatewayPaymentId ||
        winner?.payment_reference === params.gatewayPaymentId
      ) {
        await updateAttemptStatus(sb, nowIso, activeAttemptId, {
          status: "settled",
          settled_at: nowIso,
        });
        return {
          ok: true,
          status: 200,
          alreadyProcessed: true,
          order_number: winner?.order_number ?? null,
        };
      }

      const desc = `Second captured payment (${params.gatewayPaymentId}) lost settlement race to (${winner?.verified_payment_id || "another payment"}). Refund required.`;
      await updateAttemptStatus(sb, nowIso, activeAttemptId, {
        status: "refund_required",
        issue_type: "duplicate_payment",
        issue_description: desc,
      });
      if (isWebhook) return { ok: true, status: 200 };
      return { ok: false, status: 409, issueRecorded: true, error: desc };
    }

    // Only the winning request assigns order_number!
    const orderNumber = await d.assignOrderNumberFn(session.id);

    await updateAttemptStatus(sb, nowIso, activeAttemptId, {
      status: "settled",
      settled_at: nowIso,
    });

    if (session.customer_phone && !(session as any).erase_phone_on_close) {
      d.enqueueWhatsappBillFn(
        {
          sessionId: session.id,
          hotelId: params.hotelId,
          session: {
            ...session,
            order_number: orderNumber,
            payment_method: session.payment_method ?? "UPI",
          },
          phoneNumber: session.customer_phone,
          orderNumber,
          total: Number(session.total || 0),
          orderType: session.order_type ?? "quick_service",
          paymentMethod: session.payment_method ?? "UPI",
        },
        { sb }
      );
    }

    return { ok: true, status: 200, order_number: orderNumber };
  }
}

export async function initiateGatewayPayment(
  params: {
    hotelId: string;
    sessionId: string;
    expectedTableNumber?: number;
    originUrl: string;
  },
  deps?: PaymentGatewayDeps
): Promise<InitiatePaymentResult> {
  const d = defaultDeps(deps);
  const { sb } = d;
  const nowIso = d.now().toISOString();

  const { data: session, error: sessionErr } = await sb
    .from("table_sessions")
    .select("*")
    .eq("id", params.sessionId)
    .eq("hotel_id", params.hotelId)
    .maybeSingle();

  if (sessionErr || !session) {
    return { ok: false, status: 404, error: "Session not found" };
  }

  if (
    params.expectedTableNumber !== undefined &&
    session.table_number !== params.expectedTableNumber
  ) {
    return { ok: false, status: 404, error: "Session not found" };
  }

  const quickService = isQuickServiceSession(session);
  const isPayable = quickService
    ? session.status === "payment_pending"
    : session.status === "checkout_initiated" || session.status === "bill_printed";

  if (!isPayable) {
    const alreadySettled =
      session.status === "closed" ||
      (quickService && (session.status === "open" || session.status === "ready_for_pickup"));
    if (alreadySettled) {
      return {
        ok: false,
        status: 409,
        already_paid: true,
        error: "Payment has already been completed for this order.",
      };
    }
    return { ok: false, status: 400, error: "Order is not in a payable state." };
  }

  if (session.verified_payment_id) {
    return {
      ok: false,
      status: 409,
      already_paid: true,
      error: "Payment has already been completed for this order.",
    };
  }

  const totalPaise = Math.round(Number(session.total) * 100);
  if (!Number.isFinite(totalPaise) || totalPaise <= 0) {
    return { ok: false, status: 400, error: "Order total must be greater than zero." };
  }

  const { data: hotel, error: hotelErr } = await sb
    .from("hotels")
    .select("id, name, payment_settings")
    .eq("id", params.hotelId)
    .maybeSingle();

  if (hotelErr || !hotel) {
    return { ok: false, status: 404, error: "Hotel not found" };
  }

  const ps = hotel.payment_settings;
  if (!ps || ps.active_pg === "none") {
    return { ok: false, status: 400, error: "No active payment gateway configured" };
  }

  // Record payment_started_at without bumping start_time
  await sb
    .from("table_sessions")
    .update({ payment_started_at: nowIso })
    .eq("id", session.id)
    .eq("hotel_id", params.hotelId);

  // ─── RAZORPAY ──────────────────────────────────────────────────────────────
  if (ps.active_pg === "razorpay" && ps.razorpay) {
    const creds = {
      key_id: ps.razorpay.key_id,
      key_secret: ps.razorpay.key_secret,
    };

    if (session.razorpay_order_id) {
      const existingOrder = await d.fetchRazorpayOrder(creds, session.razorpay_order_id);
      const payments = await d.fetchRazorpayOrderPayments(creds, session.razorpay_order_id);
      const capturedPayment = payments.find((p) => p.status === "captured");
      const authorizedPayment = payments.find((p) => p.status === "authorized");

      if (capturedPayment) {
        const settleRes = await settleCapturedPayment(d, {
          hotelId: params.hotelId,
          sessionId: session.id,
          expectedTableNumber: params.expectedTableNumber,
          gateway: "razorpay",
          gatewayOrderId: existingOrder.id,
          gatewayPaymentId: capturedPayment.id,
          paidAmountPaise: Number(capturedPayment.amount),
          orderAmountPaise: Number(existingOrder.amount),
          notesHotelId: existingOrder.notes?.hotelId ?? null,
          notesSessionId: existingOrder.notes?.sessionId ?? null,
          isWebhook: false,
        });
        return {
          ok: false,
          status: 409,
          already_paid: settleRes.ok,
          issueRecorded: !settleRes.ok && settleRes.issueRecorded,
          error: settleRes.ok
            ? "Payment has already been completed for this order."
            : settleRes.error,
        };
      }

      if (authorizedPayment) {
        await recordPaymentAttemptWithPayment(sb, nowIso, {
          hotelId: params.hotelId,
          sessionId: session.id,
          gateway: "razorpay",
          gatewayOrderId: existingOrder.id,
          gatewayPaymentId: authorizedPayment.id,
          expectedAmountPaise: totalPaise,
          paidAmountPaise: Number(authorizedPayment.amount),
          status: "authorized",
        });
        return {
          ok: false,
          status: 409,
          error:
            "Your bank has authorized a payment and capture is pending. Please wait instead of paying again.",
        };
      }

      // Unpaid existing order with identical bill -> reuse it cleanly
      if (
        existingOrder.status !== "paid" &&
        Number(existingOrder.amount) === totalPaise &&
        session.expected_payment_amount_paise === totalPaise
      ) {
        await ensureInitiatedAttempt(sb, nowIso, {
          hotelId: params.hotelId,
          sessionId: session.id,
          gateway: "razorpay",
          gatewayOrderId: existingOrder.id,
          expectedAmountPaise: totalPaise,
        });
        return {
          ok: true,
          gateway: "razorpay",
          order_id: existingOrder.id,
          amount: Number(existingOrder.amount),
          key_id: creds.key_id,
          hotel_name: hotel.name,
          currency: existingOrder.currency || "INR",
        };
      }
    }

    // Create new Razorpay order with mandatory notes { hotelId, sessionId }
    const order = await d.createRazorpayOrder(creds, {
      amount: totalPaise,
      currency: "INR",
      receipt: session.id.slice(0, 36),
      notes: {
        hotelId: params.hotelId,
        sessionId: session.id,
      },
    });

    // CAS against the order ID, expected paise, and session total we read (replaces old order if bill changed)
    let rzpCas = sb
      .from("table_sessions")
      .update({
        razorpay_order_id: order.id,
        expected_payment_amount_paise: totalPaise,
        payment_started_at: nowIso,
      })
      .eq("id", session.id)
      .eq("hotel_id", params.hotelId)
      .is("verified_payment_id", null)
      .eq("total", session.total);

    rzpCas =
      session.razorpay_order_id == null
        ? rzpCas.is("razorpay_order_id", null)
        : rzpCas.eq("razorpay_order_id", session.razorpay_order_id);

    rzpCas =
      session.expected_payment_amount_paise == null
        ? rzpCas.is("expected_payment_amount_paise", null)
        : rzpCas.eq("expected_payment_amount_paise", session.expected_payment_amount_paise);

    const { data: casWon, error: casErr } = await rzpCas.select("id").maybeSingle();
    if (casErr) {
      throw casErr;
    }

    if (!casWon) {
      const { data: latestSession } = await sb
        .from("table_sessions")
        .select("id, status, total, razorpay_order_id, expected_payment_amount_paise, verified_payment_id")
        .eq("id", session.id)
        .eq("hotel_id", params.hotelId)
        .maybeSingle();

      if (!latestSession) {
        return { ok: false, status: 404, error: "Session not found" };
      }

      if (latestSession.verified_payment_id || latestSession.status === "closed") {
        return {
          ok: false,
          status: 409,
          already_paid: true,
          error: "Payment has already been completed for this order.",
        };
      }

      const latestTotalPaise = Math.round(Number(latestSession.total) * 100);
      if (
        latestSession.razorpay_order_id &&
        latestTotalPaise === totalPaise &&
        latestSession.expected_payment_amount_paise === latestTotalPaise
      ) {
        const winnerOrder = await d
          .fetchRazorpayOrder(creds, latestSession.razorpay_order_id)
          .catch(() => null);
        if (winnerOrder && Number(winnerOrder.amount) === latestTotalPaise && winnerOrder.status !== "paid") {
          await ensureInitiatedAttempt(sb, nowIso, {
            hotelId: params.hotelId,
            sessionId: session.id,
            gateway: "razorpay",
            gatewayOrderId: winnerOrder.id,
            expectedAmountPaise: latestTotalPaise,
          });
          return {
            ok: true,
            gateway: "razorpay",
            order_id: winnerOrder.id,
            amount: Number(winnerOrder.amount),
            key_id: creds.key_id,
            hotel_name: hotel.name,
            currency: winnerOrder.currency || "INR",
          };
        }
      }

      return {
        ok: false,
        status: 409,
        error: "Your bill amount changed while preparing payment. Please tap Pay again.",
      };
    }

    await ensureInitiatedAttempt(sb, nowIso, {
      hotelId: params.hotelId,
      sessionId: session.id,
      gateway: "razorpay",
      gatewayOrderId: order.id,
      expectedAmountPaise: totalPaise,
    });

    return {
      ok: true,
      gateway: "razorpay",
      order_id: order.id,
      amount: Number(order.amount),
      key_id: creds.key_id,
      hotel_name: hotel.name,
      currency: order.currency || "INR",
    };
  }

  // ─── PHONEPE ───────────────────────────────────────────────────────────────
  if (ps.active_pg === "phonepe" && ps.phonepe) {
    const { merchant_id, salt_key, salt_index, env } = ps.phonepe;
    const prevTxnId = session.phonepe_transaction_id || session.payment_reference;

    if (prevTxnId && prevTxnId.startsWith("T")) {
      const statusUrl =
        env === "PROD"
          ? `https://api.phonepe.com/apis/hermes/pg/v1/status/${merchant_id}/${prevTxnId}`
          : `https://api-preprod.phonepe.com/apis/pg-sandbox/pg/v1/status/${merchant_id}/${prevTxnId}`;
      const sha = crypto
        .createHash("sha256")
        .update(`/pg/v1/status/${merchant_id}/${prevTxnId}${salt_key}`)
        .digest("hex");
      const statusRes = await d
        .fetchPhonePeStatus({ apiUrl: statusUrl, xVerify: `${sha}###${salt_index}`, merchantId: merchant_id })
        .catch(() => null);

      if (statusRes?.success && statusRes.code === "PAYMENT_SUCCESS") {
        const paidPaise = Number(statusRes.data?.amount ?? totalPaise);
        const gatewayPaymentId = statusRes.data?.transactionId || prevTxnId;
        const settleRes = await settleCapturedPayment(d, {
          hotelId: params.hotelId,
          sessionId: session.id,
          expectedTableNumber: params.expectedTableNumber,
          gateway: "phonepe",
          gatewayOrderId: prevTxnId,
          gatewayPaymentId,
          paidAmountPaise: paidPaise,
          orderAmountPaise: session.expected_payment_amount_paise ?? paidPaise,
          isWebhook: false,
        });
        return {
          ok: false,
          status: 409,
          already_paid: settleRes.ok,
          issueRecorded: !settleRes.ok && settleRes.issueRecorded,
          error: settleRes.ok
            ? "Payment has already been completed for this order."
            : settleRes.error,
        };
      }
    }

    const transactionId = `T${Date.now()}_${session.id.replace(/-/g, "").slice(0, 8)}`;
    const redirectUrl = `${params.originUrl}/api/webhooks/phonepe/redirect?hotelId=${params.hotelId}&sessionId=${session.id}`;
    const callbackUrl = `${params.originUrl}/api/webhooks/phonepe/callback?hotelId=${params.hotelId}&sessionId=${session.id}`;

    const payload = {
      merchantId: merchant_id,
      merchantTransactionId: transactionId,
      merchantUserId: `U${session.id.slice(0, 30)}`,
      amount: totalPaise,
      redirectUrl,
      redirectMode: "POST",
      callbackUrl,
      paymentInstrument: {
        type: "UPI_QR",
      },
    };

    const base64Payload = Buffer.from(JSON.stringify(payload)).toString("base64");
    const sha256 = crypto
      .createHash("sha256")
      .update(base64Payload + "/pg/v1/pay" + salt_key)
      .digest("hex");
    const xVerify = `${sha256}###${salt_index}`;
    const apiUrl =
      env === "PROD"
        ? "https://api.phonepe.com/apis/hermes/pg/v1/pay"
        : "https://api-preprod.phonepe.com/apis/pg-sandbox/pg/v1/pay";

    const phonePeData = await d.callPhonePePay({ apiUrl, xVerify, base64Payload });

    if (!phonePeData?.success) {
      return { ok: false, status: 400, error: phonePeData?.message || "PhonePe API Error" };
    }

    // CAS against transaction ID, expected paise, and session total so changed bills or parallel taps never return stale QRs
    let peCas = sb
      .from("table_sessions")
      .update({
        phonepe_transaction_id: transactionId,
        expected_payment_amount_paise: totalPaise,
        payment_started_at: nowIso,
      })
      .eq("id", session.id)
      .eq("hotel_id", params.hotelId)
      .is("verified_payment_id", null)
      .eq("total", session.total);

    peCas =
      session.phonepe_transaction_id == null
        ? peCas.is("phonepe_transaction_id", null)
        : peCas.eq("phonepe_transaction_id", session.phonepe_transaction_id);

    peCas =
      session.expected_payment_amount_paise == null
        ? peCas.is("expected_payment_amount_paise", null)
        : peCas.eq("expected_payment_amount_paise", session.expected_payment_amount_paise);

    const { data: peWon, error: peErr } = await peCas.select("id").maybeSingle();
    if (peErr) {
      throw peErr;
    }

    if (!peWon) {
      const { data: latestSession } = await sb
        .from("table_sessions")
        .select("id, status, total, verified_payment_id")
        .eq("id", session.id)
        .eq("hotel_id", params.hotelId)
        .maybeSingle();

      if (latestSession?.verified_payment_id || latestSession?.status === "closed") {
        return {
          ok: false,
          status: 409,
          already_paid: true,
          error: "Payment has already been completed for this order.",
        };
      }

      return {
        ok: false,
        status: 409,
        error: "Your bill total changed or another payment request is already open. Please tap Pay again.",
      };
    }

    await ensureInitiatedAttempt(sb, nowIso, {
      hotelId: params.hotelId,
      sessionId: session.id,
      gateway: "phonepe",
      gatewayOrderId: transactionId,
      expectedAmountPaise: totalPaise,
    });

    return {
      ok: true,
      gateway: "phonepe",
      native_upi: true,
      qr_data: phonePeData.data?.instrumentResponse?.qrData,
      sessionId: session.id,
    };
  }

  return { ok: false, status: 400, error: "Invalid payment configuration" };
}

export async function verifyCheckoutRazorpayPayment(
  params: {
    hotelId: string;
    sessionId: string;
    expectedTableNumber?: number;
    razorpay_order_id?: string;
    razorpay_payment_id?: string;
    razorpay_signature?: string;
  },
  deps?: PaymentGatewayDeps
): Promise<VerifyPaymentResult> {
  const d = defaultDeps(deps);
  const { sb } = d;
  const nowIso = d.now().toISOString();

  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = params;
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return { ok: false, status: 400, error: "Missing Razorpay payment fields" };
  }

  const { data: hotel } = await sb
    .from("hotels")
    .select("payment_settings")
    .eq("id", params.hotelId)
    .maybeSingle();

  const razorpay = hotel?.payment_settings?.razorpay;
  if (!hotel?.payment_settings || hotel.payment_settings.active_pg !== "razorpay" || !razorpay) {
    return { ok: false, status: 400, error: "Gateway not configured" };
  }

  const expectedSig = crypto
    .createHmac("sha256", razorpay.key_secret)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest("hex");

  if (!safeTimingEqual(expectedSig, razorpay_signature)) {
    return { ok: false, status: 400, error: "Invalid payment signature" };
  }

  const creds = { key_id: razorpay.key_id, key_secret: razorpay.key_secret };
  const [order, payment] = await Promise.all([
    d.fetchRazorpayOrder(creds, razorpay_order_id),
    d.fetchRazorpayPayment(creds, razorpay_payment_id),
  ]);

  if (!order || !payment || payment.order_id !== razorpay_order_id) {
    return { ok: false, status: 400, error: "Payment does not match Razorpay order" };
  }

  if (payment.currency && payment.currency !== "INR") {
    return { ok: false, status: 400, error: "Unsupported payment currency" };
  }

  // Mandatory order notes check (even on pre-deploy fallback!)
  if (order.notes?.hotelId !== params.hotelId || order.notes?.sessionId !== params.sessionId) {
    return { ok: false, status: 400, error: "Razorpay order does not belong to this session" };
  }

  if (payment.status === "authorized") {
    await recordPaymentAttemptWithPayment(sb, nowIso, {
      hotelId: params.hotelId,
      sessionId: params.sessionId,
      gateway: "razorpay",
      gatewayOrderId: razorpay_order_id,
      gatewayPaymentId: razorpay_payment_id,
      expectedAmountPaise: Number(order.amount),
      paidAmountPaise: Number(payment.amount),
      status: "authorized",
    });
    return {
      ok: false,
      status: 409,
      authorizedPending: true,
      error:
        "Payment was authorized by your bank but not yet captured. Please wait briefly — do not pay again.",
    };
  }

  if (payment.status !== "captured") {
    return { ok: false, status: 400, error: `Payment is not captured (status: ${payment.status})` };
  }

  return settleCapturedPayment(d, {
    hotelId: params.hotelId,
    sessionId: params.sessionId,
    expectedTableNumber: params.expectedTableNumber,
    gateway: "razorpay",
    gatewayOrderId: razorpay_order_id,
    gatewayPaymentId: razorpay_payment_id,
    paidAmountPaise: Number(payment.amount),
    orderAmountPaise: Number(order.amount),
    notesHotelId: order.notes?.hotelId ?? null,
    notesSessionId: order.notes?.sessionId ?? null,
    isWebhook: false,
  });
}

export async function processRazorpayWebhook(
  params: {
    rawBody: string;
    signatureHeader: string | null;
    webhookSecretEnv?: string;
  },
  deps?: PaymentGatewayDeps
): Promise<{ status: number; body: Record<string, any> }> {
  const d = defaultDeps(deps);
  const { sb } = d;

  if (!params.signatureHeader) {
    return { status: 400, body: { error: "Missing signature" } };
  }

  let body: any;
  try {
    body = JSON.parse(params.rawBody);
  } catch {
    return { status: 400, body: { error: "Invalid JSON body" } };
  }

  if (body.event !== "order.paid" && body.event !== "payment.captured") {
    return { status: 200, body: { status: "ignored" } };
  }

  const paymentEntity = body.payload?.payment?.entity;
  const orderEntity = body.payload?.order?.entity;
  const orderId: string | undefined = paymentEntity?.order_id || orderEntity?.id;
  if (!orderId) {
    return { status: 400, body: { error: "Missing order_id in payload" } };
  }

  const notesEntity = paymentEntity?.notes?.hotelId ? paymentEntity : orderEntity;
  const hotelId: string | undefined = notesEntity?.notes?.hotelId;
  const sessionId: string | undefined = notesEntity?.notes?.sessionId;
  if (!hotelId || !sessionId) {
    return { status: 400, body: { error: "Missing notes" } };
  }

  const { data: hotel } = await sb
    .from("hotels")
    .select("payment_settings")
    .eq("id", hotelId)
    .maybeSingle();

  const razorpay = hotel?.payment_settings?.razorpay;
  if (!hotel || !razorpay) {
    return { status: 404, body: { error: "Hotel not found or no razorpay config" } };
  }

  const webhookSecret = params.webhookSecretEnv || razorpay.key_secret;
  const expectedSig = crypto
    .createHmac("sha256", webhookSecret)
    .update(params.rawBody)
    .digest("hex");

  if (!safeTimingEqual(expectedSig, params.signatureHeader)) {
    return { status: 400, body: { error: "Invalid webhook signature" } };
  }

  const creds = { key_id: razorpay.key_id, key_secret: razorpay.key_secret };
  const order = await d.fetchRazorpayOrder(creds, orderId);
  if (!order) {
    return { status: 400, body: { error: "Order not found on Razorpay" } };
  }

  // Mandatory order notes check from Razorpay API
  if (order.notes?.hotelId !== hotelId || order.notes?.sessionId !== sessionId) {
    return { status: 400, body: { error: "Razorpay order notes mismatch" } };
  }

  let payment: RazorpayPaymentRecord | undefined;
  if (paymentEntity?.id) {
    payment = await d.fetchRazorpayPayment(creds, paymentEntity.id);
  } else {
    const payments = await d.fetchRazorpayOrderPayments(creds, orderId);
    payment = payments.find((p) => p.status === "captured");
  }

  if (!payment || payment.order_id !== orderId || payment.status !== "captured") {
    return { status: 200, body: { status: "ignored, payment not captured" } };
  }

  const result = await settleCapturedPayment(d, {
    hotelId,
    sessionId,
    gateway: "razorpay",
    gatewayOrderId: orderId,
    gatewayPaymentId: payment.id,
    paidAmountPaise: Number(payment.amount),
    orderAmountPaise: Number(order.amount),
    notesHotelId: order.notes?.hotelId ?? null,
    notesSessionId: order.notes?.sessionId ?? null,
    isWebhook: true,
  });

  if (!result.ok) {
    return { status: result.status, body: { error: result.error } };
  }

  return {
    status: 200,
    body: {
      success: true,
      ...(result.alreadyProcessed ? { message: "Already processed" } : {}),
    },
  };
}

export async function verifyPhonePeStatusForSession(
  params: {
    hotelId: string;
    sessionId: string;
    expectedTableNumber?: number;
  },
  deps?: PaymentGatewayDeps
): Promise<VerifyPaymentResult> {
  const d = defaultDeps(deps);
  const { sb } = d;

  const { data: hotel } = await sb
    .from("hotels")
    .select("payment_settings")
    .eq("id", params.hotelId)
    .maybeSingle();

  const phonepe = hotel?.payment_settings?.phonepe;
  if (!hotel?.payment_settings || hotel.payment_settings.active_pg !== "phonepe" || !phonepe) {
    return { ok: false, status: 400, error: "Gateway not configured" };
  }

  const { data: session } = await sb
    .from("table_sessions")
    .select("*")
    .eq("id", params.sessionId)
    .eq("hotel_id", params.hotelId)
    .maybeSingle();

  if (!session) {
    return { ok: false, status: 404, error: "Session not found" };
  }

  if (
    params.expectedTableNumber !== undefined &&
    session.table_number !== params.expectedTableNumber
  ) {
    return { ok: false, status: 404, error: "Session not found for this table" };
  }

  const transactionId = session.phonepe_transaction_id || session.payment_reference;
  if (!transactionId) {
    return { ok: false, status: 400, error: "Transaction not found" };
  }

  const { merchant_id, salt_key, salt_index, env } = phonepe;
  const sha256 = crypto
    .createHash("sha256")
    .update(`/pg/v1/status/${merchant_id}/${transactionId}${salt_key}`)
    .digest("hex");
  const xVerify = `${sha256}###${salt_index}`;
  const apiUrl =
    env === "PROD"
      ? `https://api.phonepe.com/apis/hermes/pg/v1/status/${merchant_id}/${transactionId}`
      : `https://api-preprod.phonepe.com/apis/pg-sandbox/pg/v1/status/${merchant_id}/${transactionId}`;

  const phonePeData = await d.fetchPhonePeStatus({ apiUrl, xVerify, merchantId: merchant_id });

  if (!phonePeData?.success || phonePeData.code !== "PAYMENT_SUCCESS") {
    return {
      ok: false,
      status: 400,
      error: phonePeData?.message || "Payment not successful",
    };
  }

  if (phonePeData.data?.merchantId && phonePeData.data.merchantId !== merchant_id) {
    return { ok: false, status: 400, error: "Merchant mismatch" };
  }
  if (
    phonePeData.data?.merchantTransactionId &&
    phonePeData.data.merchantTransactionId !== transactionId
  ) {
    return { ok: false, status: 400, error: "Transaction mismatch" };
  }

  const paidPaise = Number(phonePeData.data?.amount ?? Math.round(Number(session.total) * 100));
  const gatewayPaymentId = phonePeData.data?.transactionId || transactionId;

  return settleCapturedPayment(d, {
    hotelId: params.hotelId,
    sessionId: params.sessionId,
    expectedTableNumber: params.expectedTableNumber,
    gateway: "phonepe",
    gatewayOrderId: transactionId,
    gatewayPaymentId,
    paidAmountPaise: paidPaise,
    orderAmountPaise: session.expected_payment_amount_paise ?? paidPaise,
    isWebhook: false,
  });
}

export async function processPhonePeCallback(
  params: {
    hotelId: string;
    sessionId: string;
    encodedResponse?: string;
    xVerifyHeader: string | null;
  },
  deps?: PaymentGatewayDeps
): Promise<{ status: number; body: Record<string, any> }> {
  const d = defaultDeps(deps);
  const { sb } = d;

  if (!params.encodedResponse) {
    return { status: 400, body: { error: "Invalid payload" } };
  }

  const { data: hotel } = await sb
    .from("hotels")
    .select("payment_settings")
    .eq("id", params.hotelId)
    .maybeSingle();

  const phonepe = hotel?.payment_settings?.phonepe;
  if (!hotel || !phonepe) {
    return { status: 404, body: { error: "Hotel not found or no phonepe config" } };
  }

  const { merchant_id, salt_key, salt_index } = phonepe;
  const calculatedHash = crypto
    .createHash("sha256")
    .update(params.encodedResponse + salt_key)
    .digest("hex");
  const calculatedVerify = `${calculatedHash}###${salt_index}`;

  if (!safeTimingEqual(params.xVerifyHeader, calculatedVerify)) {
    return { status: 400, body: { error: "Invalid signature" } };
  }

  let responsePayload: any;
  try {
    responsePayload = JSON.parse(Buffer.from(params.encodedResponse, "base64").toString("utf-8"));
  } catch {
    return { status: 400, body: { error: "Invalid base64 payload" } };
  }

  if (!responsePayload?.success || responsePayload?.code !== "PAYMENT_SUCCESS") {
    return { status: 200, body: { status: "ignored, payment not successful" } };
  }

  if (responsePayload.data?.merchantId && responsePayload.data.merchantId !== merchant_id) {
    return { status: 400, body: { error: "Merchant mismatch" } };
  }

  const merchantTxnId: string | undefined = responsePayload.data?.merchantTransactionId;
  if (!merchantTxnId) {
    return { status: 400, body: { error: "Missing merchantTransactionId" } };
  }

  const paidPaise = Number(responsePayload.data?.amount);
  if (!Number.isFinite(paidPaise) || paidPaise <= 0) {
    return { status: 400, body: { error: "Missing valid payment amount" } };
  }

  const gatewayPaymentId: string = responsePayload.data?.transactionId || merchantTxnId;

  const result = await settleCapturedPayment(d, {
    hotelId: params.hotelId,
    sessionId: params.sessionId,
    gateway: "phonepe",
    gatewayOrderId: merchantTxnId,
    gatewayPaymentId,
    paidAmountPaise: paidPaise,
    isWebhook: true,
  });

  if (!result.ok) {
    return { status: result.status, body: { error: result.error } };
  }

  return {
    status: 200,
    body: {
      success: true,
      ...(result.alreadyProcessed ? { message: "Already processed" } : {}),
    },
  };
}
