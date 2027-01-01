import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { Pool } from "pg";
import {
  consumeRateLimitFailOpen,
  enforceRateLimitsFailOpen,
} from "../rate-limit";
import {
  computeDineOrderRequestHash,
  computeQuickServiceOrderRequestHash,
  computeStaffOrderRequestHash,
  normalizeOrderIdempotencyKey,
} from "../order-idempotency";

const PHASE2A_SQL = fs.readFileSync(
  path.join(
    process.cwd(),
    "supabase/migrations/20270102_phase2a_idempotency_rate_limits.sql"
  ),
  "utf8"
);

const PHASE2A_ROLLBACK_SQL = fs.readFileSync(
  path.join(
    process.cwd(),
    "supabase/migrations/20270102_phase2a_idempotency_rate_limits_rollback.sql"
  ),
  "utf8"
);

const BASE_SCHEMA_SQL = `
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  END $$;

  CREATE TABLE IF NOT EXISTS public.hotels (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    tax_rate NUMERIC NOT NULL DEFAULT 5,
    daily_order_sequence INTEGER NOT NULL DEFAULT 0,
    last_sequence_reset DATE DEFAULT CURRENT_DATE
  );

  CREATE TABLE IF NOT EXISTS public.restaurant_tables (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
    table_number INTEGER NOT NULL,
    label TEXT NOT NULL,
    current_session_id UUID,
    UNIQUE (hotel_id, table_number)
  );

  CREATE TABLE IF NOT EXISTS public.coupons (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
    code TEXT NOT NULL,
    discount_percent NUMERIC NOT NULL,
    min_bill NUMERIC NOT NULL DEFAULT 0,
    is_active BOOLEAN NOT NULL DEFAULT true
  );

  CREATE TABLE IF NOT EXISTS public.table_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
    table_id UUID REFERENCES public.restaurant_tables(id) ON DELETE CASCADE,
    table_number INTEGER,
    start_time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    end_time TIMESTAMPTZ,
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('draft', 'payment_pending', 'open', 'checkout_initiated', 'bill_printed', 'closed', 'ready_for_pickup', 'cancelled')),
    order_type TEXT NOT NULL DEFAULT 'dine_in',
    order_number INTEGER,
    subtotal NUMERIC(12,2) NOT NULL DEFAULT 0,
    discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
    tax_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
    total NUMERIC(12,2) NOT NULL DEFAULT 0,
    payment_method TEXT,
    closed_at TIMESTAMPTZ,
    customer_count INTEGER NOT NULL DEFAULT 1,
    coupon_code TEXT,
    discount_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
    customer_name TEXT,
    customer_phone TEXT,
    customer_phone_hash TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_one_open_session
    ON public.table_sessions (hotel_id, table_number)
    WHERE status = 'open';

  CREATE TABLE IF NOT EXISTS public.session_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id UUID NOT NULL REFERENCES public.table_sessions(id) ON DELETE CASCADE,
    menu_item_id UUID,
    name TEXT NOT NULL,
    price NUMERIC(12,2) NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'pending',
    added_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS public.rate_limits (
    key TEXT PRIMARY KEY,
    attempts INT NOT NULL DEFAULT 0,
    lock_until TIMESTAMPTZ
  );

  CREATE OR REPLACE FUNCTION public.generate_daily_order_number(p_hotel_id UUID)
  RETURNS INTEGER AS $$
  DECLARE
    v_current_seq INTEGER;
    v_last_reset DATE;
  BEGIN
    SELECT daily_order_sequence, last_sequence_reset
    INTO v_current_seq, v_last_reset
    FROM public.hotels
    WHERE id = p_hotel_id
    FOR UPDATE;

    IF v_last_reset IS NULL OR v_last_reset < CURRENT_DATE THEN
      UPDATE public.hotels
      SET daily_order_sequence = 1, last_sequence_reset = CURRENT_DATE
      WHERE id = p_hotel_id;
      RETURN 1;
    ELSE
      UPDATE public.hotels
      SET daily_order_sequence = v_current_seq + 1
      WHERE id = p_hotel_id;
      RETURN v_current_seq + 1;
    END IF;
  END;
  $$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

  CREATE OR REPLACE FUNCTION public.consume_rate_limit(
    p_key TEXT,
    p_max_attempts INTEGER,
    p_window_ms INTEGER
  )
  RETURNS TABLE (allowed BOOLEAN, remaining INTEGER, retry_after_seconds INTEGER)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
  DECLARE
    v_now TIMESTAMPTZ := clock_timestamp();
    v_until TIMESTAMPTZ := v_now + (p_window_ms * INTERVAL '1 millisecond');
    v_row public.rate_limits%ROWTYPE;
  BEGIN
    INSERT INTO public.rate_limits (key, attempts, lock_until)
    VALUES (p_key, 1, v_until)
    ON CONFLICT (key) DO UPDATE
    SET
      attempts = CASE
        WHEN public.rate_limits.lock_until IS NULL OR public.rate_limits.lock_until <= v_now THEN 1
        WHEN public.rate_limits.attempts > p_max_attempts THEN public.rate_limits.attempts
        ELSE public.rate_limits.attempts + 1
      END,
      lock_until = CASE
        WHEN public.rate_limits.lock_until IS NULL OR public.rate_limits.lock_until <= v_now THEN v_until
        ELSE public.rate_limits.lock_until
      END
    RETURNING * INTO v_row;

    IF v_row.attempts > p_max_attempts THEN
      RETURN QUERY SELECT
        false,
        0,
        GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_row.lock_until - v_now)))::INTEGER);
    ELSE
      RETURN QUERY SELECT
        true,
        GREATEST(0, p_max_attempts - v_row.attempts),
        0;
    END IF;
  END;
  $$;
`;

async function createPgliteWith2A() {
  const db = new PGlite();
  await db.exec(BASE_SCHEMA_SQL);
  await db.exec(PHASE2A_SQL);
  return db;
}

/**
 * Legacy baseline implementation for exact pre-2A comparison on Postgres.
 */
async function runLegacyDineOrder(
  db: PGlite,
  params: {
    hotelId: string;
    tableNumber: number;
    expectedSessionId?: string | null;
    customerName?: string | null;
    customerPhone?: string | null;
    loyaltyDiscountPercent: number;
    items: Array<{ menu_item_id: string; name: string; price: number; quantity: number }>;
  }
) {
  const isVirtual = params.tableNumber >= 900000;
  let tableRow: any = null;
  if (!isVirtual) {
    const tRes = await db.query(
      `SELECT * FROM public.restaurant_tables WHERE hotel_id = $1 AND table_number = $2`,
      [params.hotelId, params.tableNumber]
    );
    tableRow = tRes.rows[0];
    if (!tableRow) {
      const ins = await db.query(
        `INSERT INTO public.restaurant_tables (hotel_id, table_number, label) VALUES ($1, $2, $3) RETURNING *`,
        [params.hotelId, params.tableNumber, `Table ${params.tableNumber}`]
      );
      tableRow = ins.rows[0];
    }
  }

  let currentSession: any = null;
  if (isVirtual) {
    const sRes = await db.query(
      `SELECT * FROM public.table_sessions WHERE hotel_id = $1 AND table_number = $2 AND status NOT IN ('closed', 'cancelled') ORDER BY start_time DESC LIMIT 1`,
      [params.hotelId, params.tableNumber]
    );
    currentSession = sRes.rows[0] || null;
  } else if (tableRow?.current_session_id) {
    const sRes = await db.query(
      `SELECT * FROM public.table_sessions WHERE id = $1`,
      [tableRow.current_session_id]
    );
    if (sRes.rows[0] && sRes.rows[0].status !== "closed" && sRes.rows[0].status !== "cancelled") {
      currentSession = sRes.rows[0];
    }
  }

  if (currentSession) {
    const discount =
      (!currentSession.discount_percent || Number(currentSession.discount_percent) === 0) &&
      params.loyaltyDiscountPercent > 0
        ? params.loyaltyDiscountPercent
        : Number(currentSession.discount_percent || 0);
    await db.query(
      `UPDATE public.table_sessions
       SET customer_count = customer_count + 1,
           customer_name = COALESCE(customer_name, $1),
           customer_phone = COALESCE(customer_phone, $2),
           discount_percent = $3
       WHERE id = $4`,
      [params.customerName || null, params.customerPhone || null, discount, currentSession.id]
    );
  } else {
    let assignedOrderNum: number | null = null;
    if (isVirtual) {
      const ordRes = await db.query(`SELECT public.generate_daily_order_number($1) AS n`, [
        params.hotelId,
      ]);
      assignedOrderNum = Number((ordRes.rows[0] as any).n);
    }
    const ins = await db.query(
      `INSERT INTO public.table_sessions
       (hotel_id, table_id, table_number, status, order_type, order_number, customer_count, subtotal, tax_amount, total, discount_amount, customer_name, customer_phone, discount_percent)
       VALUES ($1, $2, $3, 'open', $4, $5, 1, 0, 0, 0, 0, $6, $7, $8)
       RETURNING *`,
      [
        params.hotelId,
        isVirtual ? null : tableRow.id,
        params.tableNumber,
        isVirtual ? "takeaway" : "dine_in",
        assignedOrderNum,
        params.customerName || null,
        params.customerPhone || null,
        params.loyaltyDiscountPercent || 0,
      ]
    );
    currentSession = ins.rows[0];
    if (!isVirtual) {
      await db.query(`UPDATE public.restaurant_tables SET current_session_id = $1 WHERE id = $2`, [
        currentSession.id,
        tableRow.id,
      ]);
    }
  }

  for (const item of params.items) {
    const existRes = await db.query(
      `SELECT id, quantity, added_at FROM public.session_items
       WHERE session_id = $1 AND menu_item_id = $2 AND status IN ('pending', 'preparing')
       ORDER BY added_at DESC LIMIT 1`,
      [currentSession.id, item.menu_item_id]
    );
    const existing: any = existRes.rows[0];
    if (existing && Date.now() - new Date(existing.added_at).getTime() <= 60_000) {
      await db.query(
        `UPDATE public.session_items SET quantity = $1, added_at = NOW() WHERE id = $2`,
        [Math.min(999, existing.quantity + item.quantity), existing.id]
      );
    } else {
      await db.query(
        `INSERT INTO public.session_items (session_id, menu_item_id, name, price, quantity) VALUES ($1, $2, $3, $4, $5)`,
        [currentSession.id, item.menu_item_id, item.name, item.price, item.quantity]
      );
    }
  }

  // Legacy recalculateSessionTotals
  const sRowRes = await db.query(`SELECT * FROM public.table_sessions WHERE id = $1`, [
    currentSession.id,
  ]);
  const sRow: any = sRowRes.rows[0];
  const hRes = await db.query(`SELECT tax_rate FROM public.hotels WHERE id = $1`, [params.hotelId]);
  const taxRate = Number((hRes.rows[0] as any)?.tax_rate ?? 5);
  const itemsRes = await db.query(`SELECT * FROM public.session_items WHERE session_id = $1`, [
    currentSession.id,
  ]);
  const subtotal = itemsRes.rows.reduce(
    (sum: number, i: any) => sum + Number(i.price) * Number(i.quantity),
    0
  );
  let discountPercent = Number(sRow.discount_percent || 0);
  let couponCode = sRow.coupon_code;
  if (couponCode) {
    const cRes = await db.query(
      `SELECT min_bill, is_active FROM public.coupons WHERE hotel_id = $1 AND code = $2`,
      [params.hotelId, couponCode]
    );
    const c: any = cRes.rows[0];
    if (!c || !c.is_active || subtotal < Number(c.min_bill)) {
      discountPercent = 0;
      couponCode = null;
    }
  }
  const discountAmount = Math.round(subtotal * (discountPercent / 100) * 100) / 100;
  const taxableAmount = Math.max(0, subtotal - discountAmount);
  const taxAmount = Math.round(taxableAmount * (taxRate / 100) * 100) / 100;
  const total = Math.round((taxableAmount + taxAmount) * 100) / 100;

  const finalRes = await db.query(
    `UPDATE public.table_sessions
     SET subtotal = $1, discount_percent = $2, coupon_code = $3, discount_amount = $4, tax_amount = $5, total = $6
     WHERE id = $7
     RETURNING *`,
    [subtotal, discountPercent, couponCode, discountAmount, taxAmount, total, currentSession.id]
  );
  return finalRes.rows[0] as any;
}

async function runLegacyQuickServiceOrder(
  db: PGlite,
  params: {
    hotelId: string;
    orderType: "direct" | "takeaway";
    paymentMethod: "Cash" | "UPI" | "Card";
    customerName?: string | null;
    customerPhone?: string | null;
    items: Array<{ menu_item_id: string; name: string; price: number; quantity: number }>;
  }
) {
  const ins = await db.query(
    `INSERT INTO public.table_sessions
     (hotel_id, status, customer_count, subtotal, tax_amount, total, discount_amount, order_type, customer_name, customer_phone)
     VALUES ($1, 'draft', 1, 0, 0, 0, 0, $2, $3, $4)
     RETURNING *`,
    [params.hotelId, params.orderType, params.customerName || null, params.customerPhone || null]
  );
  const sess: any = ins.rows[0];
  for (const item of params.items) {
    await db.query(
      `INSERT INTO public.session_items (session_id, menu_item_id, name, price, quantity) VALUES ($1, $2, $3, $4, $5)`,
      [sess.id, item.menu_item_id, item.name, item.price, item.quantity]
    );
  }
  const hRes = await db.query(`SELECT tax_rate FROM public.hotels WHERE id = $1`, [params.hotelId]);
  const taxRate = Number((hRes.rows[0] as any)?.tax_rate ?? 5);
  const subtotal = params.items.reduce((sum, i) => sum + i.price * i.quantity, 0);
  const taxAmount = Math.round(subtotal * (taxRate / 100) * 100) / 100;
  const total = Math.round((subtotal + taxAmount) * 100) / 100;
  const upd = await db.query(
    `UPDATE public.table_sessions
     SET status = 'payment_pending', payment_method = $1, start_time = NOW(), subtotal = $2, tax_amount = $3, total = $4
     WHERE id = $5
     RETURNING *`,
    [params.paymentMethod, subtotal, taxAmount, total, sess.id]
  );
  return upd.rows[0] as any;
}

async function runLegacyStaffAddItems(
  db: PGlite,
  params: {
    hotelId: string;
    sessionId: string;
    items: Array<{ menu_item_id: string; name: string; price: number; quantity: number }>;
  }
) {
  for (const item of params.items) {
    await db.query(
      `INSERT INTO public.session_items (session_id, menu_item_id, name, price, quantity, status) VALUES ($1, $2, $3, $4, $5, 'preparing')`,
      [params.sessionId, item.menu_item_id, item.name, item.price, item.quantity]
    );
  }
  const sRes = await db.query(`SELECT * FROM public.table_sessions WHERE id = $1`, [
    params.sessionId,
  ]);
  const sRow: any = sRes.rows[0];
  const hRes = await db.query(`SELECT tax_rate FROM public.hotels WHERE id = $1`, [params.hotelId]);
  const taxRate = Number((hRes.rows[0] as any)?.tax_rate ?? 5);
  const itemsRes = await db.query(`SELECT * FROM public.session_items WHERE session_id = $1`, [
    params.sessionId,
  ]);
  const subtotal = itemsRes.rows.reduce(
    (sum: number, i: any) => sum + Number(i.price) * Number(i.quantity),
    0
  );
  const discountPercent = Number(sRow.discount_percent || 0);
  const discountAmount = Math.round(subtotal * (discountPercent / 100) * 100) / 100;
  const taxableAmount = Math.max(0, subtotal - discountAmount);
  const taxAmount = Math.round(taxableAmount * (taxRate / 100) * 100) / 100;
  const total = Math.round((taxableAmount + taxAmount) * 100) / 100;
  const nextStatus = sRow.status === "payment_pending" ? "open" : sRow.status;

  const upd = await db.query(
    `UPDATE public.table_sessions SET status = $1, subtotal = $2, discount_amount = $3, tax_amount = $4, total = $5 WHERE id = $6 RETURNING *`,
    [nextStatus, subtotal, discountAmount, taxAmount, total, params.sessionId]
  );
  return upd.rows[0] as any;
}

test("1. Fail-open rate limiting logs error and allows orders and payments through on DB failure", async () => {
  const errors: any[] = [];
  const origError = console.error;
  console.error = (...args: any[]) => errors.push(args);
  try {
    const brokenSb = {
      rpc: async () => ({ data: null, error: { message: "db timeout" } }),
    };
    const res = await consumeRateLimitFailOpen("order:dine:ip:h1:1.2.3.4", 120, 60_000, brokenSb);
    assert.equal(res.allowed, true);
    assert.equal(res.remainingAttempts, 120);
    assert.equal(errors.length, 1);

    const throwSb = {
      rpc: async () => {
        throw new Error("connection reset");
      },
    };
    const multiRes = await enforceRateLimitsFailOpen(
      [
        { key: "payinit:session:s1", maxAttempts: 10, windowMs: 60_000 },
        { key: "payinit:ip:h1:1.2.3.4", maxAttempts: 80, windowMs: 60_000 },
      ],
      throwSb
    );
    assert.equal(multiRes.allowed, true);
    assert.equal(errors.length, 3);
  } finally {
    console.error = origError;
  }
});

test("2. Request hashes include table number or session, phone, and order type", () => {
  const baseDine = {
    hotelId: "h1",
    tableNumber: 5,
    orderType: "dine_in" as const,
    expectedSessionId: null,
    customerPhone: "+919876543210",
    customerName: "Asha",
    whatsappOptIn: false,
    items: [
      { menuItemId: "item-b", quantity: 1 },
      { menuItemId: "item-a", quantity: 2 },
    ],
  };

  // Identical payload with reordered cart items -> identical hash
  const reorderedHash = computeDineOrderRequestHash({
    ...baseDine,
    items: [
      { menuItemId: "item-a", quantity: 2 },
      { menuItemId: "item-b", quantity: 1 },
    ],
  });
  assert.equal(computeDineOrderRequestHash(baseDine), reorderedHash);

  // Changing tableNumber, phone, orderType, or expectedSessionId changes the hash
  assert.notEqual(
    computeDineOrderRequestHash(baseDine),
    computeDineOrderRequestHash({ ...baseDine, tableNumber: 6 })
  );
  assert.notEqual(
    computeDineOrderRequestHash(baseDine),
    computeDineOrderRequestHash({ ...baseDine, customerPhone: "+919876543211" })
  );
  assert.notEqual(
    computeDineOrderRequestHash(baseDine),
    computeDineOrderRequestHash({ ...baseDine, orderType: "takeaway" })
  );

  // Quick Service hash sensitivity
  const baseQs = {
    hotelId: "h1",
    orderType: "direct" as const,
    paymentMethod: "UPI",
    customerPhone: "+919876543210",
    items: [{ menuItemId: "item-a", quantity: 1 }],
  };
  assert.notEqual(
    computeQuickServiceOrderRequestHash(baseQs),
    computeQuickServiceOrderRequestHash({ ...baseQs, orderType: "takeaway" })
  );
  assert.notEqual(
    computeQuickServiceOrderRequestHash(baseQs),
    computeQuickServiceOrderRequestHash({ ...baseQs, customerPhone: "+919000000001" })
  );

  // Staff hash sensitivity
  const baseStaff = {
    hotelId: "h1",
    sessionId: "sess-1",
    orderType: "dine_in",
    customerPhone: "+919876543210",
    items: [{ menuItemId: "item-a", quantity: 1 }],
  };
  assert.notEqual(
    computeStaffOrderRequestHash(baseStaff),
    computeStaffOrderRequestHash({ ...baseStaff, sessionId: "sess-2" })
  );
  assert.notEqual(
    computeStaffOrderRequestHash(baseStaff),
    computeStaffOrderRequestHash({ ...baseStaff, customerPhone: null })
  );
  assert.equal(normalizeOrderIdempotencyKey("  abc-123  "), "abc-123");
  assert.equal(normalizeOrderIdempotencyKey("   "), null);
});

test("3. Security & architecture invariants: no PII in order_submissions, scheduled cleanup only, UI guards, no maps", () => {
  assert.equal(PHASE2A_SQL.includes("response_body"), false, "order_submissions must not store session/item PII rows");
  const claimBody = PHASE2A_SQL.slice(
    PHASE2A_SQL.indexOf("CREATE OR REPLACE FUNCTION public._claim_order_idempotency"),
    PHASE2A_SQL.indexOf("REVOKE ALL ON FUNCTION public._claim_order_idempotency")
  );
  assert.equal(
    claimBody.includes("cleanup_old_order_submissions"),
    false,
    "_claim_order_idempotency must not run cleanup inside order path"
  );
  assert.ok(PHASE2A_SQL.includes("atomic_decrement_inventory") === false, "2A must not replace/drop atomic_decrement_inventory");

  const dineRoute = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/dine/[hotelId]/[tableNumber]/order/route.ts"),
    "utf8"
  );
  assert.equal(dineRoute.includes("lastOrderHash"), false);

  const qsRoute = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/quick-service/[hotelId]/order/route.ts"),
    "utf8"
  );
  assert.equal(qsRoute.includes("orderRateMap"), false);

  const dineClient = fs.readFileSync(
    path.join(process.cwd(), "src/app/dine/[hotelId]/[tableNumber]/DineClient.tsx"),
    "utf8"
  );
  assert.ok(dineClient.includes("placingOrderRef.current"));
  assert.ok(dineClient.includes("idempotencyKey"));

  const qsClient = fs.readFileSync(
    path.join(process.cwd(), "src/app/dine/[hotelId]/QuickServiceClient.tsx"),
    "utf8"
  );
  assert.ok(qsClient.includes("confirmOrderRef.current"));
  assert.ok(qsClient.includes("idempotencyKey"));

  const staffClient = fs.readFileSync(
    path.join(process.cwd(), "src/app/staff/page.tsx"),
    "utf8"
  );
  assert.ok(staffClient.includes("submittingOrderRef.current"));
  assert.ok(staffClient.includes("idempotencyKey"));
});

function assertSessionParity(newRow: any, legacyRow: any, label: string) {
  assert.equal(Number(newRow.subtotal), Number(legacyRow.subtotal), `${label}: subtotal`);
  assert.equal(Number(newRow.discount_percent), Number(legacyRow.discount_percent), `${label}: discount_percent`);
  assert.equal(newRow.coupon_code ?? null, legacyRow.coupon_code ?? null, `${label}: coupon_code`);
  assert.equal(Number(newRow.discount_amount), Number(legacyRow.discount_amount), `${label}: discount_amount`);
  assert.equal(Number(newRow.tax_amount), Number(legacyRow.tax_amount), `${label}: tax_amount`);
  assert.equal(Number(newRow.total), Number(legacyRow.total), `${label}: total`);
  assert.equal(newRow.status, legacyRow.status, `${label}: status`);
  assert.equal(newRow.order_number ?? null, legacyRow.order_number ?? null, `${label}: order_number`);
}

test("4. Old vs New behavior parity on PGlite: dine-in new & existing session, takeaway, QS cash & online, staff add-items", async () => {
  const dbOld = await createPgliteWith2A();
  const dbNew = await createPgliteWith2A();

  const hotelId = crypto.randomUUID();
  const itemA = crypto.randomUUID();
  const itemB = crypto.randomUUID();

  for (const db of [dbOld, dbNew]) {
    await db.query(
      `INSERT INTO public.hotels (id, name, status, tax_rate) VALUES ($1, 'Parity Hotel', 'active', 5)`,
      [hotelId]
    );
  }

  // Scenario A: Dine-in NEW session (with 5% repeating customer loyalty discount)
  const legacyDineNew = await runLegacyDineOrder(dbOld, {
    hotelId,
    tableNumber: 4,
    customerName: "Riya",
    customerPhone: "+919876543210",
    loyaltyDiscountPercent: 5,
    items: [
      { menu_item_id: itemA, name: "Paneer Tikka", price: 249, quantity: 2 },
      { menu_item_id: itemB, name: "Butter Naan", price: 55, quantity: 3 },
    ],
  });

  const newDineNewRes = await dbNew.query(
    `SELECT * FROM public.submit_dine_order_idempotent($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)`,
    [
      hotelId,
      4,
      null,
      "Riya",
      "+919876543210",
      "hash-riya",
      5,
      JSON.stringify([
        { menu_item_id: itemA, name: "Paneer Tikka", price: 249, quantity: 2 },
        { menu_item_id: itemB, name: "Butter Naan", price: 55, quantity: 3 },
      ]),
      "key-dine-new",
      "req-hash-1",
      60,
    ]
  );
  const newDineNew: any = (newDineNewRes.rows[0] as any).session_row;
  assertSessionParity(newDineNew, legacyDineNew, "dine-in new session");

  // Scenario B: Dine-in EXISTING session (round 2 adds to same session, merges within 60s)
  const legacyDineExisting = await runLegacyDineOrder(dbOld, {
    hotelId,
    tableNumber: 4,
    expectedSessionId: legacyDineNew.id,
    customerName: "Riya",
    customerPhone: "+919876543210",
    loyaltyDiscountPercent: 5,
    items: [{ menu_item_id: itemA, name: "Paneer Tikka", price: 249, quantity: 1 }],
  });

  const newDineExistingRes = await dbNew.query(
    `SELECT * FROM public.submit_dine_order_idempotent($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)`,
    [
      hotelId,
      4,
      newDineNew.id,
      "Riya",
      "+919876543210",
      "hash-riya",
      5,
      JSON.stringify([{ menu_item_id: itemA, name: "Paneer Tikka", price: 249, quantity: 1 }]),
      "key-dine-existing",
      "req-hash-2",
      60,
    ]
  );
  const newDineExisting: any = (newDineExistingRes.rows[0] as any).session_row;
  assertSessionParity(newDineExisting, legacyDineExisting, "dine-in existing session");

  // Scenario C: Virtual Takeaway (table >= 900000) -> daily order number + takeaway type
  const legacyTakeaway = await runLegacyDineOrder(dbOld, {
    hotelId,
    tableNumber: 900001,
    customerName: "Kabir",
    customerPhone: "+919811112222",
    loyaltyDiscountPercent: 0,
    items: [{ menu_item_id: itemA, name: "Paneer Tikka", price: 249, quantity: 1 }],
  });

  const newTakeawayRes = await dbNew.query(
    `SELECT * FROM public.submit_dine_order_idempotent($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)`,
    [
      hotelId,
      900001,
      null,
      "Kabir",
      "+919811112222",
      "hash-kabir",
      0,
      JSON.stringify([{ menu_item_id: itemA, name: "Paneer Tikka", price: 249, quantity: 1 }]),
      "key-takeaway-1",
      "req-hash-3",
      60,
    ]
  );
  const newTakeaway: any = (newTakeawayRes.rows[0] as any).session_row;
  assert.equal(newTakeaway.order_type, "takeaway");
  assertSessionParity(newTakeaway, legacyTakeaway, "takeaway");

  // Scenario D: Quick Service Cash & Online (UPI)
  const legacyQsCash = await runLegacyQuickServiceOrder(dbOld, {
    hotelId,
    orderType: "direct",
    paymentMethod: "Cash",
    customerName: "Vikram",
    customerPhone: "+919822223333",
    items: [{ menu_item_id: itemB, name: "Butter Naan", price: 55, quantity: 4 }],
  });
  const newQsCashRes = await dbNew.query(
    `SELECT * FROM public.submit_quick_service_order_idempotent($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)`,
    [
      hotelId,
      "direct",
      "Cash",
      "Vikram",
      "+919822223333",
      "hash-vikram",
      JSON.stringify([{ menu_item_id: itemB, name: "Butter Naan", price: 55, quantity: 4 }]),
      "key-qs-cash",
      "req-qs-cash",
      60,
    ]
  );
  const newQsCash: any = (newQsCashRes.rows[0] as any).session_row;
  assertSessionParity(newQsCash, legacyQsCash, "QS Cash");

  const legacyQsUpi = await runLegacyQuickServiceOrder(dbOld, {
    hotelId,
    orderType: "takeaway",
    paymentMethod: "UPI",
    customerName: "Neha",
    customerPhone: "+919833334444",
    items: [{ menu_item_id: itemA, name: "Paneer Tikka", price: 249, quantity: 2 }],
  });
  const newQsUpiRes = await dbNew.query(
    `SELECT * FROM public.submit_quick_service_order_idempotent($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)`,
    [
      hotelId,
      "takeaway",
      "UPI",
      "Neha",
      "+919833334444",
      "hash-neha",
      JSON.stringify([{ menu_item_id: itemA, name: "Paneer Tikka", price: 249, quantity: 2 }]),
      "key-qs-upi",
      "req-qs-upi",
      60,
    ]
  );
  const newQsUpi: any = (newQsUpiRes.rows[0] as any).session_row;
  assert.equal(newQsUpi.order_type, legacyQsUpi.order_type);
  assertSessionParity(newQsUpi, legacyQsUpi, "QS UPI");

  // Scenario E: Staff add-items onto a payment_pending session -> resets status to open & matches totals
  const legacyStaff = await runLegacyStaffAddItems(dbOld, {
    hotelId,
    sessionId: legacyQsCash.id,
    items: [{ menu_item_id: itemA, name: "Paneer Tikka", price: 249, quantity: 1 }],
  });
  const newStaffRes = await dbNew.query(
    `SELECT * FROM public.submit_staff_order_idempotent($1, $2, $3::jsonb, $4, $5, $6)`,
    [
      hotelId,
      newQsCash.id,
      JSON.stringify([{ menu_item_id: itemA, name: "Paneer Tikka", price: 249, quantity: 1 }]),
      "key-staff-1",
      "req-staff-1",
      60,
    ]
  );
  assert.equal((newStaffRes.rows[0] as any).outcome, "created");

  const fetchedNewStaff = (
    await dbNew.query(`SELECT * FROM public.table_sessions WHERE id = $1`, [newQsCash.id])
  ).rows[0] as any;
  assert.equal(fetchedNewStaff.status, "open");
  assertSessionParity(fetchedNewStaff, legacyStaff, "staff add-items");
});

test("5. Live replay omits PII (reflects post-erasure phone), stale processing takeover, hash mismatch & cleanup RPC", async () => {
  const db = await createPgliteWith2A();
  const hotelId = crypto.randomUUID();
  const itemA = crypto.randomUUID();
  await db.query(`INSERT INTO public.hotels (id, name, tax_rate) VALUES ($1, 'Safe Hotel', 5)`, [
    hotelId,
  ]);

  // 1. Place order with idempotency key
  const firstRes = await db.query(
    `SELECT * FROM public.submit_dine_order_idempotent($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)`,
    [
      hotelId,
      8,
      null,
      "Priya",
      "+919900001111",
      "hash-priya",
      0,
      JSON.stringify([{ menu_item_id: itemA, name: "Masala Chai", price: 50, quantity: 2 }]),
      "key-replay-pii",
      "hash-match-1",
      60,
    ]
  );
  const firstRow: any = firstRes.rows[0];
  assert.equal(firstRow.outcome, "created");
  const sessId = firstRow.session_row.id;

  // Verify order_submissions stores ONLY session_id & status (no response_body / customer_name / phone)
  const colsRes = await db.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'order_submissions'`
  );
  const colNames = colsRes.rows.map((r: any) => r.column_name);
  assert.equal(colNames.includes("response_body"), false);
  assert.equal(colNames.includes("customer_name"), false);
  assert.equal(colNames.includes("customer_phone"), false);

  // 2. Hash mismatch returns 409
  const mismatchRes = await db.query(
    `SELECT * FROM public.submit_dine_order_idempotent($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)`,
    [
      hotelId,
      8,
      null,
      "Priya",
      "+919900001111",
      "hash-priya",
      0,
      JSON.stringify([{ menu_item_id: itemA, name: "Masala Chai", price: 50, quantity: 3 }]),
      "key-replay-pii",
      "hash-DIFFERENT",
      60,
    ]
  );
  assert.equal((mismatchRes.rows[0] as any).outcome, "hash_mismatch");
  assert.equal((mismatchRes.rows[0] as any).http_status, 409);

  // 3. Simulate privacy erasure on table_sessions -> replay reads current rows and must NOT leak old phone
  await db.query(`UPDATE public.table_sessions SET customer_phone = NULL, customer_name = NULL WHERE id = $1`, [
    sessId,
  ]);
  const replayRes = await db.query(
    `SELECT * FROM public.submit_dine_order_idempotent($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)`,
    [
      hotelId,
      8,
      null,
      "Priya",
      "+919900001111",
      "hash-priya",
      0,
      JSON.stringify([{ menu_item_id: itemA, name: "Masala Chai", price: 50, quantity: 2 }]),
      "key-replay-pii",
      "hash-match-1",
      60,
    ]
  );
  const replayRow: any = replayRes.rows[0];
  assert.equal(replayRow.outcome, "replayed");
  assert.equal(replayRow.session_row.id, sessId);
  assert.equal(replayRow.session_row.customer_phone, null);
  assert.equal(replayRow.items_rows.length, 1);

  // 4. Active 'processing' row blocks as 409 in_progress; stale (> 60s) processing row is reclaimed
  await db.query(
    `INSERT INTO public.order_submissions (hotel_id, scope, idempotency_key, request_hash, status, updated_at)
     VALUES ($1, 'quick_service', 'fresh-proc', 'qs-hash-fresh', 'processing', clock_timestamp()),
            ($1, 'quick_service', 'stale-proc', 'qs-hash-stale', 'processing', clock_timestamp() - INTERVAL '120 seconds')`,
    [hotelId]
  );
  const freshRes = await db.query(
    `SELECT * FROM public.submit_quick_service_order_idempotent($1, 'direct', 'Cash', NULL, NULL, NULL, $2::jsonb, 'fresh-proc', 'qs-hash-fresh', 60)`,
    [hotelId, JSON.stringify([{ menu_item_id: itemA, name: "Masala Chai", price: 50, quantity: 1 }])]
  );
  assert.equal((freshRes.rows[0] as any).outcome, "in_progress");

  const staleRes = await db.query(
    `SELECT * FROM public.submit_quick_service_order_idempotent($1, 'direct', 'Cash', NULL, NULL, NULL, $2::jsonb, 'stale-proc', 'qs-hash-stale', 60)`,
    [hotelId, JSON.stringify([{ menu_item_id: itemA, name: "Masala Chai", price: 50, quantity: 1 }])]
  );
  assert.equal((staleRes.rows[0] as any).outcome, "created");

  // 5. Scheduled cleanup deletes rows > 24h old and leaves recent rows intact
  await db.query(
    `INSERT INTO public.order_submissions (hotel_id, scope, idempotency_key, request_hash, status, created_at, updated_at)
     VALUES ($1, 'dine', 'old-expired-key', 'h', 'completed', clock_timestamp() - INTERVAL '30 hours', clock_timestamp() - INTERVAL '30 hours')`,
    [hotelId]
  );
  const delRes = await db.query(`SELECT public.cleanup_old_order_submissions(24, 500) AS deleted`);
  assert.equal(Number((delRes.rows[0] as any).deleted), 1);

  const remainOld = await db.query(
    `SELECT count(*) AS cnt FROM public.order_submissions WHERE idempotency_key = 'old-expired-key'`
  );
  assert.equal(Number((remainOld.rows[0] as any).cnt), 0);

  // 6. Rollback drops Phase 2A table and functions cleanly
  await db.exec(PHASE2A_ROLLBACK_SQL);
  const tableCheck = await db.query(`SELECT to_regclass('public.order_submissions') AS reg`);
  assert.equal((tableCheck.rows[0] as any).reg, null);
});

// Multi-connection real Postgres concurrency tests (only when TEST_DATABASE_URL is configured and distinct from live)
const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
const liveDbUrl = process.env.DATABASE_URL?.trim();
const canRunMultiConnPool =
  Boolean(testDbUrl) && (!liveDbUrl || testDbUrl !== liveDbUrl);

test(
  "6. Multi-connection real Postgres concurrency: parallel idempotency, stale takeover, and shared Wi-Fi rate limits",
  {
    skip: !canRunMultiConnPool
      ? "TEST_DATABASE_URL not set (or equals DATABASE_URL); skipping multi-connection pg.Pool concurrency tests"
      : false,
  },
  async () => {
    const pool = new Pool({ connectionString: testDbUrl, max: 12 });
    const schemaName = `test_phase2a_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

    try {
      const setupClient = await pool.connect();
      try {
        await setupClient.query(`CREATE SCHEMA "${schemaName}"`);
        await setupClient.query(`SET search_path TO "${schemaName}", public`);
        await setupClient.query(
          BASE_SCHEMA_SQL.replace(/public\./g, `${schemaName}.`)
        );
        await setupClient.query(
          PHASE2A_SQL.replace(/public\./g, `${schemaName}.`).replace(/SET search_path = public, pg_temp/g, `SET search_path = "${schemaName}", public, pg_temp`)
        );
      } finally {
        setupClient.release();
      }

      const hotelId = crypto.randomUUID();
      const itemA = crypto.randomUUID();
      await pool.query(
        `INSERT INTO "${schemaName}".hotels (id, name, status, tax_rate) VALUES ($1, 'MultiConn Hotel', 'active', 5)`,
        [hotelId]
      );

      // A. 10 concurrent connections submitting the EXACT same dine order with the same idempotencyKey
      const itemsJson = JSON.stringify([{ menu_item_id: itemA, name: "Dosa", price: 120, quantity: 2 }]);
      const parallelResults = await Promise.all(
        Array.from({ length: 10 }, async () => {
          const client = await pool.connect();
          try {
            const res = await client.query(
              `SELECT * FROM "${schemaName}".submit_dine_order_idempotent($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)`,
              [hotelId, 2, null, "Arjun", "+919800001234", "h-arjun", 0, itemsJson, "concurrent-dine-1", "req-h-1", 60]
            );
            return res.rows[0];
          } finally {
            client.release();
          }
        })
      );

      const createdCount = parallelResults.filter((r) => r.outcome === "created").length;
      const replayedCount = parallelResults.filter((r) => r.outcome === "replayed").length;
      assert.equal(createdCount, 1);
      assert.equal(replayedCount, 9);

      const sessIds = new Set(parallelResults.map((r) => r.session_row.id));
      assert.equal(sessIds.size, 1);
      const countItems = await pool.query(
        `SELECT SUM(quantity)::int AS total_qty FROM "${schemaName}".session_items WHERE session_id = $1`,
        [parallelResults[0].session_row.id]
      );
      assert.equal(countItems.rows[0].total_qty, 2);

      // B. 8 concurrent connections competing to reclaim a stale 'processing' row -> strictly 1 created, 7 replayed
      await pool.query(
        `INSERT INTO "${schemaName}".order_submissions (hotel_id, scope, idempotency_key, request_hash, status, updated_at)
         VALUES ($1, 'quick_service', 'concurrent-stale', 'req-stale', 'processing', clock_timestamp() - INTERVAL '120 seconds')`,
        [hotelId]
      );

      const staleResults = await Promise.all(
        Array.from({ length: 8 }, async () => {
          const client = await pool.connect();
          try {
            const res = await client.query(
              `SELECT * FROM "${schemaName}".submit_quick_service_order_idempotent($1, 'direct', 'Cash', 'Meera', '+919800009999', 'h-meera', $2::jsonb, 'concurrent-stale', 'req-stale', 60)`,
              [hotelId, itemsJson]
            );
            return res.rows[0];
          } finally {
            client.release();
          }
        })
      );
      assert.equal(staleResults.filter((r) => r.outcome === "created").length, 1);
      assert.equal(staleResults.filter((r) => r.outcome === "replayed").length, 7);

      // C. 15 concurrent connections hitting per-table rate limit (max 12) -> exactly 12 allowed, 3 blocked
      const rateResults = await Promise.all(
        Array.from({ length: 15 }, async () => {
          const client = await pool.connect();
          try {
            const res = await client.query(
              `SELECT * FROM "${schemaName}".consume_rate_limit('order:dine:table:' || $1 || ':2', 12, 60000)`,
              [hotelId]
            );
            return res.rows[0];
          } finally {
            client.release();
          }
        })
      );
      assert.equal(rateResults.filter((r) => r.allowed === true).length, 12);
      assert.equal(rateResults.filter((r) => r.allowed === false).length, 3);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => {});
      await pool.end();
    }
  }
);
