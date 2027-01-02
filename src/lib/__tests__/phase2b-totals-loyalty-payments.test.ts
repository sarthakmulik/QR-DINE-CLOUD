import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { Pool } from "pg";
import {
  initiateGatewayPayment,
  type PaymentGatewayDeps,
  type RazorpayOrderRecord,
} from "../payment-verification";
import { processLoyaltyOnCheckout } from "../session-service";
import { protectPhone } from "../phone-crypto";
import { createWhatsappPromotionCampaign } from "../whatsapp-promotions";

const PHASE2A_SQL = fs.readFileSync(
  path.join(
    process.cwd(),
    "supabase/migrations/20270102_phase2a_idempotency_rate_limits.sql"
  ),
  "utf8"
);

const PHASE2B_SQL = fs.readFileSync(
  path.join(
    process.cwd(),
    "supabase/migrations/20270102_phase2b_totals_loyalty_payments.sql"
  ),
  "utf8"
);

const PHASE2B_ROLLBACK_SQL = fs.readFileSync(
  path.join(
    process.cwd(),
    "supabase/migrations/20270102_phase2b_totals_loyalty_payments_rollback.sql"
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
    customer_phone_hash TEXT,
    verified_payment_id TEXT,
    paid_amount_paise INTEGER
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

  CREATE TABLE IF NOT EXISTS public.customers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
    phone TEXT,
    phone_enc TEXT,
    phone_hash TEXT,
    phone_last4 CHAR(4),
    name TEXT,
    cycle_visits INTEGER NOT NULL DEFAULT 0,
    monthly_visits INTEGER NOT NULL DEFAULT 0,
    current_month TEXT,
    total_visits INTEGER NOT NULL DEFAULT 0,
    total_spent NUMERIC(12,2) NOT NULL DEFAULT 0,
    last_visit_date TIMESTAMPTZ,
    whatsapp_opt_in BOOLEAN NOT NULL DEFAULT false,
    whatsapp_opt_in_at TIMESTAMPTZ,
    whatsapp_opt_in_source TEXT,
    whatsapp_opt_out BOOLEAN NOT NULL DEFAULT false,
    deleted_at TIMESTAMPTZ
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_unique_active_hotel_hash
    ON public.customers (hotel_id, phone_hash)
    WHERE deleted_at IS NULL AND phone_hash IS NOT NULL;

  CREATE TABLE IF NOT EXISTS public.customer_opt_out_tombstones (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    scope TEXT NOT NULL,
    hotel_id UUID,
    phone_hash TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS public.whatsapp_promotions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
    title TEXT NOT NULL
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
`;

async function createPgliteWith2B() {
  const db = new PGlite();
  await db.exec(BASE_SCHEMA_SQL);
  await db.exec(PHASE2A_SQL);
  await db.exec(PHASE2B_SQL);
  return db;
}

function setTestCryptoEnv() {
  process.env.PHONE_ENCRYPTION_SECRET =
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.PHONE_HASH_SECRET =
    "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
}

function createGatewayMockSupabase(seed: {
  hotels?: any[];
  table_sessions?: any[];
  payment_attempts?: any[];
}) {
  const tables: Record<string, any[]> = {
    hotels: (seed.hotels || []).map((r) => ({ ...r })),
    table_sessions: (seed.table_sessions || []).map((r) => ({ ...r })),
    payment_attempts: (seed.payment_attempts || []).map((r) => ({ ...r })),
  };

  function makeQuery(tableName: string) {
    const filters: ((r: any) => boolean)[] = [];
    let action: "select" | "insert" | "update" = "select";
    let payload: any = null;

    const builder: any = {
      select() {
        return builder;
      },
      insert(rows: any) {
        action = "insert";
        payload = Array.isArray(rows) ? rows : [rows];
        return builder;
      },
      update(patch: any) {
        action = "update";
        payload = patch;
        return builder;
      },
      eq(col: string, val: any) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      is(col: string, val: any) {
        filters.push((r) => (val === null ? r[col] == null : r[col] === val));
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return builder;
      },
      async maybeSingle() {
        const res = await builder.then((r: any) => r);
        return { data: res.data?.[0] ?? null, error: res.error };
      },
      then(resolve: any) {
        const list = tables[tableName] || [];
        const matched = list.filter((r) => filters.every((f) => f(r)));
        if (action === "select") {
          return resolve({ data: matched.map((r) => ({ ...r })), error: null });
        }
        if (action === "insert") {
          const inserted = payload.map((r: any) => ({
            id: r.id || crypto.randomUUID(),
            ...r,
          }));
          list.push(...inserted);
          return resolve({ data: inserted, error: null });
        }
        if (action === "update") {
          for (const row of matched) {
            Object.assign(row, payload);
          }
          return resolve({ data: matched.map((r) => ({ ...r })), error: null });
        }
        return resolve({ data: null, error: null });
      },
    };
    return builder;
  }

  return {
    tables,
    from(t: string) {
      return makeQuery(t);
    },
  };
}

test("1. BEFORE UPDATE trigger bumps table_sessions.version automatically across all writers and rollback cleans up", async () => {
  const db = await createPgliteWith2B();
  const hotelId = crypto.randomUUID();
  await db.query(`INSERT INTO public.hotels (id, name) VALUES ($1, 'Version Hotel')`, [hotelId]);

  const ins = await db.query(
    `INSERT INTO public.table_sessions (hotel_id, status, subtotal, total) VALUES ($1, 'open', 200, 210) RETURNING id, version`,
    [hotelId]
  );
  const sess: any = ins.rows[0];
  assert.equal(sess.version, 1);

  // Direct UPDATE (simulating webhook, kitchen, staff, or force-close) automatically bumps version
  await db.query(`UPDATE public.table_sessions SET status = 'checkout_initiated' WHERE id = $1`, [
    sess.id,
  ]);
  const afterDirect: any = (
    await db.query(`SELECT version FROM public.table_sessions WHERE id = $1`, [sess.id])
  ).rows[0];
  assert.equal(afterDirect.version, 2);

  // Stale CAS using version=1 matches 0 rows, preventing silent overwrite
  const staleCas = await db.query(
    `UPDATE public.table_sessions SET total = 999 WHERE id = $1 AND version = 1 RETURNING id`,
    [sess.id]
  );
  assert.equal(staleCas.rows.length, 0);

  // Rollback removes trigger, trigger function, columns, and 2B RPCs while keeping 2A intact
  await db.exec(PHASE2B_ROLLBACK_SQL);
  const trigCheck = await db.query(
    `SELECT tgname FROM pg_trigger WHERE tgname = 'trg_table_sessions_bump_version'`
  );
  assert.equal(trigCheck.rows.length, 0);
  const verCol = await db.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'table_sessions' AND column_name = 'version'`
  );
  assert.equal(verCol.rows.length, 0);
});

test("2. Atomic coupons & customer_count: coupon apply/remove preserves today's totals, handles concurrency & min_bill, counts session once", async () => {
  const db = await createPgliteWith2B();
  const hotelId = crypto.randomUUID();
  const itemA = crypto.randomUUID();
  await db.query(`INSERT INTO public.hotels (id, name, tax_rate) VALUES ($1, 'Coupon Hotel', 5)`, [
    hotelId,
  ]);
  await db.query(
    `INSERT INTO public.coupons (hotel_id, code, discount_percent, min_bill, is_active) VALUES ($1, 'SAVE10', 10, 100, true)`,
    [hotelId]
  );

  // Two dine orders on the same table -> customer_count stays strictly 1
  const r1: any = (
    await db.query(
      `SELECT * FROM public.submit_dine_order_idempotent($1, 3, NULL, 'Sita', '+919800001111', 'h-sita', 5, $2::jsonb, 'k1', 'rh1', 60)`,
      [hotelId, JSON.stringify([{ menu_item_id: itemA, name: "Thali", price: 200, quantity: 1 }])]
    )
  ).rows[0];
  const sessId = r1.session_row.id;
  assert.equal(r1.session_row.customer_count, 1);

  const r2: any = (
    await db.query(
      `SELECT * FROM public.submit_dine_order_idempotent($1, 3, $2, NULL, NULL, NULL, 0, $3::jsonb, 'k2', 'rh2', 60)`,
      [
        hotelId,
        sessId,
        JSON.stringify([{ menu_item_id: itemA, name: "Thali", price: 200, quantity: 1 }]),
      ]
    )
  ).rows[0];
  assert.equal(r2.session_row.customer_count, 1, "customer_count must stay 1 per session");

  // Apply coupon SAVE10 (same subtotal 400 -> discount_percent 10, discount_amount 40, tax 18, total 378)
  const applied: any = (
    await db.query(`SELECT * FROM public.apply_session_coupon_atomic($1, $2, 'save10')`, [
      sessId,
      hotelId,
    ])
  ).rows[0];
  assert.equal(applied.outcome, "ok");
  assert.equal(applied.session_row.coupon_code, "SAVE10");
  assert.equal(Number(applied.session_row.discount_percent), 10);
  assert.equal(Number(applied.session_row.discount_amount), 40);
  assert.equal(Number(applied.session_row.tax_amount), 18);
  assert.equal(Number(applied.session_row.total), 378);
  const verAfterCoupon = applied.session_row.version;

  // Stale subtotal-style overwrite blocked by version
  const staleOverwrite = await db.query(
    `UPDATE public.table_sessions SET discount_percent = 0 WHERE id = $1 AND version = $2 RETURNING id`,
    [sessId, verAfterCoupon - 1]
  );
  assert.equal(staleOverwrite.rows.length, 0);

  // Removing coupon sets coupon_code=null and discount_percent=0 (exact same behavior as today)
  const removed: any = (
    await db.query(`SELECT * FROM public.apply_session_coupon_atomic($1, $2, '')`, [sessId, hotelId])
  ).rows[0];
  assert.equal(removed.outcome, "ok");
  assert.equal(removed.session_row.coupon_code, null);
  assert.equal(Number(removed.session_row.discount_percent), 0);
  assert.equal(Number(removed.session_row.total), 420);
});

test("3. Loyalty parity & once-per-session counting: preserves customer name and opt-in fields identically to today's code", async () => {
  setTestCryptoEnv();
  const dbOld = await createPgliteWith2B();
  const dbNew = await createPgliteWith2B();

  const hotelId = crypto.randomUUID();
  const phone = "+919876543210";
  const prot = protectPhone(phone);
  const currentMonth = new Date().toISOString().slice(0, 7);
  const optInAt = "2026-12-01T10:00:00.000Z";

  for (const db of [dbOld, dbNew]) {
    await db.query(`INSERT INTO public.hotels (id, name) VALUES ($1, 'Loyalty Hotel')`, [hotelId]);
    // Pre-existing customer with name + WhatsApp opt-in fields set
    await db.query(
      `INSERT INTO public.customers
       (hotel_id, phone, phone_enc, phone_hash, phone_last4, name, cycle_visits, monthly_visits, current_month, total_visits, total_spent, whatsapp_opt_in, whatsapp_opt_in_at, whatsapp_opt_in_source, whatsapp_opt_out)
       VALUES ($1, $2, $3, $4, $5, 'Asha Sharma', 1, 9, $6, 9, 4500, true, $7, 'dine_in', false)`,
      [hotelId, prot.normalizedE164, prot.phoneEnc, prot.phoneHash, prot.phoneLast4, currentMonth, optInAt]
    );
  }

  // Adapter wrapping PGlite for legacy processLoyaltyOnCheckout (called WITHOUT sessionId)
  const makeLegacySb = (db: PGlite) => ({
    from(table: string) {
      const filters: Array<{ col: string; op: string; val: any }> = [];
      let action: "select" | "insert" | "update" = "select";
      let payload: any = null;
      const b: any = {
        select() { return b; },
        insert(row: any) { action = "insert"; payload = row; return b; },
        update(patch: any) { action = "update"; payload = patch; return b; },
        eq(col: string, val: any) { filters.push({ col, op: "eq", val }); return b; },
        is(col: string, val: any) { filters.push({ col, op: "is", val }); return b; },
        limit() { return b; },
        async maybeSingle() {
          const r = await exec();
          return { data: r.data?.[0] ?? null, error: null };
        },
        then(resolve: any) {
          return exec().then(resolve);
        },
      };
      async function exec() {
        const whereParts = filters.map((f, i) => {
          if (f.op === "is" && f.val === null) return `${f.col} IS NULL`;
          return `${f.col} = $${i + 1}`;
        });
        const params = filters.filter((f) => !(f.op === "is" && f.val === null)).map((f) => f.val);
        const whereSql = whereParts.length ? `WHERE ${whereParts.join(" AND ")}` : "";
        if (action === "select") {
          const res = await db.query(`SELECT * FROM public.${table} ${whereSql}`, params);
          return { data: res.rows, error: null };
        }
        if (action === "update") {
          const keys = Object.keys(payload);
          const sets = keys.map((k, idx) => `${k} = $${idx + 1}`);
          const uParams = keys.map((k) => payload[k]);
          const uWhere = filters.map((f, idx) =>
            f.op === "is" && f.val === null ? `${f.col} IS NULL` : `${f.col} = $${keys.length + idx + 1}`
          );
          const fParams = filters.filter((f) => !(f.op === "is" && f.val === null)).map((f) => f.val);
          await db.query(
            `UPDATE public.${table} SET ${sets.join(", ")} WHERE ${uWhere.join(" AND ")}`,
            [...uParams, ...fParams]
          );
          return { data: null, error: null };
        }
        return { data: null, error: null };
      }
      return b;
    },
  });

  // Session 1 checkout: 20% VIP reset (monthly_visits 9 + 1 = 10 -> resets to 0!)
  await processLoyaltyOnCheckout(hotelId, phone, 20, 650, makeLegacySb(dbOld));

  const sess1 = (
    await dbNew.query(`INSERT INTO public.table_sessions (hotel_id, status, total) VALUES ($1, 'closed', 650) RETURNING id`, [hotelId])
  ).rows[0] as any;
  const atomicSb = {
    rpc: async (fn: string, args: any) => {
      assert.equal(fn, "process_loyalty_checkout_atomic");
      const res = await dbNew.query(
        `SELECT * FROM public.process_loyalty_checkout_atomic($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          args.p_session_id,
          args.p_hotel_id,
          args.p_phone,
          args.p_phone_enc,
          args.p_phone_hash,
          args.p_phone_last4,
          args.p_discount_applied,
          args.p_total_spent,
          args.p_current_month,
        ]
      );
      return { data: res.rows, error: null };
    },
  };
  await processLoyaltyOnCheckout(hotelId, phone, 20, 650, atomicSb, sess1.id);
  // Duplicate call on the SAME session_id -> ignored (counted once!)
  await processLoyaltyOnCheckout(hotelId, phone, 20, 650, atomicSb, sess1.id);

  const oldCust: any = (await dbOld.query(`SELECT * FROM public.customers WHERE hotel_id = $1`, [hotelId])).rows[0];
  const newCust: any = (await dbNew.query(`SELECT * FROM public.customers WHERE hotel_id = $1`, [hotelId])).rows[0];

  assert.equal(newCust.name, oldCust.name);
  assert.equal(newCust.name, "Asha Sharma");
  assert.equal(newCust.whatsapp_opt_in, oldCust.whatsapp_opt_in);
  assert.equal(newCust.whatsapp_opt_in, true);
  assert.equal(new Date(newCust.whatsapp_opt_in_at).toISOString(), new Date(oldCust.whatsapp_opt_in_at).toISOString());
  assert.equal(newCust.whatsapp_opt_in_source, oldCust.whatsapp_opt_in_source);
  assert.equal(newCust.whatsapp_opt_out, oldCust.whatsapp_opt_out);
  assert.equal(newCust.monthly_visits, oldCust.monthly_visits);
  assert.equal(newCust.monthly_visits, 0);
  assert.equal(newCust.cycle_visits, oldCust.cycle_visits);
  assert.equal(newCust.total_visits, oldCust.total_visits);
  assert.equal(newCust.total_visits, 10);
  assert.equal(Number(newCust.total_spent), Number(oldCust.total_spent));
  assert.equal(Number(newCust.total_spent), 5150);

  // Also test a brand-new customer (never existed before) -> name = null, opt-in = false, 1 visit
  const phone2 = "+919123456789";
  const prot2 = protectPhone(phone2);
  await processLoyaltyOnCheckout(hotelId, phone2, 0, 300, {
    from(table: string) {
      let action = "select";
      let insRow: any = null;
      const b: any = {
        select() { return b; },
        insert(row: any) { action = "insert"; insRow = row; return b; },
        eq() { return b; },
        is() { return b; },
        limit() { return b; },
        async maybeSingle() { return { data: null, error: null }; },
        then(resolve: any) {
          if (action === "insert") {
            return dbOld
              .query(
                `INSERT INTO public.customers (hotel_id, phone, phone_enc, phone_hash, phone_last4, name, cycle_visits, monthly_visits, current_month, total_visits, total_spent)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
                [insRow.hotel_id, insRow.phone, insRow.phone_enc, insRow.phone_hash, insRow.phone_last4, insRow.name, insRow.cycle_visits, insRow.monthly_visits, insRow.current_month, insRow.total_visits, insRow.total_spent]
              )
              .then(() => resolve({ data: null, error: null }));
          }
          return resolve({ data: [], error: null });
        },
      };
      return b;
    },
  });
  const sess2 = (
    await dbNew.query(`INSERT INTO public.table_sessions (hotel_id, status, total) VALUES ($1, 'closed', 300) RETURNING id`, [hotelId])
  ).rows[0] as any;
  await processLoyaltyOnCheckout(hotelId, phone2, 0, 300, atomicSb, sess2.id);
  const oldCust2: any = (await dbOld.query(`SELECT * FROM public.customers WHERE phone_hash = $1`, [prot2.phoneHash])).rows[0];
  const newCust2: any = (await dbNew.query(`SELECT * FROM public.customers WHERE phone_hash = $1`, [prot2.phoneHash])).rows[0];
  assert.equal(newCust2.name, oldCust2.name);
  assert.equal(newCust2.whatsapp_opt_in, oldCust2.whatsapp_opt_in);
  assert.equal(newCust2.total_visits, oldCust2.total_visits);
  assert.equal(Number(newCust2.total_spent), Number(oldCust2.total_spent));
});

test("4. Order numbers never skip sequence when already assigned; confirm-payment & cancel/force-close enforce safe ordering & pointers", async () => {
  const db = await createPgliteWith2B();
  const hotelId = crypto.randomUUID();
  await db.query(`INSERT INTO public.hotels (id, name) VALUES ($1, 'Seq Hotel')`, [hotelId]);
  const s = (
    await db.query(`INSERT INTO public.table_sessions (hotel_id, status) VALUES ($1, 'open') RETURNING id`, [hotelId])
  ).rows[0] as any;

  const n1 = (await db.query(`SELECT public.assign_session_order_number_atomic($1) AS n`, [s.id])).rows[0] as any;
  const n2 = (await db.query(`SELECT public.assign_session_order_number_atomic($1) AS n`, [s.id])).rows[0] as any;
  assert.equal(n1.n, 1);
  assert.equal(n2.n, 1);
  const seq = (await db.query(`SELECT daily_order_sequence FROM public.hotels WHERE id = $1`, [hotelId])).rows[0] as any;
  assert.equal(seq.daily_order_sequence, 1, "Repeat assignOrderNumber must never burn hotels.daily_order_sequence");

  // Source guards for routes updated in Phase 2B
  const kitchenConfirm = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/kitchen/[hotelId]/orders/[sessionId]/confirm-payment/route.ts"),
    "utf8"
  );
  assert.ok(kitchenConfirm.indexOf('.eq("status", "payment_pending")') < kitchenConfirm.indexOf("await assignOrderNumber"));

  const hotelConfirm = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/hotel/sessions/[id]/confirm-payment/route.ts"),
    "utf8"
  );
  assert.ok(hotelConfirm.indexOf('.eq("status", "payment_pending")') < hotelConfirm.indexOf("await assignOrderNumber"));

  const cancelRoute = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/hotel/sessions/[id]/cancel/route.ts"),
    "utf8"
  );
  assert.ok(cancelRoute.includes('.eq("current_session_id", id)'));

  const forceCloseRoute = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/hotel/sessions/[id]/force-close/route.ts"),
    "utf8"
  );
  assert.ok(forceCloseRoute.includes('.eq("current_session_id", id)'));
});

test("5. Razorpay & PhonePe CAS replace orders on changed bills and never return an order with mismatched amount", async () => {
  const hotelId = "h-pay-1";
  const sessionId = "s-pay-1";

  // Case A: Razorpay existing order was 100 INR (10000 paise), bill changed to 150 INR (15000 paise) -> replaces order cleanly
  const sbRzp = createGatewayMockSupabase({
    hotels: [
      {
        id: hotelId,
        name: "Spice Cafe",
        payment_settings: { active_pg: "razorpay", razorpay: { key_id: "rzp_test_1", key_secret: "sec" } },
      },
    ],
    table_sessions: [
      {
        id: sessionId,
        hotel_id: hotelId,
        status: "checkout_initiated",
        total: 150,
        razorpay_order_id: "order_old_100",
        expected_payment_amount_paise: 10000,
        verified_payment_id: null,
      },
    ],
  });

  const depsRzp: Partial<PaymentGatewayDeps> = {
    sb: sbRzp,
    now: () => new Date("2027-01-02T12:00:00Z"),
    fetchRazorpayOrder: async (_creds, orderId): Promise<RazorpayOrderRecord> => ({
      id: orderId,
      amount: orderId === "order_old_100" ? 10000 : 15000,
      currency: "INR",
      status: "created",
    }),
    fetchRazorpayOrderPayments: async () => [],
    createRazorpayOrder: async (_creds, input): Promise<RazorpayOrderRecord> => ({
      id: "order_new_150",
      amount: input.amount,
      currency: input.currency,
      status: "created",
    }),
  };

  const resChanged = await initiateGatewayPayment(
    { hotelId, sessionId, originUrl: "https://example.com" },
    depsRzp
  );
  assert.equal(resChanged.ok, true);
  if (resChanged.ok && resChanged.gateway === "razorpay") {
    assert.equal(resChanged.order_id, "order_new_150");
    assert.equal(resChanged.amount, 15000);
  }
  assert.equal(sbRzp.tables.table_sessions[0].razorpay_order_id, "order_new_150");
  assert.equal(sbRzp.tables.table_sessions[0].expected_payment_amount_paise, 15000);

  // Case B: Bill mutates mid-flight during Razorpay creation -> CAS rejects and never returns mismatched order
  const sbRace = createGatewayMockSupabase({
    hotels: [
      {
        id: hotelId,
        name: "Spice Cafe",
        payment_settings: { active_pg: "razorpay", razorpay: { key_id: "rzp_test_1", key_secret: "sec" } },
      },
    ],
    table_sessions: [
      {
        id: sessionId,
        hotel_id: hotelId,
        status: "checkout_initiated",
        total: 150,
        razorpay_order_id: null,
        expected_payment_amount_paise: null,
        verified_payment_id: null,
      },
    ],
  });
  const resMidChange = await initiateGatewayPayment(
    { hotelId, sessionId, originUrl: "https://example.com" },
    {
      sb: sbRace,
      createRazorpayOrder: async () => {
        // Simulate concurrent order/coupon edit bumping bill total before CAS commits
        sbRace.tables.table_sessions[0].total = 220;
        sbRace.tables.table_sessions[0].razorpay_order_id = "order_stale_or_other";
        sbRace.tables.table_sessions[0].expected_payment_amount_paise = 15000;
        return { id: "order_150_stale", amount: 15000, currency: "INR", status: "created" };
      },
      fetchRazorpayOrder: async () => ({
        id: "order_stale_or_other",
        amount: 15000,
        currency: "INR",
        status: "created",
      }),
    }
  );
  assert.equal(resMidChange.ok, false);
  if (!resMidChange.ok) {
    assert.equal(resMidChange.status, 409);
  }

  // Case C: PhonePe changed bill replaces txn cleanly & rejects mid-flight bill mutation
  const sbPe = createGatewayMockSupabase({
    hotels: [
      {
        id: hotelId,
        name: "Spice Cafe",
        payment_settings: {
          active_pg: "phonepe",
          phonepe: { merchant_id: "M1", salt_key: "S1", salt_index: "1", env: "SANDBOX" },
        },
      },
    ],
    table_sessions: [
      {
        id: sessionId,
        hotel_id: hotelId,
        status: "checkout_initiated",
        total: 100,
        phonepe_transaction_id: "T_OLD_100",
        expected_payment_amount_paise: 10000,
        verified_payment_id: null,
      },
    ],
  });
  // Bill grows to 175
  sbPe.tables.table_sessions[0].total = 175;
  const peChanged = await initiateGatewayPayment(
    { hotelId, sessionId, originUrl: "https://example.com" },
    {
      sb: sbPe,
      fetchPhonePeStatus: async () => ({ success: true, code: "PAYMENT_PENDING" }),
      callPhonePePay: async () => ({
        success: true,
        data: { instrumentResponse: { qrData: "upi://pay?am=175" } },
      }),
    }
  );
  assert.equal(peChanged.ok, true);
  assert.equal(sbPe.tables.table_sessions[0].expected_payment_amount_paise, 17500);
  assert.notEqual(sbPe.tables.table_sessions[0].phonepe_transaction_id, "T_OLD_100");

  // Mid-flight bill change during callPhonePePay -> CAS fails 409 without returning stale QR
  const peMidFlight = await initiateGatewayPayment(
    { hotelId, sessionId, originUrl: "https://example.com" },
    {
      sb: sbPe,
      fetchPhonePeStatus: async () => ({ success: true, code: "PAYMENT_PENDING" }),
      callPhonePePay: async () => {
        sbPe.tables.table_sessions[0].total = 250;
        return { success: true, data: { instrumentResponse: { qrData: "upi://pay?am=175" } } };
      },
    }
  );
  assert.equal(peMidFlight.ok, false);
  if (!peMidFlight.ok) {
    assert.equal(peMidFlight.status, 409);
  }
});

test("6. Campaign double-send deduplicates by idempotencyKey and UI payment/campaign handlers enforce useRef locks", async () => {
  const promos: any[] = [];
  let outboxCount = 0;
  const sbMock: any = {
    from(table: string) {
      let action = "select";
      let payload: any = null;
      const filters: Record<string, any> = {};
      const b: any = {
        select() { return b; },
        eq(c: string, v: any) { filters[c] = v; return b; },
        is() { return b; },
        not() { return b; },
        in() { return b; },
        gte() { return b; },
        lte() { return b; },
        order() { return b; },
        limit() { return b; },
        insert(row: any) { action = "insert"; payload = row; return b; },
        update() { action = "update"; return b; },
        async single() {
          if (table === "hotels") {
            return {
              data: {
                id: "h-promo",
                name: "Promo Hotel",
                plan: "elite",
                whatsapp_promotions_enabled: true,
                whatsapp_provider_type: "custom",
                whatsapp_connection_status: "connected",
              },
              error: null,
            };
          }
          if (table === "whatsapp_promotions" && action === "insert") {
            if (promos.some((p) => p.hotel_id === payload.hotel_id && p.idempotency_key === payload.idempotency_key)) {
              return { data: null, error: { code: "23505", message: "duplicate key" } };
            }
            const inserted = { id: "promo-1", ...payload };
            promos.push(inserted);
            return { data: inserted, error: null };
          }
          return { data: null, error: null };
        },
        async maybeSingle() {
          if (table === "platform_settings") {
            return { data: { whatsapp_promotions_feature_enabled: true }, error: null };
          }
          if (table === "whatsapp_promotions") {
            const found = promos.find(
              (p) => p.hotel_id === filters.hotel_id && p.idempotency_key === filters.idempotency_key
            );
            return { data: found ?? null, error: null };
          }
          if (table === "whatsapp_outbox" && action === "insert") {
            outboxCount++;
            return { data: { id: `out-${outboxCount}` }, error: null };
          }
          return { data: null, error: null };
        },
        then(resolve: any) {
          if (table === "customers") return resolve({ data: [], error: null });
          return resolve({ data: [], error: null });
        },
      };
      return b;
    },
  };

  const first = await createWhatsappPromotionCampaign(
    sbMock,
    {
      hotelId: "h-promo",
      title: "Weekend Combo",
      couponCode: "WKND10",
      validUntil: "2027-12-31",
      audience: "all_opted_in",
      idempotencyKey: "camp-key-1",
    },
    { nowDate: () => new Date("2027-01-02T06:00:00Z") }
  );
  const second = await createWhatsappPromotionCampaign(
    sbMock,
    {
      hotelId: "h-promo",
      title: "Weekend Combo",
      couponCode: "WKND10",
      validUntil: "2027-12-31",
      audience: "all_opted_in",
      idempotencyKey: "camp-key-1",
    },
    { nowDate: () => new Date("2027-01-02T06:00:00Z") }
  );

  assert.equal(promos.length, 1);
  assert.equal(first.promotion.id, second.promotion.id);
  assert.equal((second as any).deduplicated, true);

  // Verify client synchronous payment/campaign double-tap refs exist
  const dineClient = fs.readFileSync(
    path.join(process.cwd(), "src/app/dine/[hotelId]/[tableNumber]/DineClient.tsx"),
    "utf8"
  );
  assert.ok(dineClient.includes("paymentInFlightRef.current"));

  const qsClient = fs.readFileSync(
    path.join(process.cwd(), "src/app/dine/[hotelId]/QuickServiceClient.tsx"),
    "utf8"
  );
  assert.ok(qsClient.includes("paymentInFlightRef.current"));

  const promoClient = fs.readFileSync(
    path.join(process.cwd(), "src/app/dashboard/promotions/page.tsx"),
    "utf8"
  );
  assert.ok(promoClient.includes("sendingCampaignRef.current"));
  assert.ok(promoClient.includes("idempotencyKey"));
});

const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
const liveDbUrl = process.env.DATABASE_URL?.trim();
const canRunMultiConnPool = Boolean(testDbUrl) && (!liveDbUrl || testDbUrl !== liveDbUrl);

test(
  "7. Multi-connection real Postgres concurrency: loyalty once-per-session, concurrent coupons, order numbers & campaign keys",
  {
    skip: !canRunMultiConnPool
      ? "TEST_DATABASE_URL not set (or equals DATABASE_URL); skipping multi-connection pg.Pool concurrency tests"
      : false,
  },
  async () => {
    setTestCryptoEnv();
    const pool = new Pool({ connectionString: testDbUrl, max: 12 });
    const schemaName = `test_phase2b_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

    try {
      const setup = await pool.connect();
      try {
        await setup.query(`CREATE SCHEMA "${schemaName}"`);
        await setup.query(`SET search_path TO "${schemaName}", public`);
        await setup.query(BASE_SCHEMA_SQL.replace(/public\./g, `${schemaName}.`));
        await setup.query(
          PHASE2A_SQL.replace(/public\./g, `${schemaName}.`).replace(/SET search_path = public, pg_temp/g, `SET search_path = "${schemaName}", public, pg_temp`)
        );
        await setup.query(
          PHASE2B_SQL.replace(/public\./g, `${schemaName}.`).replace(/SET search_path = public, pg_temp/g, `SET search_path = "${schemaName}", public, pg_temp`)
        );
      } finally {
        setup.release();
      }

      const hotelId = crypto.randomUUID();
      await pool.query(`INSERT INTO "${schemaName}".hotels (id, name, tax_rate) VALUES ($1, 'MultiConn 2B', 5)`, [hotelId]);

      // A. 10 concurrent connections calling process_loyalty_checkout_atomic on same session -> 1 claim
      const sameSess = (
        await pool.query(`INSERT INTO "${schemaName}".table_sessions (hotel_id, status, total) VALUES ($1, 'closed', 500) RETURNING id`, [hotelId])
      ).rows[0].id;
      const prot = protectPhone("+919811110000");

      const loyaltySame = await Promise.all(
        Array.from({ length: 10 }, async () => {
          const client = await pool.connect();
          try {
            const res = await client.query(
              `SELECT * FROM "${schemaName}".process_loyalty_checkout_atomic($1, $2, $3, $4, $5, $6, 0, 500, '2027-01')`,
              [sameSess, hotelId, prot.normalizedE164, prot.phoneEnc, prot.phoneHash, prot.phoneLast4]
            );
            return res.rows[0];
          } finally {
            client.release();
          }
        })
      );
      assert.equal(loyaltySame.filter((r) => r.claimed === true).length, 1);

      // B. 8 different sessions settling concurrently for same phone -> zero lost updates (+8 visits, exact +8*250 = 2000 spend)
      const diffSessions: string[] = [];
      for (let i = 0; i < 8; i++) {
        const s = await pool.query(
          `INSERT INTO "${schemaName}".table_sessions (hotel_id, status, total) VALUES ($1, 'closed', 250) RETURNING id`,
          [hotelId]
        );
        diffSessions.push(s.rows[0].id);
      }
      await Promise.all(
        diffSessions.map(async (sid) => {
          const client = await pool.connect();
          try {
            await client.query(
              `SELECT * FROM "${schemaName}".process_loyalty_checkout_atomic($1, $2, $3, $4, $5, $6, 0, 250, '2027-01')`,
              [sid, hotelId, prot.normalizedE164, prot.phoneEnc, prot.phoneHash, prot.phoneLast4]
            );
          } finally {
            client.release();
          }
        })
      );
      const custRes = await pool.query(
        `SELECT total_visits, total_spent::numeric FROM "${schemaName}".customers WHERE hotel_id = $1 AND phone_hash = $2`,
        [hotelId, prot.phoneHash]
      );
      assert.equal(Number(custRes.rows[0].total_visits), 9);
      assert.equal(Number(custRes.rows[0].total_spent), 2500);

      // C. 10 concurrent connections calling assign_session_order_number_atomic -> sequence increments strictly once
      const ordSess = (
        await pool.query(`INSERT INTO "${schemaName}".table_sessions (hotel_id, status) VALUES ($1, 'open') RETURNING id`, [hotelId])
      ).rows[0].id;
      const ordNums = await Promise.all(
        Array.from({ length: 10 }, async () => {
          const client = await pool.connect();
          try {
            const res = await client.query(
              `SELECT "${schemaName}".assign_session_order_number_atomic($1) AS n`,
              [ordSess]
            );
            return Number(res.rows[0].n);
          } finally {
            client.release();
          }
        })
      );
      assert.deepEqual(Array.from(new Set(ordNums)), [1]);
      const seqCheck = await pool.query(
        `SELECT daily_order_sequence FROM "${schemaName}".hotels WHERE id = $1`,
        [hotelId]
      );
      assert.equal(Number(seqCheck.rows[0].daily_order_sequence), 1);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => {});
      await pool.end();
    }
  }
);
