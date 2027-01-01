import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import {
  createAndSubmitCustomOfferTemplate,
  refreshCustomOfferTemplateStatus,
  syncPendingCustomOfferTemplates,
  validateCustomOfferTemplateInput,
} from "../custom-offer-templates";
import { encryptWhatsappSecret } from "../whatsapp-crypto";
import {
  createWhatsappPromotionCampaign,
  processPromotionOutboxJob,
} from "../whatsapp-promotions";
import type { Hotel } from "../types";

const PHASE1_SQL = readFileSync(
  path.join(process.cwd(), "supabase/migrations/20261231_customers_phase1_crypto_and_privacy.sql"),
  "utf8"
);
const PHASE2_SQL = readFileSync(
  path.join(process.cwd(), "supabase/migrations/20270101_customers_phase2_import.sql"),
  "utf8"
);
const PHASE3_SQL = readFileSync(
  path.join(process.cwd(), "supabase/migrations/20270101_customers_phase3_custom_offers.sql"),
  "utf8"
);
const PHASE3_ROLLBACK_SQL = readFileSync(
  path.join(process.cwd(), "supabase/migrations/20270101_customers_phase3_custom_offers_rollback.sql"),
  "utf8"
);

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function withSecrets<T>(fn: () => Promise<T> | T): Promise<T> | T {
  const prevWa = process.env.WHATSAPP_KEY_ENCRYPTION_SECRET;
  const prevEnc = process.env.PHONE_ENCRYPTION_SECRET;
  const prevHash = process.env.PHONE_HASH_SECRET;
  process.env.WHATSAPP_KEY_ENCRYPTION_SECRET = TEST_SECRET;
  process.env.PHONE_ENCRYPTION_SECRET = TEST_SECRET;
  process.env.PHONE_HASH_SECRET =
    "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
  const restore = () => {
    if (prevWa === undefined) delete process.env.WHATSAPP_KEY_ENCRYPTION_SECRET;
    else process.env.WHATSAPP_KEY_ENCRYPTION_SECRET = prevWa;
    if (prevEnc === undefined) delete process.env.PHONE_ENCRYPTION_SECRET;
    else process.env.PHONE_ENCRYPTION_SECRET = prevEnc;
    if (prevHash === undefined) delete process.env.PHONE_HASH_SECRET;
    else process.env.PHONE_HASH_SECRET = prevHash;
  };
  try {
    const res = fn();
    if (res && typeof (res as Promise<any>).then === "function") {
      return (res as Promise<any>).finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test("Real Postgres DB: Phase 3 migration allows nullable coupon_code, blocks anon, and rollback preserves template history", async () => {
  const db = new PGlite();
  await db.exec(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $$;

    CREATE TABLE public.hotels (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT NOT NULL);
    CREATE TABLE public.table_sessions (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), hotel_id UUID NOT NULL, status TEXT NOT NULL DEFAULT 'open', customer_phone TEXT);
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
      whatsapp_opt_in BOOLEAN NOT NULL DEFAULT false,
      whatsapp_opt_in_at TIMESTAMPTZ,
      whatsapp_opt_in_source TEXT,
      whatsapp_opt_out BOOLEAN NOT NULL DEFAULT false,
      whatsapp_opt_out_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE public.whatsapp_outbox (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), hotel_id UUID, session_id UUID, status TEXT NOT NULL DEFAULT 'pending', recipient_phone_enc TEXT, last_error TEXT, updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE public.whatsapp_unsubscribe_links (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), token TEXT UNIQUE, hotel_id UUID NOT NULL, hotel_name_snapshot TEXT, normalized_phone TEXT NOT NULL);
    CREATE TABLE public.whatsapp_promotions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      hotel_id UUID REFERENCES public.hotels(id) ON DELETE SET NULL,
      hotel_name_snapshot TEXT NOT NULL,
      title TEXT NOT NULL,
      coupon_code TEXT NOT NULL,
      valid_until DATE NOT NULL,
      audience TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'scheduled',
      scheduled_for TIMESTAMPTZ NOT NULL,
      total_eligible INTEGER NOT NULL DEFAULT 0,
      total_queued INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE public.whatsapp_promotion_recipients (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), promotion_id UUID NOT NULL, hotel_id UUID, customer_id UUID, normalized_phone TEXT NOT NULL, customer_name TEXT, unsubscribe_link_id UUID, outbox_id UUID, status TEXT NOT NULL DEFAULT 'pending', skip_reason TEXT, sent_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE OR REPLACE FUNCTION public.normalize_phone_e164(p_raw TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$ SELECT p_raw; $$;
  `);

  await db.exec(PHASE1_SQL);
  await db.exec(PHASE2_SQL);
  await db.exec(PHASE3_SQL);

  const hotelId = "11111111-1111-4111-8111-111111111111";
  const userId = "22222222-2222-4222-8222-222222222222";
  const tplId = "33333333-3333-4333-8333-333333333333";

  await db.query(`INSERT INTO public.hotels (id, name) VALUES ($1, 'Saffron House')`, [hotelId]);
  await db.query(
    `INSERT INTO public.whatsapp_custom_offer_templates
      (id, hotel_id, created_by, title, message_text, discount_text, coupon_code, valid_until, compiled_body, meta_waba_id, meta_template_name, meta_status)
     VALUES ($1, $2, $3, 'Weekend Thali', 'Enjoy unlimited weekend special thali for lunch and dinner.', '20% OFF', NULL, '2027-01-31', 'Hi {{1}}...', 'waba-1', 'qrdine_offer_test1_v1', 'APPROVED')`,
    [tplId, hotelId, userId]
  );

  // Promotional campaign with NULL coupon_code MUST succeed after Phase 3 migration
  await db.query(
    `INSERT INTO public.whatsapp_promotions
      (hotel_id, hotel_name_snapshot, title, coupon_code, discount_text, custom_template_id, meta_template_name, valid_until, audience, scheduled_for)
     VALUES ($1, 'Saffron House', 'Weekend Thali', NULL, '20% OFF', $2, 'qrdine_offer_test1_v1', '2027-01-31', 'all_opted_in', NOW())`,
    [hotelId, tplId]
  );

  // anon blocked
  await db.exec("BEGIN;");
  await db.exec("SET LOCAL ROLE anon;");
  await assert.rejects(() => db.query(`SELECT * FROM public.whatsapp_custom_offer_templates`), /permission denied/i);
  await db.exec("ROLLBACK;");

  // Rollback MUST keep whatsapp_custom_offer_templates AND leave promotions with NULL coupon_code intact
  await db.exec(PHASE3_ROLLBACK_SQL);

  const hist = await db.query<{ title: string }>(
    `SELECT title FROM public.whatsapp_custom_offer_templates`
  );
  assert.equal(hist.rows.length, 1);
  assert.equal(hist.rows[0].title, "Weekend Thali");

  const promoRows = await db.query<{ title: string; coupon_code: string | null; discount_text: string }>(
    `SELECT title, coupon_code, discount_text FROM public.whatsapp_promotions`
  );
  assert.equal(promoRows.rows.length, 1);
  assert.equal(promoRows.rows[0].coupon_code, null);
  assert.equal(promoRows.rows[0].discount_text, "20% OFF");

  await db.close();
});

test("Pre-submit Meta validator enforces variable placement, wording density, HTTPS URL button & expiry", () => {
  const now = new Date("2027-01-01T08:00:00Z"); // 2027-01-01 13:30 IST
  const appUrl = "https://qr-dine-cloud.vercel.app";

  // Rejects leading variable
  assert.throws(
    () =>
      validateCustomOfferTemplateInput(
        {
          title: "Weekend Offer",
          messageText: "{{1}} enjoy fresh biryani and starters today at dinner!",
          discountText: "20% OFF",
          validUntil: "2027-01-10",
        },
        "Spice Villa",
        { appUrl, now }
      ),
    /start or end with a variable/i
  );

  // Rejects trailing variable
  assert.throws(
    () =>
      validateCustomOfferTemplateInput(
        {
          title: "Weekend Offer",
          messageText: "Enjoy fresh biryani and starters with dinner today {{1}}",
          discountText: "20% OFF",
          validUntil: "2027-01-10",
        },
        "Spice Villa",
        { appUrl, now }
      ),
    /start or end with a variable/i
  );

  // Rejects markdown directly wrapping variable
  assert.throws(
    () =>
      validateCustomOfferTemplateInput(
        {
          title: "Weekend Offer",
          messageText: "Hello *{{1}}*, enjoy fresh biryani with family dinner tonight!",
          discountText: "20% OFF",
          validUntil: "2027-01-10",
        },
        "Spice Villa",
        { appUrl, now }
      ),
    /bold\/italic formatting/i
  );

  // Rejects non-sequential / unsupported variables
  assert.throws(
    () =>
      validateCustomOfferTemplateInput(
        {
          title: "Weekend Offer",
          messageText: "Hello {{2}}, enjoy fresh biryani with family dinner tonight!",
          discountText: "20% OFF",
          validUntil: "2027-01-10",
        },
        "Spice Villa",
        { appUrl, now }
      ),
    /sequentially/i
  );

  // Rejects URL pasted in wording
  assert.throws(
    () =>
      validateCustomOfferTemplateInput(
        {
          title: "Weekend Offer",
          messageText: "Order fresh dinner tonight at https://evil.example/claim for free dessert",
          discountText: "20% OFF",
          validUntil: "2027-01-10",
        },
        "Spice Villa",
        { appUrl, now }
      ),
    /Unsubscribe link/i
  );

  // Rejects past expiry in IST
  assert.throws(
    () =>
      validateCustomOfferTemplateInput(
        {
          title: "Weekend Offer",
          messageText: "Come enjoy fresh dinner specials with friends tonight at our dining hall!",
          discountText: "20% OFF",
          validUntil: "2026-12-31",
        },
        "Spice Villa",
        { appUrl, now }
      ),
    /past/i
  );

  // Rejects localhost APP_URL for Meta button
  assert.throws(
    () =>
      validateCustomOfferTemplateInput(
        {
          title: "Weekend Offer",
          messageText: "Come enjoy fresh dinner specials with friends tonight at our dining hall!",
          discountText: "20% OFF",
          validUntil: "2027-01-10",
        },
        "Spice Villa",
        { appUrl: "http://localhost:3000", now }
      ),
    /HTTPS APP_URL/i
  );

  // Valid wording compiles with Unsubscribe button template
  const ok = validateCustomOfferTemplateInput(
    {
      title: "Weekend Offer",
      messageText: "Come enjoy fresh biryani and warm hospitality with your family tonight!",
      discountText: "Flat Rs 150 OFF",
      couponCode: "SPICE150",
      validUntil: "2027-01-10",
    },
    "Spice Villa",
    { appUrl, now }
  );
  assert.ok(ok.compiledBody.includes("Hi {{1}}, Spice Villa"));
  assert.ok(ok.compiledBody.includes("Flat Rs 150 OFF"));
  assert.ok(ok.compiledBody.includes("SPICE150"));
  assert.equal(ok.unsubscribeUrlTemplate, "https://qr-dine-cloud.vercel.app/unsubscribe/{{1}}");
});

test("Mode A custom offers enforce 10/month cap, timeout check-by-name deduplication, Refresh/Worker sync, expiry & WABA guards (no webhook, no fallback)", async () => {
  // Confirm API routes require owner-only access
  for (const rel of [
    "src/app/api/hotel/whatsapp/custom-offers/route.ts",
    "src/app/api/hotel/whatsapp/custom-offers/[id]/refresh/route.ts",
  ]) {
    const src = readFileSync(path.join(process.cwd(), rel), "utf8");
    assert.equal(src.includes("requireHotelOwner"), true);
    assert.equal(src.includes("requireHotelAccess"), false);
  }
  // Confirm meta-webhook was NOT altered for custom templates
  const webhookSrc = readFileSync(path.join(process.cwd(), "src/lib/meta-webhook.ts"), "utf8");
  assert.equal(webhookSrc.includes("message_template_status_update"), false);

  await withSecrets(async () => {
    const hotelModeB = {
      id: "hotel-b",
      name: "Shared Hotel",
      plan: "elite",
      whatsapp_provider_type: "platform",
      whatsapp_connection_status: "connected",
    } as Hotel;

    const hotelModeA = {
      id: "hotel-a",
      name: "Royal Curry",
      plan: "elite",
      whatsapp_provider_type: "custom",
      whatsapp_waba_id: "waba-100",
      whatsapp_phone_number_id: "pnid-100",
      whatsapp_access_token_enc: encryptWhatsappSecret("EAAG_OWNER_SECRET"),
      whatsapp_connection_status: "connected",
      whatsapp_promotions_enabled: true,
      whatsapp_paused: false,
    } as unknown as Hotel;

    const customTemplates: any[] = [];
    const promotions: any[] = [];
    const recipients: any[] = [];
    const outbox: any[] = [];
    const unsubLinks: any[] = [];
    const logs: any[] = [];
    const customers: any[] = [
      {
        id: "cust-1",
        hotel_id: "hotel-a",
        phone: "+919876543210",
        name: "Asha",
        total_visits: 3,
        last_visit_date: "2027-01-01T08:00:00Z",
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        deleted_at: null,
      },
    ];

    let featureEnabled = true;
    let fakeIstHour = 13; // inside 10-20 IST
    let seq = 1;
    let currentNow = new Date("2027-01-01T08:00:00Z"); // 2027-01-01 13:30 IST

    const sb: any = {
      rpc: async (name: string, args: any) => {
        if (name === "mark_whatsapp_outbox_dispatch_started") {
          const j = outbox.find((x) => x.id === args.p_outbox_id);
          if (j) j.dispatch_started_at = currentNow.toISOString();
          return { data: true, error: null };
        }
        if (name === "claim_promotion_weekly_slot") {
          const rec = recipients.find((r) => r.id === args.p_recipient_id);
          if (fakeIstHour < 10 || fakeIstHour >= 20) {
            const nextAt = new Date(currentNow.getTime() + 12 * 3600_000).toISOString();
            return { data: [{ allowed: false, skip_reason: "rescheduled_quiet_hours", reschedule_at: nextAt }] };
          }
          rec.status = "queued";
          rec.sent_at = currentNow.toISOString();
          return { data: [{ allowed: true, skip_reason: null }] };
        }
        return { data: null, error: null };
      },
      from(table: string) {
        const filters: Array<(r: any) => boolean> = [];
        let headMode = false;
        let isCount = false;
        let pendingUpdate: any = null;
        const extraTables: Record<string, any[]> = (sb.__extra ||= {});

        const pool = () => {
          if (table === "hotels") return [hotelModeA, hotelModeB];
          if (table === "whatsapp_custom_offer_templates") return customTemplates;
          if (table === "whatsapp_promotions") return promotions;
          if (table === "whatsapp_promotion_recipients") return recipients;
          if (table === "whatsapp_outbox") return outbox;
          if (table === "whatsapp_unsubscribe_links") return unsubLinks;
          if (table === "customers") return customers;
          if (table === "whatsapp_logs") return logs;
          return (extraTables[table] ||= []);
        };

        const chain: any = {
          select(_c?: string, opts?: { count?: string; head?: boolean }) {
            headMode = Boolean(opts?.head);
            isCount = opts?.count === "exact";
            return chain;
          },
          eq(k: string, v: any) { filters.push((r) => r[k] === v); return chain; },
          neq(k: string, v: any) { filters.push((r) => r[k] !== v); return chain; },
          in(k: string, vals: any[]) { filters.push((r) => vals.includes(r[k])); return chain; },
          gte(k: string, v: any) { filters.push((r) => String(r[k] || "") >= String(v)); return chain; },
          gt(k: string, v: any) { filters.push((r) => String(r[k] || "") > String(v)); return chain; },
          lte(k: string, v: any) { filters.push((r) => String(r[k] || "") <= String(v)); return chain; },
          lt(k: string, v: any) { filters.push((r) => String(r[k] || "") < String(v)); return chain; },
          is(k: string, v: any) { filters.push((r) => (r[k] ?? null) === v); return chain; },
          not(k: string, op: string, v: any) {
            if (op === "is" && v === null) filters.push((r) => r[k] !== null && r[k] !== undefined);
            return chain;
          },
          or() { return chain; },
          order() { return chain; },
          limit() { return chain; },
          maybeSingle: async () => {
            if (table === "platform_settings") {
              return { data: { whatsapp_promotions_feature_enabled: featureEnabled }, error: null };
            }
            const found = pool().filter((r) => filters.every((f) => f(r)));
            if (pendingUpdate) {
              for (const r of found) Object.assign(r, pendingUpdate);
            }
            return { data: found[0] ?? null, error: null };
          },
          single: async () => {
            const found = pool().filter((r) => filters.every((f) => f(r)));
            if (pendingUpdate) {
              for (const r of found) Object.assign(r, pendingUpdate);
            }
            return { data: found[0] ?? null, error: null };
          },
          insert(payload: any) {
            const row = { created_at: currentNow.toISOString(), updated_at: currentNow.toISOString(), id: payload.id || `id-${seq++}`, ...payload };
            pool().push(row);
            return {
              select: () => ({
                single: async () => ({ data: row, error: null }),
                maybeSingle: async () => ({ data: row, error: null }),
              }),
            };
          },
          update(patch: Record<string, any>) {
            pendingUpdate = patch;
            return chain;
          },
          then(resolve: any) {
            if (pendingUpdate) {
              const matched = pool().filter((r) => filters.every((f) => f(r)));
              for (const r of matched) Object.assign(r, pendingUpdate);
              return Promise.resolve({ data: matched, error: null }).then(resolve);
            }
            const matched = pool().filter((r) => filters.every((f) => f(r)));
            return Promise.resolve({
              data: headMode ? null : matched,
              count: isCount ? matched.length : undefined,
              error: null,
            }).then(resolve);
          },
        };
        return chain;
      },
    };

    const appUrl = "https://qr-dine-cloud.vercel.app";

    // 1. Mode B hotel cannot create custom templates
    await assert.rejects(
      () =>
        createAndSubmitCustomOfferTemplate(
          sb,
          {
            hotelId: "hotel-b",
            userId: "u-b",
            title: "Lunch Special",
            messageText: "Enjoy fresh lunch thali combos at great value all week!",
            discountText: "15% OFF",
            validUntil: "2027-01-10",
          },
          { appUrl, nowDate: () => currentNow }
        ),
      /own WhatsApp/i
    );

    // 2. Timeout during POST triggers immediate GET by name & adopts created template WITHOUT duplicating
    let postCalls = 0;
    let getByNameCalls = 0;
    let metaCreatedName = "";
    let metaLookupStatus: "PENDING" | "APPROVED" | "REJECTED" = "PENDING";
    let metaRejectedReason: string | null = null;

    const timeoutThenFoundFetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && url.includes("/message_templates")) {
        postCalls++;
        const parsedBody = JSON.parse(String(init.body || "{}"));
        metaCreatedName = parsedBody.name;
        // Verify unsubscribe button always sent to Meta
        const btnComp = parsedBody.components.find((c: any) => c.type === "BUTTONS");
        assert.ok(btnComp?.buttons?.[0]?.url?.endsWith("/unsubscribe/{{1}}"));
        throw new Error("network timeout abort");
      }
      if (url.includes("/message_templates?name=")) {
        getByNameCalls++;
        // On the very first pre-check (before POST), return not found; AFTER POST timeout, return PENDING!
        if (postCalls === 0) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "meta-tpl-999",
                name: metaCreatedName,
                status: metaLookupStatus,
                language: "en",
                rejected_reason: metaRejectedReason,
              },
            ],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    }) as typeof fetch;

    const submitted = await createAndSubmitCustomOfferTemplate(
      sb,
      {
        hotelId: "hotel-a",
        userId: "u-a",
        title: "Chef Special",
        messageText: "Taste our seasonal tandoori platter crafted fresh for dinner tonight!",
        discountText: "20% OFF",
        validUntil: "2027-01-01",
      },
      { appUrl, nowDate: () => currentNow, fetchImpl: timeoutThenFoundFetch }
    );
    assert.equal(postCalls, 1);
    assert.equal(getByNameCalls, 2); // pre-check + post-timeout recovery lookup!
    assert.equal(submitted.template.meta_status, "PENDING");
    assert.equal(submitted.template.meta_template_id, "meta-tpl-999");

    // Cannot send while PENDING
    await assert.rejects(
      () =>
        createWhatsappPromotionCampaign(sb, {
          hotelId: "hotel-a",
          customTemplateId: submitted.template.id,
          audience: "all_opted_in",
        }, { nowDate: () => currentNow }),
      /APPROVED/i
    );

    // 3. Worker sync sees Meta rejected -> records rejection_reason
    metaLookupStatus = "REJECTED";
    metaRejectedReason = "PROMOTIONAL_POLICY";
    submitted.template.status_checked_at = null;
    await syncPendingCustomOfferTemplates(sb, {
      fetchImpl: timeoutThenFoundFetch,
      nowDate: () => currentNow,
    });
    assert.equal(submitted.template.meta_status, "REJECTED");
    assert.ok(submitted.template.meta_rejection_reason?.includes("PROMOTIONAL_POLICY"));

    // Owner Refresh Status sees APPROVED once Meta approves
    metaLookupStatus = "APPROVED";
    metaRejectedReason = null;
    const refreshed = await refreshCustomOfferTemplateStatus(
      sb,
      { hotelId: "hotel-a", templateId: submitted.template.id },
      { appUrl, nowDate: () => currentNow, fetchImpl: timeoutThenFoundFetch }
    );
    assert.equal(refreshed.meta_status, "APPROVED");

    // 4. Night-before send where validUntil == today (2027-01-01) and next 10:00 IST is tomorrow (2027-01-02) MUST block queueing
    const nightNow = new Date("2027-01-01T16:00:00Z"); // 21:30 IST
    await assert.rejects(
      () =>
        createWhatsappPromotionCampaign(
          sb,
          {
            hotelId: "hotel-a",
            customTemplateId: submitted.template.id,
            audience: "all_opted_in",
          },
          { nowDate: () => nightNow }
        ),
      /expires before/i
    );

    // 5. Queue cleanly during daytime 13:30 IST, then advance clock past valid_until before worker runs -> worker MUST skip without sending or using weekly slot
    const queued = await createWhatsappPromotionCampaign(
      sb,
      {
        hotelId: "hotel-a",
        customTemplateId: submitted.template.id,
        audience: "all_opted_in",
      },
      { nowDate: () => currentNow }
    );
    assert.equal(queued.queuedCount, 1);

    const nextMorningExpired = new Date("2027-01-02T04:30:00Z"); // 2027-01-02 10:00 IST (expired!)
    const expiredOutcome = await processPromotionOutboxJob(sb, outbox[0], {
      nowDate: () => nextMorningExpired,
    });
    assert.equal(expiredOutcome.status, "skipped");
    assert.ok(expiredOutcome.error?.toLowerCase().includes("expired"));
    assert.equal(logs.length, 0);

    // 6. Test different WABA skips WITHOUT falling back to qrdine_promo_offer_v1
    submitted.template.valid_until = "2027-01-15";
    const validQueue = await createWhatsappPromotionCampaign(
      sb,
      {
        hotelId: "hotel-a",
        customTemplateId: submitted.template.id,
        audience: "all_opted_in",
      },
      { nowDate: () => currentNow }
    );
    assert.equal(validQueue.queuedCount, 1);
    submitted.template.meta_waba_id = "waba-OLD-999";
    const wabaMismatchOutcome = await processPromotionOutboxJob(sb, outbox[1], {
      nowDate: () => currentNow,
    });
    assert.equal(wabaMismatchOutcome.status, "skipped");
    assert.ok(wabaMismatchOutcome.error?.includes("different WABA"));
    assert.equal(logs.length, 0);

    // 7. Restore matching WABA -> sends using custom meta_template_name & random unsubscribe token
    submitted.template.meta_waba_id = "waba-100";
    let sentTemplatePayload: any = null;
    const validQueue2 = await createWhatsappPromotionCampaign(
      sb,
      {
        hotelId: "hotel-a",
        customTemplateId: submitted.template.id,
        audience: "all_opted_in",
      },
      { nowDate: () => currentNow }
    );
    assert.equal(validQueue2.queuedCount, 1);

    const sendOutcome = await processPromotionOutboxJob(sb, outbox[2], {
      nowDate: () => currentNow,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        sentTemplatePayload = JSON.parse(String(init?.body || "{}"));
        return new Response(
          JSON.stringify({ messages: [{ id: "wamid.custom.1" }] }),
          { status: 200 }
        );
      }) as typeof fetch,
    });
    assert.equal(sendOutcome.status, "completed");
    assert.equal(sentTemplatePayload.template.name, submitted.template.meta_template_name);

    // 8. Monthly 10-template submission cap blocks 11th submission
    while (customTemplates.length < 10) {
      customTemplates.push({
        id: `extra-${customTemplates.length}`,
        hotel_id: "hotel-a",
        meta_template_name: `qrdine_offer_extra_${customTemplates.length}`,
        created_at: currentNow.toISOString(),
      });
    }
    await assert.rejects(
      () =>
        createAndSubmitCustomOfferTemplate(
          sb,
          {
            hotelId: "hotel-a",
            userId: "u-a",
            title: "Eleventh Offer",
            messageText: "Taste our seasonal tandoori platter crafted fresh for dinner tonight!",
            discountText: "10% OFF",
            validUntil: "2027-01-10",
          },
          { appUrl, nowDate: () => currentNow }
        ),
      /Monthly limit of 10/i
    );
  });
});
