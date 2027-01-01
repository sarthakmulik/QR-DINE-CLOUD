import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { runPhoneCryptoBackfill } from "../phone-backfill";
import { protectPhone } from "../phone-crypto";

const PHASE1_SQL = readFileSync(
  path.join(
    process.cwd(),
    "supabase/migrations/20261231_customers_phase1_crypto_and_privacy.sql"
  ),
  "utf8"
);
const PHASE1_ROLLBACK_SQL = readFileSync(
  path.join(
    process.cwd(),
    "supabase/migrations/20261231_customers_phase1_crypto_and_privacy_rollback.sql"
  ),
  "utf8"
);

function setTestCryptoEnv() {
  process.env.PHONE_ENCRYPTION_SECRET =
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.PHONE_HASH_SECRET =
    "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
}

async function createIsolatedPostgresWithPhase1() {
  const db = new PGlite();

  await db.exec(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $$;

    CREATE TABLE public.hotels (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL
    );

    CREATE TABLE public.table_sessions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'open',
      order_number INTEGER,
      subtotal NUMERIC(10,2) DEFAULT 0,
      tax_amount NUMERIC(10,2) DEFAULT 0,
      total NUMERIC(10,2) DEFAULT 0,
      customer_phone TEXT,
      closed_at TIMESTAMPTZ
    );

    CREATE TABLE public.customers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
      phone TEXT NOT NULL,
      name TEXT,
      cycle_visits INTEGER NOT NULL DEFAULT 0,
      monthly_visits INTEGER NOT NULL DEFAULT 0,
      current_month TEXT,
      total_visits INTEGER NOT NULL DEFAULT 0,
      total_spent NUMERIC(10,2) NOT NULL DEFAULT 0,
      last_visit_date TIMESTAMPTZ DEFAULT NOW(),
      whatsapp_opt_in BOOLEAN NOT NULL DEFAULT false,
      whatsapp_opt_in_at TIMESTAMPTZ,
      whatsapp_opt_in_source TEXT,
      whatsapp_opt_out BOOLEAN NOT NULL DEFAULT false,
      whatsapp_opt_out_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (hotel_id, phone)
    );

    CREATE TABLE public.customers_pre_phase4_backup (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      hotel_id UUID NOT NULL,
      phone TEXT NOT NULL,
      name TEXT
    );

    CREATE TABLE public.whatsapp_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      hotel_id UUID
    );

    CREATE TABLE public.whatsapp_outbox (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      hotel_id UUID REFERENCES public.hotels(id) ON DELETE SET NULL,
      session_id UUID REFERENCES public.table_sessions(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      recipient_phone_enc TEXT,
      last_error TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE public.whatsapp_unsubscribe_links (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      token TEXT NOT NULL UNIQUE,
      hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
      hotel_name_snapshot TEXT NOT NULL,
      normalized_phone TEXT NOT NULL,
      last_used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (hotel_id, normalized_phone)
    );

    CREATE TABLE public.whatsapp_promotions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
      title TEXT NOT NULL
    );

    CREATE TABLE public.whatsapp_promotion_recipients (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      promotion_id UUID NOT NULL REFERENCES public.whatsapp_promotions(id) ON DELETE CASCADE,
      hotel_id UUID REFERENCES public.hotels(id) ON DELETE SET NULL,
      customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
      normalized_phone TEXT NOT NULL,
      customer_name TEXT,
      unsubscribe_link_id UUID REFERENCES public.whatsapp_unsubscribe_links(id) ON DELETE SET NULL,
      outbox_id UUID REFERENCES public.whatsapp_outbox(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'queued', 'accepted', 'failed', 'skipped_opt_out', 'skipped_weekly_cap')),
      skip_reason TEXT,
      sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (promotion_id, normalized_phone)
    );

    CREATE OR REPLACE FUNCTION public.normalize_phone_e164(p_raw TEXT)
    RETURNS TEXT
    LANGUAGE plpgsql
    IMMUTABLE
    SET search_path = public, pg_temp
    AS $$
    DECLARE
      v_cleaned TEXT;
      v_has_plus BOOLEAN;
      v_digits TEXT;
    BEGIN
      v_cleaned := regexp_replace(COALESCE(p_raw, ''), '[^0-9+]', '', 'g');
      v_has_plus := (LEFT(v_cleaned, 1) = '+');
      IF v_has_plus THEN
        v_digits := regexp_replace(SUBSTRING(v_cleaned FROM 2), '[^0-9]', '', 'g');
      ELSE
        v_digits := regexp_replace(regexp_replace(v_cleaned, '[^0-9]', '', 'g'), '^0+', '');
      END IF;
      IF length(v_digits) < 10 OR length(v_digits) > 15 THEN
        RETURN NULL;
      END IF;
      IF NOT v_has_plus AND length(v_digits) = 10 THEN
        RETURN '+91' || v_digits;
      END IF;
      RETURN '+' || v_digits;
    END;
    $$;
  `);

  await db.exec(PHASE1_SQL);
  return db;
}

test("Real Postgres DB: erase_customer_everywhere handles 2 hotels, unbackfilled rows, backup table, permanent tombstones & open-order close trigger", async () => {
  setTestCryptoEnv();
  const db = await createIsolatedPostgresWithPhase1();

  const targetPhone = protectPhone("+919876543210")!;
  const otherPhone = protectPhone("+919111122222")!;

  const hotelA = "11111111-1111-4111-8111-111111111111";
  const hotelB = "22222222-2222-4222-8222-222222222222";
  const custAId = "aaaa1111-1111-4111-8111-111111111111";
  const custBId = "bbbb1111-1111-4111-8111-111111111111";
  const unrelatedCustId = "cccc1111-1111-4111-8111-111111111111";
  const closedSessId = "dddd1111-1111-4111-8111-111111111111";
  const openSessId = "eeee1111-1111-4111-8111-111111111111";
  const openCancelSessId = "ffff1111-1111-4111-8111-111111111111";
  const promoId = "99991111-1111-4111-8111-111111111111";
  const unsubId = "88881111-1111-4111-8111-111111111111";
  const outboxPromoId = "77771111-1111-4111-8111-111111111111";
  const outboxOpenBillId = "66661111-1111-4111-8111-111111111111";
  const ticketId = "55551111-1111-4111-8111-111111111111";

  await db.query(`INSERT INTO public.hotels (id, name) VALUES ($1, 'Hotel Alpha'), ($2, 'Hotel Beta')`, [
    hotelA,
    hotelB,
  ]);

  // Hotel A: backfilled row; Hotel B: UNBACKFILLED row (phone_hash IS NULL, leading zero format); plus unrelated diner
  await db.query(
    `INSERT INTO public.customers (id, hotel_id, phone, phone_enc, phone_hash, phone_last4, name, total_visits, total_spent, whatsapp_opt_in)
     VALUES ($1, $2, $3, $4, $5, $6, 'Target Diner A', 4, 1200, true)`,
    [custAId, hotelA, targetPhone.normalizedE164, targetPhone.phoneEnc, targetPhone.phoneHash, targetPhone.phoneLast4]
  );
  await db.query(
    `INSERT INTO public.customers (id, hotel_id, phone, phone_hash, name, total_visits, total_spent, whatsapp_opt_in)
     VALUES ($1, $2, '09876543210', NULL, 'Target Diner B Unbackfilled', 2, 500, true)`,
    [custBId, hotelB]
  );
  await db.query(
    `INSERT INTO public.customers (id, hotel_id, phone, phone_enc, phone_hash, phone_last4, name, total_visits, total_spent)
     VALUES ($1, $2, $3, $4, $5, $6, 'Other Guest', 3, 900)`,
    [unrelatedCustId, hotelB, otherPhone.normalizedE164, otherPhone.phoneEnc, otherPhone.phoneHash, otherPhone.phoneLast4]
  );

  // Backup table entries (legacy pre-Phase 4)
  await db.query(
    `INSERT INTO public.customers_pre_phase4_backup (hotel_id, phone, name)
     VALUES ($1, '+91 98765 43210', 'Backup Target'), ($2, $3, 'Backup Other')`,
    [hotelA, hotelB, otherPhone.normalizedE164]
  );

  // Unsubscribe link (unbackfilled), promo recipient, pending promo outbox, and open ticket
  await db.query(
    `INSERT INTO public.whatsapp_unsubscribe_links (id, token, hotel_id, hotel_name_snapshot, normalized_phone, phone_hash)
     VALUES ($1, 'tok_target_1234567890abcdef', $2, 'Hotel Beta', '09876543210', NULL)`,
    [unsubId, hotelB]
  );
  await db.query(`INSERT INTO public.whatsapp_promotions (id, hotel_id, title) VALUES ($1, $2, 'Promo 1')`, [
    promoId,
    hotelA,
  ]);
  await db.query(
    `INSERT INTO public.whatsapp_outbox (id, hotel_id, session_id, status, recipient_phone_enc)
     VALUES ($1, $2, NULL, 'pending', 'enc:v1:abc')`,
    [outboxPromoId, hotelA]
  );
  await db.query(
    `INSERT INTO public.whatsapp_promotion_recipients (promotion_id, hotel_id, customer_id, normalized_phone, phone_hash, customer_name, outbox_id, status)
     VALUES ($1, $2, $3, '9876543210', NULL, 'Target Diner B', $4, 'pending')`,
    [promoId, hotelB, custBId, outboxPromoId]
  );

  // Closed session (accounting kept, phone wiped immediately), Open session (kept until close), and Cancelled-later open session
  await db.query(
    `INSERT INTO public.table_sessions (id, hotel_id, status, order_number, subtotal, tax_amount, total, customer_phone, customer_phone_hash, closed_at)
     VALUES
       ($1, $2, 'closed', 101, 500, 25, 525, $3, $4, NOW()),
       ($5, $6, 'open', 102, 300, 15, 315, '09876543210', NULL, NULL),
       ($7, $2, 'payment_pending', 103, 200, 10, 210, $3, $4, NULL)`,
    [closedSessId, hotelA, targetPhone.normalizedE164, targetPhone.phoneHash, openSessId, hotelB, openCancelSessId]
  );
  await db.query(
    `INSERT INTO public.whatsapp_outbox (id, hotel_id, session_id, status, recipient_phone_enc)
     VALUES ($1, $2, $3, 'pending', 'enc:v1:openbill')`,
    [outboxOpenBillId, hotelB, openSessId]
  );

  await db.query(
    `INSERT INTO public.customer_erasure_requests (id, ticket_ref, phone_hash, phone_enc, phone_last4, status)
     VALUES ($1, 'REQ-TEST1234', $2, $3, $4, 'open')`,
    [ticketId, targetPhone.phoneHash, targetPhone.phoneEnc, targetPhone.phoneLast4]
  );

  // Execute erase_customer_everywhere
  const eraseRes = await db.query<{ erase_customer_everywhere: any }>(
    `SELECT public.erase_customer_everywhere($1, $2, $3, $4, $5, $6)`,
    [
      targetPhone.phoneHash,
      targetPhone.normalizedE164,
      "ER-TEST0001",
      "whatsapp_otp",
      "Customer self-service OTP erasure",
      null,
    ]
  );
  const counts = eraseRes.rows[0].erase_customer_everywhere;
  assert.equal(counts.customersAnonymized, 2);
  assert.equal(counts.backupRowsDeleted, 1);
  assert.equal(counts.closedSessionsScrubbed, 1);
  assert.equal(counts.openSessionsFlagged, 2);

  // Assert both Hotel A and unbackfilled Hotel B rows anonymized, while Other Guest untouched
  const custRows = await db.query<{ id: string; phone: string | null; phone_hash: string | null; deleted_at: any; whatsapp_opt_out: boolean }>(
    `SELECT id, phone, phone_hash, deleted_at, whatsapp_opt_out FROM public.customers ORDER BY id ASC`
  );
  const rowA = custRows.rows.find((r) => r.id === custAId)!;
  const rowB = custRows.rows.find((r) => r.id === custBId)!;
  const rowOther = custRows.rows.find((r) => r.id === unrelatedCustId)!;
  assert.equal(rowA.phone, null);
  assert.equal(rowA.phone_hash, null);
  assert.ok(rowA.deleted_at);
  assert.equal(rowB.phone, null);
  assert.ok(rowB.deleted_at);
  assert.equal(rowOther.phone, otherPhone.normalizedE164);
  assert.equal(rowOther.deleted_at, null);

  // Assert backup cleaned for target only
  const backupRem = await db.query<{ phone: string }>(`SELECT phone FROM public.customers_pre_phase4_backup`);
  assert.equal(backupRem.rows.length, 1);
  assert.equal(backupRem.rows[0].phone, otherPhone.normalizedE164);

  // Assert permanent tombstones (both hotel A & hotel B, network, global_erasure, and NO expires_at column)
  const tombCols = await db.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'customer_opt_out_tombstones'`
  );
  assert.equal(tombCols.rows.some((c) => c.column_name === "expires_at"), false);
  const tombs = await db.query<{ scope: string; hotel_id: string | null }>(
    `SELECT scope, hotel_id FROM public.customer_opt_out_tombstones WHERE phone_hash = $1`,
    [targetPhone.phoneHash]
  );
  assert.ok(tombs.rows.some((t) => t.scope === "hotel" && t.hotel_id === hotelA));
  assert.ok(tombs.rows.some((t) => t.scope === "hotel" && t.hotel_id === hotelB));
  assert.ok(tombs.rows.some((t) => t.scope === "network"));
  assert.ok(tombs.rows.some((t) => t.scope === "global_erasure"));

  // Assert closed session scrubbed immediately with GST totals kept
  const closedSess = await db.query<{ customer_phone: string | null; customer_phone_hash: string | null; total: string }>(
    `SELECT customer_phone, customer_phone_hash, total FROM public.table_sessions WHERE id = $1`,
    [closedSessId]
  );
  assert.equal(closedSess.rows[0].customer_phone, null);
  assert.equal(closedSess.rows[0].customer_phone_hash, null);
  assert.equal(Number(closedSess.rows[0].total), 525);

  // Assert open sessions STILL retain customer_phone while open & are flagged
  const openBeforeClose = await db.query<{ customer_phone: string | null; erase_phone_on_close: boolean }>(
    `SELECT customer_phone, erase_phone_on_close FROM public.table_sessions WHERE id = $1`,
    [openSessId]
  );
  assert.equal(openBeforeClose.rows[0].customer_phone, "09876543210");
  assert.equal(openBeforeClose.rows[0].erase_phone_on_close, true);

  // Now close openSessId & cancel openCancelSessId -> trigger MUST clear phone fields while keeping total
  await db.query(
    `UPDATE public.table_sessions SET status = 'closed', closed_at = NOW() WHERE id = $1`,
    [openSessId]
  );
  await db.query(
    `UPDATE public.table_sessions SET status = 'cancelled' WHERE id = $1`,
    [openCancelSessId]
  );

  const openAfterClose = await db.query<{ customer_phone: string | null; customer_phone_hash: string | null; erase_phone_on_close: boolean; total: string }>(
    `SELECT customer_phone, customer_phone_hash, erase_phone_on_close, total FROM public.table_sessions WHERE id IN ($1, $2)`,
    [openSessId, openCancelSessId]
  );
  for (const s of openAfterClose.rows) {
    assert.equal(s.customer_phone, null);
    assert.equal(s.customer_phone_hash, null);
    assert.equal(s.erase_phone_on_close, false);
  }

  // Open erasure ticket wiped & resolved
  const ticketRes = await db.query<{ status: string; phone_enc: string | null; phone_last4: string | null }>(
    `SELECT status, phone_enc, phone_last4 FROM public.customer_erasure_requests WHERE id = $1`,
    [ticketId]
  );
  assert.equal(ticketRes.rows[0].status, "verified_erased");
  assert.equal(ticketRes.rows[0].phone_enc, null);
  assert.equal(ticketRes.rows[0].phone_last4, null);

  await db.close();
});

test("Real Postgres DB: backfill script merges colliding duplicate phone formats without unique index errors", async () => {
  setTestCryptoEnv();
  const db = await createIsolatedPostgresWithPhase1();
  const hotelA = "11111111-1111-4111-8111-111111111111";
  const promoId = "99991111-1111-4111-8111-111111111111";
  const cust1 = "11111111-0000-4000-8000-000000000001";
  const cust2 = "11111111-0000-4000-8000-000000000002";
  const link1 = "22222222-0000-4000-8000-000000000001";
  const link2 = "22222222-0000-4000-8000-000000000002";

  await db.query(`INSERT INTO public.hotels (id, name) VALUES ($1, 'Collision Cafe')`, [hotelA]);
  await db.query(
    `INSERT INTO public.customers (id, hotel_id, phone, name, total_visits, total_spent, whatsapp_opt_in, whatsapp_opt_out)
     VALUES
       ($1, $2, '09876543210', NULL, 2, 400, true, false),
       ($3, $2, '+919876543210', 'Asha', 3, 750, false, true)`,
    [cust1, hotelA, cust2]
  );

  await db.query(
    `INSERT INTO public.whatsapp_unsubscribe_links (id, token, hotel_id, hotel_name_snapshot, normalized_phone)
     VALUES
       ($1, 'tok_dup_1_abcdef123456', $2, 'Collision Cafe', '09876543210'),
       ($3, 'tok_dup_2_abcdef123456', $2, 'Collision Cafe', '+919876543210')`,
    [link1, hotelA, link2]
  );
  await db.query(`INSERT INTO public.whatsapp_promotions (id, hotel_id, title) VALUES ($1, $2, 'Dup Promo')`, [
    promoId,
    hotelA,
  ]);
  await db.query(
    `INSERT INTO public.whatsapp_promotion_recipients (promotion_id, hotel_id, customer_id, normalized_phone, unsubscribe_link_id, status)
     VALUES ($1, $2, $3, '+919876543210', $4, 'accepted')`,
    [promoId, hotelA, cust2, link2]
  );

  const adapter = {
    query: async <T = any>(sql: string, params: any[] = []) => {
      const res = await db.query(sql, params);
      return res.rows as T[];
    },
  };

  // Dry run reports collisions cleanly without mutating
  const dryStats = await runPhoneCryptoBackfill({ db: adapter, apply: false, batchSize: 100 });
  assert.equal(dryStats.customersScanned, 2);
  assert.equal(dryStats.customersUpdated, 1);
  assert.equal(dryStats.customersMerged, 1);
  assert.equal(dryStats.unsubLinksMerged, 1);

  // Apply cleanly without violating idx_customers_unique_active_hotel_hash
  const applyStats = await runPhoneCryptoBackfill({ db: adapter, apply: true, batchSize: 100 });
  assert.equal(applyStats.customersMerged, 1);
  assert.equal(applyStats.unsubLinksMerged, 1);
  assert.equal(applyStats.remainingNullCustomers, 0);
  assert.equal(applyStats.remainingNullUnsubLinks, 0);

  const finalCust = await db.query<{
    id: string;
    phone: string;
    phone_enc: string;
    phone_hash: string;
    name: string | null;
    total_visits: number;
    total_spent: string;
    whatsapp_opt_in: boolean;
    whatsapp_opt_out: boolean;
  }>(`SELECT id, phone, phone_enc, phone_hash, name, total_visits, total_spent, whatsapp_opt_in, whatsapp_opt_out FROM public.customers WHERE deleted_at IS NULL`);

  assert.equal(finalCust.rows.length, 1);
  assert.equal(finalCust.rows[0].phone, "+919876543210");
  assert.equal(finalCust.rows[0].name, "Asha");
  assert.equal(finalCust.rows[0].total_visits, 5);
  assert.equal(Number(finalCust.rows[0].total_spent), 1150);
  // Opt-out MUST win over opt-in
  assert.equal(finalCust.rows[0].whatsapp_opt_out, true);
  assert.equal(finalCust.rows[0].whatsapp_opt_in, false);

  // Promo recipient repointed cleanly
  const finalRec = await db.query<{ customer_id: string; unsubscribe_link_id: string }>(
    `SELECT customer_id, unsubscribe_link_id FROM public.whatsapp_promotion_recipients`
  );
  assert.equal(finalRec.rows[0].customer_id, finalCust.rows[0].id);
  const winningUnsub = await db.query<{ id: string }>(
    `SELECT id FROM public.whatsapp_unsubscribe_links WHERE phone_hash IS NOT NULL`
  );
  assert.equal(winningUnsub.rows.length, 1);
  assert.equal(finalRec.rows[0].unsubscribe_link_id, winningUnsub.rows[0].id);

  await db.close();
});

test("Real Postgres DB: Phase 1 rollback preserves tombstones/receipts/requests and retains dual-written phone, while RLS blocks anon/authenticated", async () => {
  setTestCryptoEnv();
  const db = await createIsolatedPostgresWithPhase1();
  const hotelA = "11111111-1111-4111-8111-111111111111";
  const dualPhone = protectPhone("+919811122233")!;

  await db.query(`INSERT INTO public.hotels (id, name) VALUES ($1, 'Rollback Diner')`, [hotelA]);
  await db.query(
    `INSERT INTO public.customers (hotel_id, phone, phone_enc, phone_hash, phone_last4)
     VALUES ($1, $2, $3, $4, $5)`,
    [hotelA, dualPhone.normalizedE164, dualPhone.phoneEnc, dualPhone.phoneHash, dualPhone.phoneLast4]
  );
  await db.query(
    `INSERT INTO public.customer_opt_out_tombstones (scope, hotel_id, phone_hash) VALUES ('hotel', $1, $2)`,
    [hotelA, dualPhone.phoneHash]
  );
  await db.query(
    `INSERT INTO public.customer_erasure_receipts (erasure_ref, channel) VALUES ('ER-KEEP', 'whatsapp_otp')`
  );
  await db.query(
    `INSERT INTO public.customer_erasure_requests (ticket_ref, phone_hash, phone_enc, phone_last4)
     VALUES ('REQ-KEEP', $1, $2, $3)`,
    [dualPhone.phoneHash, dualPhone.phoneEnc, dualPhone.phoneLast4]
  );

  // Verify RLS / privilege denials for anon and authenticated before rollback (separate transactions after each error)
  await db.exec("BEGIN;");
  await db.exec("SET LOCAL ROLE anon;");
  await assert.rejects(() => db.query(`SELECT * FROM public.customer_opt_out_tombstones`), /permission denied/i);
  await db.exec("ROLLBACK;");

  await db.exec("BEGIN;");
  await db.exec("SET LOCAL ROLE authenticated;");
  await assert.rejects(
    () =>
      db.query(`SELECT public.erase_customer_everywhere('abc', '+919811122233', 'ER-NO', 'whatsapp_otp')`),
    /permission denied/i
  );
  await db.exec("ROLLBACK;");

  // Run rollback SQL verbatim
  await db.exec(PHASE1_ROLLBACK_SQL);

  // Tombstones, receipts, and erasure requests MUST survive rollback
  const tombs = await db.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM public.customer_opt_out_tombstones`);
  const receipts = await db.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM public.customer_erasure_receipts`);
  const reqs = await db.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM public.customer_erasure_requests`);
  assert.equal(tombs.rows[0].cnt, "1");
  assert.equal(receipts.rows[0].cnt, "1");
  assert.equal(reqs.rows[0].cnt, "1");

  // Ephemeral challenge table removed
  const challengesExist = await db.query<{ reg: string | null }>(
    `SELECT to_regclass('public.customer_erasure_challenges')::text AS reg`
  );
  assert.equal(challengesExist.rows[0].reg, null);

  // Dual-written customer retains plaintext phone after phone_enc is dropped
  const custPhone = await db.query<{ phone: string }>(`SELECT phone FROM public.customers`);
  assert.equal(custPhone.rows[0].phone, dualPhone.normalizedE164);

  await db.close();
});
