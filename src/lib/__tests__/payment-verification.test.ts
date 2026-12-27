import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  initiateGatewayPayment,
  processPhonePeCallback,
  processRazorpayWebhook,
  verifyCheckoutRazorpayPayment,
  verifyPhonePeStatusForSession,
  type PaymentGatewayDeps,
  type RazorpayOrderRecord,
  type RazorpayPaymentRecord,
} from "@/lib/payment-verification";
import {
  mapPublicQuickServiceSession,
  mapTableSession,
  sanitizePublicTableSession,
} from "@/lib/types";

type Row = Record<string, any>;

function createInMemorySupabase(seed: {
  hotels?: Row[];
  table_sessions?: Row[];
  payment_attempts?: Row[];
  restaurant_tables?: Row[];
}) {
  const tables: Record<string, Row[]> = {
    hotels: (seed.hotels || []).map((r) => ({ ...r })),
    table_sessions: (seed.table_sessions || []).map((r) => ({ ...r })),
    payment_attempts: (seed.payment_attempts || []).map((r) => ({ ...r })),
    restaurant_tables: (seed.restaurant_tables || []).map((r) => ({ ...r })),
  };

  function evalCond(row: Row, expr: string): boolean {
    const trimmed = expr.trim();
    if (trimmed.startsWith("and(") && trimmed.endsWith(")")) {
      const inner = trimmed.slice(4, -1);
      return inner.split(",").every((part) => evalCond(row, part));
    }
    const parts = trimmed.split(".");
    const col = parts[0];
    const op = parts[1];
    const val = parts.slice(2).join(".");
    if (op === "eq") return String(row[col]) === val;
    if (op === "is") return val === "null" ? row[col] == null : row[col] === val;
    if (op === "lt") return String(row[col]) < val;
    return false;
  }

  function makeQuery(tableName: string) {
    const filters: ((r: Row) => boolean)[] = [];
    let action: "select" | "insert" | "update" | "delete" = "select";
    let payload: any = null;
    let maxRows: number | null = null;
    let orderCol: string | null = null;
    let orderAsc = true;

    const builder: any = {
      select() {
        return builder;
      },
      insert(rows: Row | Row[]) {
        action = "insert";
        payload = Array.isArray(rows) ? rows : [rows];
        return builder;
      },
      update(patch: Row) {
        action = "update";
        payload = patch;
        return builder;
      },
      delete() {
        action = "delete";
        return builder;
      },
      eq(col: string, val: any) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      neq(col: string, val: any) {
        filters.push((r) => r[col] !== val);
        return builder;
      },
      is(col: string, val: any) {
        filters.push((r) => (val === null ? r[col] == null : r[col] === val));
        return builder;
      },
      in(col: string, vals: any[]) {
        filters.push((r) => vals.includes(r[col]));
        return builder;
      },
      or(expr: string) {
        // Split top-level commas (outside parentheses)
        const branches: string[] = [];
        let depth = 0;
        let cur = "";
        for (const ch of expr) {
          if (ch === "(") depth++;
          if (ch === ")") depth--;
          if (ch === "," && depth === 0) {
            branches.push(cur);
            cur = "";
          } else {
            cur += ch;
          }
        }
        if (cur) branches.push(cur);
        filters.push((r) => branches.some((b) => evalCond(r, b)));
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderCol = col;
        orderAsc = opts?.ascending !== false;
        return builder;
      },
      limit(n: number) {
        maxRows = n;
        return builder;
      },
      async maybeSingle() {
        const res = await exec();
        if (res.error) return res;
        return { data: res.data?.[0] ?? null, error: null };
      },
      async single() {
        const res = await exec();
        if (res.error) return res;
        if (!res.data?.[0]) return { data: null, error: { message: "Not found" } };
        return { data: res.data[0], error: null };
      },
      then(resolve: (val: any) => void, reject?: (err: any) => void) {
        return exec().then(resolve, reject);
      },
    };

    function checkUniqueConstraints(rows: Row[]): { code: string; message: string } | null {
      // Simulate table_sessions verified_payment_id unique index
      const verifiedSeen = new Set<string>();
      for (const r of tables.table_sessions) {
        if (r.verified_payment_id != null) {
          if (verifiedSeen.has(r.verified_payment_id)) {
            return { code: "23505", message: "duplicate verified_payment_id" };
          }
          verifiedSeen.add(r.verified_payment_id);
        }
      }
      // Simulate payment_attempts partial unique indexes
      const openOrderSeen = new Set<string>();
      const paymentSeen = new Set<string>();
      for (const r of tables.payment_attempts) {
        if (r.gateway_payment_id == null) {
          const k = `${r.gateway}:${r.gateway_order_id}`;
          if (openOrderSeen.has(k)) {
            return { code: "23505", message: "duplicate open gateway_order_id" };
          }
          openOrderSeen.add(k);
        } else {
          const k = `${r.gateway}:${r.gateway_payment_id}`;
          if (paymentSeen.has(k)) {
            return { code: "23505", message: "duplicate gateway_payment_id" };
          }
          paymentSeen.add(k);
        }
      }
      void rows;
      return null;
    }

    async function exec(): Promise<{ data: any; error: any }> {
      const store = tables[tableName];
      if (!store) return { data: null, error: { message: `Unknown table ${tableName}` } };

      if (action === "insert") {
        const snapshot = store.map((r) => ({ ...r }));
        const inserted: Row[] = [];
        for (const item of payload as Row[]) {
          const row = {
            id: item.id || crypto.randomUUID(),
            ...item,
          };
          store.push(row);
          inserted.push(row);
        }
        const uniqueErr = checkUniqueConstraints(store);
        if (uniqueErr) {
          tables[tableName] = snapshot;
          return { data: null, error: uniqueErr };
        }
        return { data: inserted.map((r) => ({ ...r })), error: null };
      }

      const matched = store.filter((r) => filters.every((fn) => fn(r)));

      if (action === "update") {
        const snapshot = store.map((r) => ({ ...r }));
        for (const r of matched) {
          Object.assign(r, payload);
        }
        const uniqueErr = checkUniqueConstraints(store);
        if (uniqueErr) {
          tables[tableName] = snapshot;
          return { data: null, error: uniqueErr };
        }
        return { data: matched.map((r) => ({ ...r })), error: null };
      }

      if (action === "delete") {
        tables[tableName] = store.filter((r) => !matched.includes(r));
        return { data: matched, error: null };
      }

      let out = matched.map((r) => ({ ...r }));
      if (orderCol) {
        const c = orderCol;
        out.sort((a, b) => (orderAsc ? (a[c] > b[c] ? 1 : -1) : a[c] < b[c] ? 1 : -1));
      }
      if (maxRows !== null) {
        out = out.slice(0, maxRows);
      }
      return { data: out, error: null };
    }

    return builder;
  }

  return {
    tables,
    from(tableName: string) {
      return makeQuery(tableName);
    },
  };
}

function signRazorpayCheckout(orderId: string, paymentId: string, secret: string) {
  return crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
}

function signRazorpayWebhook(rawBody: string, secret: string) {
  return crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
}

function makeHotel(id: string, keySecret = "rzp_secret_1", activePg: "razorpay" | "phonepe" = "razorpay") {
  return {
    id,
    name: `Hotel ${id}`,
    payment_settings:
      activePg === "razorpay"
        ? {
            active_pg: "razorpay",
            razorpay: { key_id: `rzp_key_${id}`, key_secret: keySecret },
          }
        : {
            active_pg: "phonepe",
            phonepe: {
              merchant_id: `MERCH_${id}`,
              salt_key: "pp_salt_secret",
              salt_index: "1",
              env: "TEST",
            },
          },
  };
}

test("1. Replayed Razorpay payment ID cannot be used on another session (same hotel) and retries idempotently on original session", async () => {
  const sb = createInMemorySupabase({
    hotels: [makeHotel("h1", "sec1")],
    table_sessions: [
      {
        id: "s1",
        hotel_id: "h1",
        table_number: 1,
        status: "checkout_initiated",
        order_type: "dine_in",
        total: 500,
        razorpay_order_id: "order_1",
        expected_payment_amount_paise: 50000,
        verified_payment_id: null,
        payment_method: "UPI",
      },
      {
        id: "s2",
        hotel_id: "h1",
        table_number: 2,
        status: "checkout_initiated",
        order_type: "dine_in",
        total: 500,
        razorpay_order_id: "order_2",
        expected_payment_amount_paise: 50000,
        verified_payment_id: null,
        payment_method: "UPI",
      },
    ],
  });

  const orders: Record<string, RazorpayOrderRecord> = {
    order_1: { id: "order_1", amount: 50000, amount_paid: 50000, currency: "INR", status: "paid", notes: { hotelId: "h1", sessionId: "s1" } },
    order_2: { id: "order_2", amount: 50000, amount_paid: 0, currency: "INR", status: "created", notes: { hotelId: "h1", sessionId: "s2" } },
  };
  const payments: Record<string, RazorpayPaymentRecord> = {
    pay_valid_1: { id: "pay_valid_1", order_id: "order_1", amount: 50000, currency: "INR", status: "captured" },
  };

  let markPaidCalls = 0;
  const deps: PaymentGatewayDeps = {
    sb,
    fetchRazorpayOrder: async (_c, id) => orders[id],
    fetchRazorpayPayment: async (_c, id) => payments[id],
    markAsPaidFn: async (sessionId, method, _s, _p, online) => {
      markPaidCalls++;
      const row = sb.tables.table_sessions.find((s) => s.id === sessionId)!;
      if (row.status === "closed") throw new Error("ALREADY_CLOSED");
      row.status = "closed";
      row.payment_method = method;
      row.verified_payment_id = online?.verifiedPaymentId;
      row.payment_reference = online?.paymentReference;
      row.paid_amount_paise = online?.paidAmountPaise;
      return row as any;
    },
  };

  const sig1 = signRazorpayCheckout("order_1", "pay_valid_1", "sec1");
  const okRes = await verifyCheckoutRazorpayPayment(
    { hotelId: "h1", sessionId: "s1", razorpay_order_id: "order_1", razorpay_payment_id: "pay_valid_1", razorpay_signature: sig1 },
    deps
  );
  assert.equal(okRes.ok, true);
  assert.equal(markPaidCalls, 1);

  // Retry on original session is harmless and does not re-run markAsPaid
  const retryRes = await verifyCheckoutRazorpayPayment(
    { hotelId: "h1", sessionId: "s1", razorpay_order_id: "order_1", razorpay_payment_id: "pay_valid_1", razorpay_signature: sig1 },
    deps
  );
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.alreadyProcessed, true);
  assert.equal(markPaidCalls, 1);

  // Replay pay_valid_1 on s2 (even with order_2 forged signature for s2's order? Order_1 != order_2 AND payment_id already used!)
  const replaySig = signRazorpayCheckout("order_1", "pay_valid_1", "sec1");
  const replayRes = await verifyCheckoutRazorpayPayment(
    { hotelId: "h1", sessionId: "s2", razorpay_order_id: "order_1", razorpay_payment_id: "pay_valid_1", razorpay_signature: replaySig },
    deps
  );
  assert.equal(replayRes.ok, false);
  assert.equal(sb.tables.table_sessions.find((s) => s.id === "s2")!.status, "checkout_initiated");
});

test("2. Wrong amount is rejected without settling and recorded as mismatch_pending / refund_required", async () => {
  const sb = createInMemorySupabase({
    hotels: [makeHotel("h1", "sec1")],
    table_sessions: [
      {
        id: "s1",
        hotel_id: "h1",
        table_number: null,
        status: "payment_pending",
        order_type: "direct",
        total: 500,
        razorpay_order_id: "order_low",
        expected_payment_amount_paise: 50000,
        verified_payment_id: null,
        payment_method: "UPI",
      },
    ],
  });

  const deps: PaymentGatewayDeps = {
    sb,
    fetchRazorpayOrder: async () => ({
      id: "order_low",
      amount: 10000,
      amount_paid: 10000,
      currency: "INR",
      status: "paid",
      notes: { hotelId: "h1", sessionId: "s1" },
    }),
    fetchRazorpayPayment: async () => ({
      id: "pay_low",
      order_id: "order_low",
      amount: 10000,
      currency: "INR",
      status: "captured",
    }),
  };

  const sig = signRazorpayCheckout("order_low", "pay_low", "sec1");
  const res = await verifyCheckoutRazorpayPayment(
    { hotelId: "h1", sessionId: "s1", razorpay_order_id: "order_low", razorpay_payment_id: "pay_low", razorpay_signature: sig },
    deps
  );

  assert.equal(res.ok, false);
  assert.equal(res.status, 409);
  const sess = sb.tables.table_sessions[0];
  assert.equal(sess.status, "payment_pending");
  assert.equal(sess.paid_amount_paise, 10000);
  const attempt = sb.tables.payment_attempts[0];
  assert.equal(attempt.status, "mismatch_pending");
  assert.equal(attempt.issue_type, "underpayment");
  assert.equal(attempt.gateway_payment_id, "pay_low");
});

test("3. Another hotel's session cannot be verified using attacker's hotel credentials", async () => {
  const sb = createInMemorySupabase({
    hotels: [makeHotel("h_attacker", "sec_attacker"), makeHotel("h_victim", "sec_victim")],
    table_sessions: [
      {
        id: "s_victim",
        hotel_id: "h_victim",
        table_number: 4,
        status: "checkout_initiated",
        order_type: "dine_in",
        total: 1000,
        verified_payment_id: null,
      },
    ],
  });

  const deps: PaymentGatewayDeps = {
    sb,
    fetchRazorpayOrder: async () => ({
      id: "order_atk",
      amount: 100,
      amount_paid: 100,
      currency: "INR",
      status: "paid",
      notes: { hotelId: "h_attacker", sessionId: "s_victim" },
    }),
    fetchRazorpayPayment: async () => ({
      id: "pay_atk",
      order_id: "order_atk",
      amount: 100,
      currency: "INR",
      status: "captured",
    }),
  };

  const sig = signRazorpayCheckout("order_atk", "pay_atk", "sec_attacker");
  const res = await verifyCheckoutRazorpayPayment(
    { hotelId: "h_attacker", sessionId: "s_victim", razorpay_order_id: "order_atk", razorpay_payment_id: "pay_atk", razorpay_signature: sig },
    deps
  );

  assert.equal(res.ok, false);
  assert.equal(res.status, 404);
  assert.equal(sb.tables.table_sessions[0].status, "checkout_initiated");
});

test("4. Double webhook (payment.captured + order.paid, and double PhonePe callback) is harmless and never re-opens a closed dine-in table", async () => {
  const sb = createInMemorySupabase({
    hotels: [makeHotel("h_rzp", "sec_rzp", "razorpay"), makeHotel("h_pp", "unused", "phonepe")],
    table_sessions: [
      {
        id: "s_dine_rzp",
        hotel_id: "h_rzp",
        table_number: 3,
        status: "checkout_initiated",
        order_type: "dine_in",
        total: 250,
        razorpay_order_id: "ord_dine_1",
        expected_payment_amount_paise: 25000,
        verified_payment_id: null,
        payment_method: "UPI",
      },
      {
        id: "s_dine_pp",
        hotel_id: "h_pp",
        table_number: 5,
        status: "checkout_initiated",
        order_type: "dine_in",
        total: 300,
        phonepe_transaction_id: "T_PP_1",
        expected_payment_amount_paise: 30000,
        verified_payment_id: null,
        payment_method: "UPI",
      },
    ],
  });

  let markPaidCount = 0;
  const deps: PaymentGatewayDeps = {
    sb,
    fetchRazorpayOrder: async () => ({
      id: "ord_dine_1",
      amount: 25000,
      amount_paid: 25000,
      currency: "INR",
      status: "paid",
      notes: { hotelId: "h_rzp", sessionId: "s_dine_rzp" },
    }),
    fetchRazorpayPayment: async () => ({
      id: "pay_dine_1",
      order_id: "ord_dine_1",
      amount: 25000,
      currency: "INR",
      status: "captured",
    }),
    markAsPaidFn: async (sessionId, method, _s, _p, online) => {
      markPaidCount++;
      const row = sb.tables.table_sessions.find((s) => s.id === sessionId)!;
      if (row.status === "closed") throw new Error("ALREADY_CLOSED");
      row.status = "closed";
      row.payment_method = method;
      row.verified_payment_id = online?.verifiedPaymentId;
      row.payment_reference = online?.paymentReference;
      row.paid_amount_paise = online?.paidAmountPaise;
      return row as any;
    },
  };

  // Razorpay payment.captured webhook followed by order.paid webhook
  const body1 = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: { id: "pay_dine_1", order_id: "ord_dine_1", notes: { hotelId: "h_rzp", sessionId: "s_dine_rzp" } } } },
  });
  const body2 = JSON.stringify({
    event: "order.paid",
    payload: {
      payment: { entity: { id: "pay_dine_1", order_id: "ord_dine_1", notes: { hotelId: "h_rzp", sessionId: "s_dine_rzp" } } },
      order: { entity: { id: "ord_dine_1", notes: { hotelId: "h_rzp", sessionId: "s_dine_rzp" } } },
    },
  });

  const wh1 = await processRazorpayWebhook({ rawBody: body1, signatureHeader: signRazorpayWebhook(body1, "sec_rzp") }, deps);
  const wh2 = await processRazorpayWebhook({ rawBody: body2, signatureHeader: signRazorpayWebhook(body2, "sec_rzp") }, deps);

  assert.equal(wh1.status, 200);
  assert.equal(wh2.status, 200);
  assert.equal(wh2.body.message, "Already processed");
  assert.equal(sb.tables.table_sessions.find((s) => s.id === "s_dine_rzp")!.status, "closed");
  assert.equal(markPaidCount, 1);

  // Double PhonePe S2S callback on dine-in session
  const encoded = Buffer.from(
    JSON.stringify({
      success: true,
      code: "PAYMENT_SUCCESS",
      data: {
        merchantId: "MERCH_h_pp",
        merchantTransactionId: "T_PP_1",
        transactionId: "PP_PROVIDER_1",
        amount: 30000,
      },
    })
  ).toString("base64");
  const xVerify =
    crypto.createHash("sha256").update(encoded + "pp_salt_secret").digest("hex") + "###1";

  const pp1 = await processPhonePeCallback({ hotelId: "h_pp", sessionId: "s_dine_pp", encodedResponse: encoded, xVerifyHeader: xVerify }, deps);
  const pp2 = await processPhonePeCallback({ hotelId: "h_pp", sessionId: "s_dine_pp", encodedResponse: encoded, xVerifyHeader: xVerify }, deps);

  assert.equal(pp1.status, 200);
  assert.equal(pp2.status, 200);
  assert.equal(pp2.body.message, "Already processed");
  assert.equal(sb.tables.table_sessions.find((s) => s.id === "s_dine_pp")!.status, "closed");
  assert.equal(markPaidCount, 2);
});

test("5. Concurrent verify-payment and webhook run order_number assignment and side effects only once for the winner", async () => {
  const sb = createInMemorySupabase({
    hotels: [makeHotel("h1", "sec1")],
    table_sessions: [
      {
        id: "s_qs",
        hotel_id: "h1",
        table_number: null,
        status: "payment_pending",
        order_type: "direct",
        order_number: null,
        total: 400,
        razorpay_order_id: "ord_qs_1",
        expected_payment_amount_paise: 40000,
        verified_payment_id: null,
        payment_method: "UPI",
      },
    ],
  });

  let orderNumCalls = 0;
  const deps: PaymentGatewayDeps = {
    sb,
    fetchRazorpayOrder: async () => ({
      id: "ord_qs_1",
      amount: 40000,
      amount_paid: 40000,
      currency: "INR",
      status: "paid",
      notes: { hotelId: "h1", sessionId: "s_qs" },
    }),
    fetchRazorpayPayment: async () => ({
      id: "pay_qs_1",
      order_id: "ord_qs_1",
      amount: 40000,
      currency: "INR",
      status: "captured",
    }),
    assignOrderNumberFn: async (sessionId) => {
      orderNumCalls++;
      const row = sb.tables.table_sessions.find((s) => s.id === sessionId)!;
      row.order_number = 42;
      return 42;
    },
  };

  const sig = signRazorpayCheckout("ord_qs_1", "pay_qs_1", "sec1");
  const whBody = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: { id: "pay_qs_1", order_id: "ord_qs_1", notes: { hotelId: "h1", sessionId: "s_qs" } } } },
  });

  const [verifyRes, whRes] = await Promise.all([
    verifyCheckoutRazorpayPayment(
      { hotelId: "h1", sessionId: "s_qs", razorpay_order_id: "ord_qs_1", razorpay_payment_id: "pay_qs_1", razorpay_signature: sig },
      deps
    ),
    processRazorpayWebhook({ rawBody: whBody, signatureHeader: signRazorpayWebhook(whBody, "sec1") }, deps),
  ]);

  assert.equal(verifyRes.ok, true);
  assert.equal(whRes.status, 200);
  assert.equal(orderNumCalls, 1);
  assert.equal(sb.tables.table_sessions[0].status, "open");
  assert.equal(sb.tables.table_sessions[0].order_number, 42);
});

test("6. Bill changed during payment: unpaid retry creates new order keeping old attempt; already-paid old order prevents double-charge and preserves refund/mismatch", async () => {
  const sb = createInMemorySupabase({
    hotels: [makeHotel("h1", "sec1")],
    table_sessions: [
      {
        id: "s1",
        hotel_id: "h1",
        table_number: 2,
        status: "checkout_initiated",
        order_type: "dine_in",
        total: 500,
        verified_payment_id: null,
        payment_method: "UPI",
      },
    ],
  });

  let createdCounter = 0;
  let order1Paid = false;
  const deps: PaymentGatewayDeps = {
    sb,
    createRazorpayOrder: async (_c, opts) => {
      createdCounter++;
      return {
        id: `ord_new_${createdCounter}`,
        amount: opts.amount,
        currency: opts.currency,
        status: "created",
        notes: opts.notes,
      };
    },
    fetchRazorpayOrder: async (_c, orderId) => ({
      id: orderId,
      amount: 50000,
      amount_paid: order1Paid ? 50000 : 0,
      currency: "INR",
      status: order1Paid ? "paid" : "created",
      notes: { hotelId: "h1", sessionId: "s1" },
    }),
    fetchRazorpayOrderPayments: async () =>
      order1Paid
        ? [{ id: "pay_old_500", order_id: "ord_new_1", amount: 50000, currency: "INR", status: "captured" }]
        : [],
    fetchRazorpayPayment: async (_c, id) => ({
      id,
      order_id: "ord_new_1",
      amount: 50000,
      currency: "INR",
      status: "captured",
    }),
  };

  // Initiate #1 at ₹500
  const init1 = await initiateGatewayPayment({ hotelId: "h1", sessionId: "s1", expectedTableNumber: 2, originUrl: "https://example.com" }, deps);
  assert.equal(init1.ok, true);
  if (init1.ok && init1.gateway === "razorpay") assert.equal(init1.order_id, "ord_new_1");

  // Retry while bill unchanged -> reuses ord_new_1
  const initRetry = await initiateGatewayPayment({ hotelId: "h1", sessionId: "s1", expectedTableNumber: 2, originUrl: "https://example.com" }, deps);
  assert.equal(initRetry.ok, true);
  assert.equal(createdCounter, 1);

  // Coupon lowers bill to ₹400 while ord_new_1 was ALREADY paid by customer!
  sb.tables.table_sessions[0].total = 400;
  order1Paid = true;

  const init2 = await initiateGatewayPayment({ hotelId: "h1", sessionId: "s1", expectedTableNumber: 2, originUrl: "https://example.com" }, deps);
  assert.equal(init2.ok, false);
  assert.equal(init2.status, 409);
  assert.equal(createdCounter, 1); // Did NOT create a second order to double-charge!
  const attempt = sb.tables.payment_attempts.find((a) => a.gateway_payment_id === "pay_old_500")!;
  assert.equal(attempt.status, "refund_required");
  assert.equal(attempt.issue_type, "overpayment");
});

test("7. Two captured payments on the same bill (same or different gateway order) never ignore the second payment — recorded as refund_required", async () => {
  const sb = createInMemorySupabase({
    hotels: [makeHotel("h1", "sec1")],
    table_sessions: [
      {
        id: "s1",
        hotel_id: "h1",
        table_number: 6,
        status: "checkout_initiated",
        order_type: "dine_in",
        total: 600,
        razorpay_order_id: "ord_shared",
        expected_payment_amount_paise: 60000,
        verified_payment_id: null,
        payment_method: "UPI",
      },
    ],
    payment_attempts: [
      {
        id: "att_init",
        hotel_id: "h1",
        session_id: "s1",
        gateway: "razorpay",
        gateway_order_id: "ord_shared",
        gateway_payment_id: null,
        expected_amount_paise: 60000,
        paid_amount_paise: null,
        status: "initiated",
      },
    ],
  });

  const deps: PaymentGatewayDeps = {
    sb,
    fetchRazorpayOrder: async () => ({
      id: "ord_shared",
      amount: 60000,
      amount_paid: 120000,
      currency: "INR",
      status: "paid",
      notes: { hotelId: "h1", sessionId: "s1" },
    }),
    fetchRazorpayPayment: async (_c, pid) => ({
      id: pid,
      order_id: "ord_shared",
      amount: 60000,
      currency: "INR",
      status: "captured",
    }),
    markAsPaidFn: async (sessionId, method, _s, _p, online) => {
      const row = sb.tables.table_sessions.find((s) => s.id === sessionId)!;
      row.status = "closed";
      row.payment_method = method;
      row.verified_payment_id = online?.verifiedPaymentId;
      row.paid_amount_paise = online?.paidAmountPaise;
      return row as any;
    },
  };

  const p1 = await verifyCheckoutRazorpayPayment(
    { hotelId: "h1", sessionId: "s1", razorpay_order_id: "ord_shared", razorpay_payment_id: "pay_first", razorpay_signature: signRazorpayCheckout("ord_shared", "pay_first", "sec1") },
    deps
  );
  assert.equal(p1.ok, true);

  // Second DIFFERENT payment ID on the SAME gateway order!
  const p2 = await verifyCheckoutRazorpayPayment(
    { hotelId: "h1", sessionId: "s1", razorpay_order_id: "ord_shared", razorpay_payment_id: "pay_second", razorpay_signature: signRazorpayCheckout("ord_shared", "pay_second", "sec1") },
    deps
  );
  assert.equal(p2.ok, false);
  assert.equal(p2.status, 409);
  assert.equal(p2.issueRecorded, true);

  assert.equal(sb.tables.payment_attempts.length, 2);
  const firstRow = sb.tables.payment_attempts.find((a) => a.gateway_payment_id === "pay_first")!;
  const secondRow = sb.tables.payment_attempts.find((a) => a.gateway_payment_id === "pay_second")!;
  assert.equal(firstRow.status, "settled");
  assert.equal(secondRow.status, "refund_required");
  assert.equal(secondRow.issue_type, "duplicate_payment");
});

test("8. Authorized-but-uncaptured payment does not settle; later capture webhook promotes same attempt to settled", async () => {
  const sb = createInMemorySupabase({
    hotels: [makeHotel("h1", "sec1")],
    table_sessions: [
      {
        id: "s1",
        hotel_id: "h1",
        table_number: null,
        status: "payment_pending",
        order_type: "direct",
        total: 200,
        razorpay_order_id: "ord_auth",
        expected_payment_amount_paise: 20000,
        verified_payment_id: null,
        payment_method: "UPI",
      },
    ],
  });

  let captured = false;
  const deps: PaymentGatewayDeps = {
    sb,
    fetchRazorpayOrder: async () => ({
      id: "ord_auth",
      amount: 20000,
      amount_paid: captured ? 20000 : 0,
      currency: "INR",
      status: captured ? "paid" : "attempted",
      notes: { hotelId: "h1", sessionId: "s1" },
    }),
    fetchRazorpayPayment: async () => ({
      id: "pay_auth_1",
      order_id: "ord_auth",
      amount: 20000,
      currency: "INR",
      status: captured ? "captured" : "authorized",
    }),
    assignOrderNumberFn: async (sessionId) => {
      const row = sb.tables.table_sessions.find((s) => s.id === sessionId)!;
      row.order_number = 7;
      return 7;
    },
  };

  const authRes = await verifyCheckoutRazorpayPayment(
    { hotelId: "h1", sessionId: "s1", razorpay_order_id: "ord_auth", razorpay_payment_id: "pay_auth_1", razorpay_signature: signRazorpayCheckout("ord_auth", "pay_auth_1", "sec1") },
    deps
  );
  assert.equal(authRes.ok, false);
  assert.equal(authRes.status, 409);
  assert.equal(authRes.authorizedPending, true);
  assert.equal(sb.tables.table_sessions[0].status, "payment_pending");
  assert.equal(sb.tables.payment_attempts[0].status, "authorized");

  // Bank later captures and sends webhook
  captured = true;
  const whBody = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: { id: "pay_auth_1", order_id: "ord_auth", notes: { hotelId: "h1", sessionId: "s1" } } } },
  });
  const whRes = await processRazorpayWebhook({ rawBody: whBody, signatureHeader: signRazorpayWebhook(whBody, "sec1") }, deps);
  assert.equal(whRes.status, 200);
  assert.equal(sb.tables.table_sessions[0].status, "open");
  assert.equal(sb.tables.payment_attempts.length, 1);
  assert.equal(sb.tables.payment_attempts[0].status, "settled");
});

test("9. Cancelled order: auto_cleanup reopens to kitchen; staff-cancelled records refund_required and does not reopen", async () => {
  const sb = createInMemorySupabase({
    hotels: [makeHotel("h1", "sec1")],
    table_sessions: [
      {
        id: "s_auto",
        hotel_id: "h1",
        table_number: null,
        status: "cancelled",
        cancelled_by: "auto_cleanup",
        order_type: "direct",
        total: 150,
        razorpay_order_id: "ord_auto",
        expected_payment_amount_paise: 15000,
        verified_payment_id: null,
        payment_method: "UPI",
      },
      {
        id: "s_staff",
        hotel_id: "h1",
        table_number: null,
        status: "cancelled",
        cancelled_by: "staff",
        order_type: "direct",
        total: 150,
        razorpay_order_id: "ord_staff",
        expected_payment_amount_paise: 15000,
        verified_payment_id: null,
        payment_method: "UPI",
      },
    ],
  });

  let assignedCount = 0;
  const deps: PaymentGatewayDeps = {
    sb,
    fetchRazorpayOrder: async (_c, oid) => ({
      id: oid,
      amount: 15000,
      amount_paid: 15000,
      currency: "INR",
      status: "paid",
      notes: { hotelId: "h1", sessionId: oid === "ord_auto" ? "s_auto" : "s_staff" },
    }),
    fetchRazorpayPayment: async (_c, pid) => ({
      id: pid,
      order_id: pid === "pay_auto" ? "ord_auto" : "ord_staff",
      amount: 15000,
      currency: "INR",
      status: "captured",
    }),
    assignOrderNumberFn: async () => {
      assignedCount++;
      return 11;
    },
  };

  const autoRes = await verifyCheckoutRazorpayPayment(
    { hotelId: "h1", sessionId: "s_auto", razorpay_order_id: "ord_auto", razorpay_payment_id: "pay_auto", razorpay_signature: signRazorpayCheckout("ord_auto", "pay_auto", "sec1") },
    deps
  );
  assert.equal(autoRes.ok, true);
  assert.equal(sb.tables.table_sessions.find((s) => s.id === "s_auto")!.status, "open");
  assert.equal(assignedCount, 1);

  const staffRes = await verifyCheckoutRazorpayPayment(
    { hotelId: "h1", sessionId: "s_staff", razorpay_order_id: "ord_staff", razorpay_payment_id: "pay_staff", razorpay_signature: signRazorpayCheckout("ord_staff", "pay_staff", "sec1") },
    deps
  );
  assert.equal(staffRes.ok, false);
  assert.equal(staffRes.status, 409);
  assert.equal(sb.tables.table_sessions.find((s) => s.id === "s_staff")!.status, "cancelled");
  assert.equal(assignedCount, 1); // Did NOT send staff-cancelled order to kitchen
  const refundRow = sb.tables.payment_attempts.find((a) => a.gateway_payment_id === "pay_staff")!;
  assert.equal(refundRow.status, "refund_required");
  assert.equal(refundRow.issue_type, "cancelled_order");
});

test("10. Late payment for deleted session (session_id IS NULL) still matches by gateway_order_id and appears for refund", async () => {
  const sb = createInMemorySupabase({
    hotels: [makeHotel("h1", "sec1")],
    table_sessions: [], // Session was deleted when table was deleted
    payment_attempts: [
      {
        id: "att_deleted_sess",
        hotel_id: "h1",
        session_id: null,
        gateway: "razorpay",
        gateway_order_id: "ord_orphaned",
        gateway_payment_id: null,
        expected_amount_paise: 35000,
        paid_amount_paise: null,
        status: "initiated",
      },
    ],
  });

  const deps: PaymentGatewayDeps = {
    sb,
    fetchRazorpayOrder: async () => ({
      id: "ord_orphaned",
      amount: 35000,
      amount_paid: 35000,
      currency: "INR",
      status: "paid",
      notes: { hotelId: "h1", sessionId: "deleted_session_uuid" },
    }),
    fetchRazorpayPayment: async () => ({
      id: "pay_orphaned_1",
      order_id: "ord_orphaned",
      amount: 35000,
      currency: "INR",
      status: "captured",
    }),
  };

  const whBody = JSON.stringify({
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: "pay_orphaned_1",
          order_id: "ord_orphaned",
          notes: { hotelId: "h1", sessionId: "deleted_session_uuid" },
        },
      },
    },
  });

  const res = await processRazorpayWebhook(
    { rawBody: whBody, signatureHeader: signRazorpayWebhook(whBody, "sec1") },
    deps
  );

  assert.equal(res.status, 200);
  const row = sb.tables.payment_attempts[0];
  assert.equal(row.session_id, null);
  assert.equal(row.gateway_payment_id, "pay_orphaned_1");
  assert.equal(row.paid_amount_paise, 35000);
  assert.equal(row.status, "refund_required");
  assert.equal(row.issue_type, "cancelled_order");
});

test("11. Public mappers never expose new payment/cancellation metadata columns", () => {
  const session: any = {
    id: "s1",
    hotel_id: "h1",
    table_id: "t1",
    table_number: 1,
    order_number: 5,
    start_time: "2026-12-27T10:00:00Z",
    end_time: null,
    status: "open",
    subtotal: 100,
    discount_amount: 0,
    tax_amount: 5,
    total: 105,
    payment_method: "UPI",
    payment_reference: "pay_secret",
    closed_at: null,
    customer_count: 1,
    coupon_code: null,
    discount_percent: 0,
    razorpay_order_id: "ord_secret",
    phonepe_transaction_id: "T_secret",
    expected_payment_amount_paise: 10500,
    paid_amount_paise: 10500,
    verified_payment_id: "pay_secret",
    payment_started_at: "2026-12-27T10:05:00Z",
    cancelled_by: "staff",
  };

  const mapped = mapTableSession(session, []);
  const sanitized = sanitizePublicTableSession({
    ...mapped,
    razorpay_order_id: session.razorpay_order_id,
    phonepe_transaction_id: session.phonepe_transaction_id,
    expected_payment_amount_paise: session.expected_payment_amount_paise,
    paid_amount_paise: session.paid_amount_paise,
    verified_payment_id: session.verified_payment_id,
    payment_started_at: session.payment_started_at,
    cancelled_by: session.cancelled_by,
  });
  const qsMapped = mapPublicQuickServiceSession(session);

  const newInternalCols = [
    "razorpay_order_id",
    "phonepe_transaction_id",
    "expected_payment_amount_paise",
    "paid_amount_paise",
    "verified_payment_id",
    "payment_started_at",
    "cancelled_by",
  ];

  for (const k of newInternalCols) {
    assert.equal(k in mapped, false, `mapTableSession leaked ${k}`);
    assert.equal(k in sanitized, false, `sanitizePublicTableSession leaked ${k}`);
    assert.equal(k in qsMapped, false, `mapPublicQuickServiceSession leaked ${k}`);
  }
  for (const k of ["payment_reference", "paymentReference"]) {
    assert.equal(k in sanitized, false, `sanitizePublicTableSession leaked ${k}`);
    assert.equal(k in qsMapped, false, `mapPublicQuickServiceSession leaked ${k}`);
  }
});

test("12. Webhook retry heals interrupted post-update writes (missing QS order_number, unreleased dine-in table, and unsettled attempt row) without double side effects", async () => {
  const sb = createInMemorySupabase({
    hotels: [makeHotel("h1", "sec1")],
    restaurant_tables: [
      { id: "tbl_9", hotel_id: "h1", table_number: 9, current_session_id: "s_dine_fail" },
    ],
    table_sessions: [
      {
        id: "s_qs_fail",
        hotel_id: "h1",
        table_number: null,
        status: "payment_pending",
        order_type: "direct",
        order_number: null,
        total: 220,
        razorpay_order_id: "ord_qs_fail",
        expected_payment_amount_paise: 22000,
        verified_payment_id: null,
        payment_method: "UPI",
      },
      {
        id: "s_dine_fail",
        hotel_id: "h1",
        table_id: "tbl_9",
        table_number: 9,
        status: "checkout_initiated",
        order_type: "dine_in",
        total: 330,
        razorpay_order_id: "ord_dine_fail",
        expected_payment_amount_paise: 33000,
        verified_payment_id: null,
        payment_method: "UPI",
      },
    ],
  });

  // Case A: Quick Service assignOrderNumber fails transiently on first webhook, succeeds on retry
  let qsOrderNumAttempts = 0;
  const qsDeps: PaymentGatewayDeps = {
    sb,
    fetchRazorpayOrder: async () => ({
      id: "ord_qs_fail",
      amount: 22000,
      amount_paid: 22000,
      currency: "INR",
      status: "paid",
      notes: { hotelId: "h1", sessionId: "s_qs_fail" },
    }),
    fetchRazorpayPayment: async () => ({
      id: "pay_qs_fail",
      order_id: "ord_qs_fail",
      amount: 22000,
      currency: "INR",
      status: "captured",
    }),
    assignOrderNumberFn: async (sessionId) => {
      qsOrderNumAttempts++;
      if (qsOrderNumAttempts === 1) {
        throw new Error("Transient RPC failure");
      }
      const row = sb.tables.table_sessions.find((s) => s.id === sessionId)!;
      row.order_number = 88;
      return 88;
    },
  };

  const qsBody = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: { id: "pay_qs_fail", order_id: "ord_qs_fail", notes: { hotelId: "h1", sessionId: "s_qs_fail" } } } },
  });
  const qsSig = signRazorpayWebhook(qsBody, "sec1");

  await assert.rejects(() =>
    processRazorpayWebhook({ rawBody: qsBody, signatureHeader: qsSig }, qsDeps)
  );
  assert.equal(sb.tables.table_sessions.find((s) => s.id === "s_qs_fail")!.status, "open");
  assert.equal(sb.tables.table_sessions.find((s) => s.id === "s_qs_fail")!.order_number, null);
  assert.equal(sb.tables.payment_attempts.find((a) => a.gateway_payment_id === "pay_qs_fail")!.status, "captured");

  const qsRetry = await processRazorpayWebhook({ rawBody: qsBody, signatureHeader: qsSig }, qsDeps);
  assert.equal(qsRetry.status, 200);
  assert.equal(sb.tables.table_sessions.find((s) => s.id === "s_qs_fail")!.order_number, 88);
  assert.equal(sb.tables.payment_attempts.find((a) => a.gateway_payment_id === "pay_qs_fail")!.status, "settled");
  assert.equal(qsOrderNumAttempts, 2);

  // Case B: Dine-in closes session + runs loyalty/inventory once, fails clearing table, retry releases table without re-running side effects
  let sideEffectsRuns = 0;
  const dineDeps: PaymentGatewayDeps = {
    sb,
    fetchRazorpayOrder: async () => ({
      id: "ord_dine_fail",
      amount: 33000,
      amount_paid: 33000,
      currency: "INR",
      status: "paid",
      notes: { hotelId: "h1", sessionId: "s_dine_fail" },
    }),
    fetchRazorpayPayment: async () => ({
      id: "pay_dine_fail",
      order_id: "ord_dine_fail",
      amount: 33000,
      currency: "INR",
      status: "captured",
    }),
    markAsPaidFn: async (sessionId, method, _s, _p, online) => {
      sideEffectsRuns++;
      const row = sb.tables.table_sessions.find((s) => s.id === sessionId)!;
      if (row.status === "closed") throw new Error("ALREADY_CLOSED");
      row.status = "closed";
      row.payment_method = method;
      row.verified_payment_id = online?.verifiedPaymentId;
      row.paid_amount_paise = online?.paidAmountPaise;
      // Simulate failure right after session closed, before table released
      throw new Error("Transient table release failure");
    },
  };

  const dineBody = JSON.stringify({
    event: "payment.captured",
    payload: { payment: { entity: { id: "pay_dine_fail", order_id: "ord_dine_fail", notes: { hotelId: "h1", sessionId: "s_dine_fail" } } } },
  });
  const dineSig = signRazorpayWebhook(dineBody, "sec1");

  await assert.rejects(() =>
    processRazorpayWebhook({ rawBody: dineBody, signatureHeader: dineSig }, dineDeps)
  );
  assert.equal(sb.tables.table_sessions.find((s) => s.id === "s_dine_fail")!.status, "closed");
  assert.equal(sb.tables.restaurant_tables[0].current_session_id, "s_dine_fail");
  assert.equal(sb.tables.payment_attempts.find((a) => a.gateway_payment_id === "pay_dine_fail")!.status, "captured");

  const dineRetry = await processRazorpayWebhook({ rawBody: dineBody, signatureHeader: dineSig }, dineDeps);
  assert.equal(dineRetry.status, 200);
  assert.equal(sb.tables.restaurant_tables[0].current_session_id, null);
  assert.equal(sb.tables.payment_attempts.find((a) => a.gateway_payment_id === "pay_dine_fail")!.status, "settled");
  assert.equal(sideEffectsRuns, 1);
});
