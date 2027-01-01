import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  PlanFeatureError,
  getPlanLimitValue,
  isPlanFeatureEnabled,
  isPlanFeatureError,
  normalizeHotelPlan,
  requirePlanFeature,
  updateHotelPlanWithDowngrade,
} from "../plan-enforcement";
import {
  createAndSubmitCustomOfferTemplate,
  listHotelCustomOfferTemplates,
  refreshCustomOfferTemplateStatus,
} from "../custom-offer-templates";
import {
  createWhatsappPromotionCampaign,
  processPromotionOutboxJob,
} from "../whatsapp-promotions";
import { mapPublicHotel, type Hotel } from "../types";
import { loadDineTableState } from "../dine-session-loader";
import { encryptWhatsappSecret } from "../whatsapp-crypto";

function createPgliteSupabaseAdapter(db: PGlite) {
  return {
    async rpc(fnName: string, args: Record<string, any> = {}) {
      if (fnName === "mark_whatsapp_outbox_dispatch_started") {
        await db.query(
          `UPDATE public.whatsapp_outbox SET dispatch_started_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [args.p_outbox_id]
        );
        return { data: true, error: null };
      }
      if (fnName === "claim_promotion_weekly_slot") {
        const recRes = await db.query<any>(
          `SELECT * FROM public.whatsapp_promotion_recipients WHERE id = $1`,
          [args.p_recipient_id]
        );
        const rec = recRes.rows[0];
        if (!rec) return { data: [{ allowed: false, skip_reason: "not_found" }], error: null };
        await db.query(
          `UPDATE public.whatsapp_promotion_recipients SET status = 'queued', sent_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [rec.id]
        );
        return { data: [{ allowed: true, skip_reason: null }], error: null };
      }
      return { data: null, error: null };
    },
    from(table: string) {
      const state: {
        mode: "select" | "update" | "insert";
        columns: string;
        patch: Record<string, any> | null;
        rows: Record<string, any>[];
        where: Array<{ col: string; op: string; val: any }>;
        limitVal: number | null;
        orderCol: string | null;
        orderAsc: boolean;
        headCount: boolean;
      } = {
        mode: "select",
        columns: "*",
        patch: null,
        rows: [],
        where: [],
        limitVal: null,
        orderCol: null,
        orderAsc: true,
        headCount: false,
      };

      function buildWhere(startIdx = 1): { sql: string; params: any[] } {
        const clauses: string[] = [];
        const params: any[] = [];
        let idx = startIdx;
        for (const w of state.where) {
          if (w.op === "eq") {
            clauses.push(`${w.col} = $${idx++}`);
            params.push(w.val);
          } else if (w.op === "in") {
            const arr = Array.isArray(w.val) ? w.val : [];
            if (arr.length === 0) {
              clauses.push("FALSE");
            } else {
              const placeholders = arr.map(() => `$${idx++}`).join(", ");
              clauses.push(`${w.col} IN (${placeholders})`);
              params.push(...arr);
            }
          } else if (w.op === "is_null") {
            clauses.push(`${w.col} IS NULL`);
          } else if (w.op === "gte") {
            clauses.push(`${w.col} >= $${idx++}`);
            params.push(w.val);
          }
        }
        return {
          sql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
          params,
        };
      }

      async function execute(): Promise<{ data: any; count?: number; error: any }> {
        try {
          if (state.mode === "insert") {
            const insertedRows: any[] = [];
            for (const row of state.rows) {
              const cols = Object.keys(row);
              const vals = cols.map((c) => {
                const v = row[c];
                return v !== null && typeof v === "object" && !(v instanceof Date)
                  ? JSON.stringify(v)
                  : v;
              });
              const placeholders = cols.map((_, i) => `$${i + 1}`).join(", ");
              const res = await db.query(
                `INSERT INTO public.${table} (${cols.join(", ")}) VALUES (${placeholders}) RETURNING *`,
                vals
              );
              insertedRows.push(res.rows[0]);
            }
            return { data: insertedRows, error: null };
          }

          if (state.mode === "update" && state.patch) {
            const patchCols = Object.keys(state.patch);
            const sets = patchCols.map((c, i) => `${c} = $${i + 1}`).join(", ");
            const patchVals = patchCols.map((c) => {
              const v = state.patch![c];
              return v !== null && typeof v === "object" && !(v instanceof Date)
                ? JSON.stringify(v)
                : v;
            });
            const whereBuilt = buildWhere(patchCols.length + 1);
            const res = await db.query(
              `UPDATE public.${table} SET ${sets} ${whereBuilt.sql} RETURNING *`,
              [...patchVals, ...whereBuilt.params]
            );
            return { data: res.rows, error: null };
          }

          const whereBuilt = buildWhere(1);
          const orderSql = state.orderCol
            ? `ORDER BY ${state.orderCol} ${state.orderAsc ? "ASC" : "DESC"}`
            : "";
          const limitSql = state.limitVal ? `LIMIT ${state.limitVal}` : "";
          const res = await db.query(
            `SELECT * FROM public.${table} ${whereBuilt.sql} ${orderSql} ${limitSql}`,
            whereBuilt.params
          );
          if (state.headCount) {
            return { data: null, count: res.rows.length, error: null };
          }
          return { data: res.rows, error: null };
        } catch (err: any) {
          return { data: null, error: { message: err?.message || String(err) } };
        }
      }

      const chain: any = {
        select(cols = "*", opts?: { count?: string; head?: boolean }) {
          if (state.mode === "select") state.columns = cols;
          if (opts?.head) state.headCount = true;
          return chain;
        },
        insert(payload: any) {
          state.mode = "insert";
          state.rows = Array.isArray(payload) ? payload : [payload];
          return chain;
        },
        update(patch: Record<string, any>) {
          state.mode = "update";
          state.patch = patch;
          return chain;
        },
        eq(col: string, val: any) {
          state.where.push({ col, op: "eq", val });
          return chain;
        },
        in(col: string, val: any[]) {
          state.where.push({ col, op: "in", val });
          return chain;
        },
        is(col: string, val: any) {
          if (val === null) state.where.push({ col, op: "is_null", val: null });
          return chain;
        },
        gte(col: string, val: any) {
          state.where.push({ col, op: "gte", val });
          return chain;
        },
        or() {
          return chain;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          state.orderCol = col;
          state.orderAsc = opts?.ascending !== false;
          return chain;
        },
        limit(n: number) {
          state.limitVal = n;
          return chain;
        },
        async single() {
          const res = await execute();
          const row = Array.isArray(res.data) ? res.data[0] : null;
          return { data: row, error: row ? res.error : res.error || { message: "Not found" } };
        },
        async maybeSingle() {
          const res = await execute();
          const row = Array.isArray(res.data) ? res.data[0] ?? null : null;
          return { data: row, error: res.error };
        },
        then(resolve: any, reject: any) {
          return execute().then(resolve, reject);
        },
      };

      return chain;
    },
  };
}

test("Case-insensitive plan matrix matches plan-context limits and fails closed on unknown/broken plan lookup", async () => {
  assert.equal(normalizeHotelPlan("ELITE"), "elite");
  assert.equal(normalizeHotelPlan(" Pro "), "pro");
  assert.equal(normalizeHotelPlan("Basic"), "basic");
  assert.equal(normalizeHotelPlan("enterprise"), "unknown");
  assert.equal(normalizeHotelPlan(null), "unknown");

  // Basic/Pro features match plan-context.tsx exactly
  for (const proFeature of [
    "kds_access",
    "staff_management",
    "discount_coupons",
    "customer_feedback",
    "csv_export",
  ] as const) {
    assert.equal(isPlanFeatureEnabled("basic", proFeature), false);
    assert.equal(isPlanFeatureEnabled("PRO", proFeature), true);
    assert.equal(isPlanFeatureEnabled("Elite", proFeature), true);
    assert.equal(isPlanFeatureEnabled("unknown", proFeature), false);
  }

  for (const eliteFeature of [
    "whatsapp_offers",
    "customer_import",
    "advanced_analytics",
    "elite_whitelabel",
  ] as const) {
    assert.equal(isPlanFeatureEnabled("basic", eliteFeature), false);
    assert.equal(isPlanFeatureEnabled("pro", eliteFeature), false);
    assert.equal(isPlanFeatureEnabled("ELITE", eliteFeature), true);
    assert.equal(isPlanFeatureEnabled(undefined, eliteFeature), false);
  }

  assert.equal(getPlanLimitValue("Basic", "max_tables"), 5);
  assert.equal(getPlanLimitValue("Pro", "max_tables"), 20);
  assert.equal(getPlanLimitValue("Elite", "max_tables"), "unlimited");
  assert.equal(getPlanLimitValue("Pro", "max_staff"), 5);
  assert.equal(getPlanLimitValue("Pro", "csv_export_limit"), 30);

  // Simulated DB error on requirePlanFeature blocks Elite features cleanly (403)
  const failingSb: any = {
    from() {
      const c: any = {
        select() { return c; },
        eq() { return c; },
        maybeSingle: async () => ({ data: null, error: { message: "connection timeout" } }),
      };
      return c;
    },
  };
  await assert.rejects(
    () => requirePlanFeature(failingSb, "h-1", "whatsapp_offers"),
    (err: unknown) => isPlanFeatureError(err) && err.status === 403
  );

  // Unknown plan NEVER blocks ordering or public hotel loading — only hides opt-in box
  const unknownHotel = {
    id: "h-unk",
    name: "Unknown Plan Cafe",
    plan: "broken_tier" as any,
    status: "active",
    service_type: "dine_in",
    tax_rate: 5,
    whatsapp_bill_enabled: true,
    whatsapp_provider_type: "custom",
    whatsapp_connection_status: "connected",
    whatsapp_paused: false,
    whatsapp_promotions_enabled: true,
    is_repeating_customer_discount_enabled: false,
  } as unknown as Hotel;

  const pub = mapPublicHotel(unknownHotel, { promotionsFeatureEnabled: true });
  assert.equal(pub.whatsappPromotionsActive, false);
  assert.equal(pub.phoneRequired, true); // Bills still work across all plans!
});

test("Every Elite feature blocks Basic & Pro and allows Elite across APIs, opt-in UI, and audit gap routes", async () => {
  const prevSecret = process.env.WHATSAPP_KEY_ENCRYPTION_SECRET;
  process.env.WHATSAPP_KEY_ENCRYPTION_SECRET = "0123456789abcdef0123456789abcdef";

  try {
    let activePlan = "basic";
    const mockHotel = () =>
      ({
        id: "h-tier",
        name: "Tier Bistro",
        plan: activePlan,
        status: "active",
        service_type: "dine_in",
        tax_rate: 5,
        whatsapp_provider_type: "custom",
        whatsapp_waba_id: "waba-1",
        whatsapp_phone_number_id: "pnid-1",
        whatsapp_access_token_enc: encryptWhatsappSecret("EAAG_TOKEN"),
        whatsapp_connection_status: "connected",
        whatsapp_promotions_enabled: true,
        whatsapp_paused: false,
        whatsapp_templates_status: {
          promo: { name: "qrdine_promo_offer_v1", status: "APPROVED", language: "en" },
        },
      }) as unknown as Hotel;

    const sb: any = {
      from(table: string) {
        const c: any = {
          select() { return c; },
          eq() { return c; },
          gte() { return c; },
          in() { return c; },
          is() { return c; },
          order() { return c; },
          limit() { return c; },
          maybeSingle: async () => {
            if (table === "platform_settings") {
              return { data: { whatsapp_promotions_feature_enabled: true }, error: null };
            }
            if (table === "hotels") return { data: mockHotel(), error: null };
            if (table === "restaurant_tables") {
              return { data: { id: "t1", hotel_id: "h-tier", table_number: 1, current_session_id: null }, error: null };
            }
            return { data: null, error: null };
          },
          single: async () => ({ data: mockHotel(), error: null }),
          then: (resolve: any) => Promise.resolve({ data: [], count: 0, error: null }).then(resolve),
        };
        return c;
      },
    };

    for (const nonElite of ["basic", "Pro"]) {
      activePlan = nonElite;

      for (const feat of [
        "whatsapp_offers",
        "customer_import",
        "advanced_analytics",
        "elite_whitelabel",
      ] as const) {
        await assert.rejects(
          () => requirePlanFeature(sb, "h-tier", feat),
          (e: any) => e instanceof PlanFeatureError && e.status === 403
        );
      }

      await assert.rejects(
        () => listHotelCustomOfferTemplates(sb, "h-tier"),
        (e: any) => e instanceof PlanFeatureError && e.status === 403
      );
      await assert.rejects(
        () =>
          createAndSubmitCustomOfferTemplate(sb, {
            hotelId: "h-tier",
            userId: "u-1",
            title: "Test Offer",
            messageText: "Come enjoy warm seasonal dinner plates with family tonight!",
            discountText: "20% OFF",
            validUntil: "2027-01-20",
          }),
        (e: any) => e instanceof PlanFeatureError && e.status === 403
      );
      await assert.rejects(
        () =>
          refreshCustomOfferTemplateStatus(sb, {
            hotelId: "h-tier",
            templateId: "tpl-1",
          }),
        (e: any) => e instanceof PlanFeatureError && e.status === 403
      );
      await assert.rejects(
        () =>
          createWhatsappPromotionCampaign(sb, {
            hotelId: "h-tier",
            title: "Test Offer",
            couponCode: "SAVE20",
            validUntil: "2027-01-20",
            audience: "all_opted_in",
          }),
        (e: any) => e instanceof PlanFeatureError && e.status === 403
      );

      // Customer ordering screen opt-in checkbox MUST be hidden for Basic & Pro
      const fullRes = await loadDineTableState({
        sb,
        hotelId: "h-tier",
        tableNumber: 1,
        sessionOnly: false,
        signature: null,
      });
      const refreshRes = await loadDineTableState({
        sb,
        hotelId: "h-tier",
        tableNumber: 1,
        sessionOnly: true,
        signature: null,
      });
      assert.equal(fullRes.body.hotel.whatsappPromotionsActive, false);
      assert.equal(refreshRes.body.hotel.whatsappPromotionsActive, false);
    }

    // Elite passes every check cleanly
    activePlan = "ELITE";
    for (const feat of [
      "whatsapp_offers",
      "customer_import",
      "advanced_analytics",
      "elite_whitelabel",
    ] as const) {
      const check = await requirePlanFeature(sb, "h-tier", feat);
      assert.equal(check.plan, "elite");
    }

    const listed = await listHotelCustomOfferTemplates(sb, "h-tier");
    assert.deepEqual(listed.templates, []);

    const dineElite = await loadDineTableState({
      sb,
      hotelId: "h-tier",
      tableNumber: 1,
      sessionOnly: false,
      signature: null,
    });
    assert.equal(dineElite.body.hotel.whatsappPromotionsActive, true);

    // Static verification that EVERY Elite route + audit-gap route calls requirePlanFeature
    const routeChecks: Array<[string, string]> = [
      ["src/app/api/hotel/whatsapp/promotions/route.ts", "whatsapp_offers"],
      ["src/app/api/hotel/whatsapp/custom-offers/route.ts", "whatsapp_offers"],
      ["src/app/api/hotel/customers/import/template/route.ts", "customer_import"],
      ["src/app/api/hotel/customers/import/preview/route.ts", "customer_import"],
      ["src/app/api/hotel/customers/import/commit/route.ts", "customer_import"],
      ["src/app/api/hotel/analytics/route.ts", "advanced_analytics"],
      ["src/app/api/hotel/coupons/[id]/route.ts", "discount_coupons"],
      ["src/app/api/hotel/sessions/[id]/apply-coupon/route.ts", "discount_coupons"],
      ["src/app/api/hotel/staff/[id]/route.ts", "staff_management"],
      ["src/app/api/hotel/staff/[id]/clock-out/route.ts", "staff_management"],
      ["src/app/api/staff/order/route.ts", "staff_management"],
      ["src/app/api/staff/attendance/route.ts", "staff_management"],
      ["src/app/api/staff/items/[itemId]/serve/route.ts", "staff_management"],
      ["src/app/api/staff/requests/[id]/route.ts", "staff_management"],
    ];
    for (const [rel, expectedFeature] of routeChecks) {
      const src = readFileSync(path.join(process.cwd(), rel), "utf8");
      assert.equal(src.includes("requirePlanFeature"), true, `${rel} missing requirePlanFeature`);
      assert.equal(src.includes(expectedFeature), true, `${rel} missing ${expectedFeature}`);
      assert.equal(src.includes("isPlanFeatureError"), true, `${rel} missing isPlanFeatureError`);
    }

    // Condition #1: verify /api/kitchen was intentionally left untouched
    const kitchenOrdersSrc = readFileSync(
      path.join(process.cwd(), "src/app/api/kitchen/[hotelId]/orders/route.ts"),
      "utf8"
    );
    assert.equal(kitchenOrdersSrc.includes("requirePlanFeature"), false);
  } finally {
    if (prevSecret === undefined) delete process.env.WHATSAPP_KEY_ENCRYPTION_SECRET;
    else process.env.WHATSAPP_KEY_ENCRYPTION_SECRET = prevSecret;
  }
});

test("Real Postgres DB: downgrade cancels scheduled campaigns concurrently without data loss and upgrade never restarts cancelled campaigns", async () => {
  const prevSecret = process.env.WHATSAPP_KEY_ENCRYPTION_SECRET;
  process.env.WHATSAPP_KEY_ENCRYPTION_SECRET = "0123456789abcdef0123456789abcdef";

  const db = new PGlite();
  try {
    await db.exec(`
      CREATE SCHEMA IF NOT EXISTS public;
      CREATE TABLE public.platform_settings (
        id UUID PRIMARY KEY,
        whatsapp_promotions_feature_enabled BOOLEAN NOT NULL DEFAULT true
      );
      INSERT INTO public.platform_settings VALUES ('00000000-0000-0000-0000-000000000001', true);

      CREATE TABLE public.hotels (
        id UUID PRIMARY KEY,
        name TEXT NOT NULL,
        plan TEXT NOT NULL DEFAULT 'elite',
        whatsapp_promotions_enabled BOOLEAN NOT NULL DEFAULT true,
        whatsapp_paused BOOLEAN NOT NULL DEFAULT false,
        whatsapp_provider_type TEXT NOT NULL DEFAULT 'custom',
        whatsapp_connection_status TEXT NOT NULL DEFAULT 'connected',
        whatsapp_waba_id TEXT,
        whatsapp_phone_number_id TEXT,
        whatsapp_access_token_enc TEXT,
        whatsapp_templates_status JSONB DEFAULT '{}'::jsonb
      );

      CREATE TABLE public.customers (
        id UUID PRIMARY KEY,
        hotel_id UUID NOT NULL,
        phone TEXT NOT NULL,
        name TEXT,
        whatsapp_opt_in BOOLEAN NOT NULL DEFAULT false,
        whatsapp_opt_out BOOLEAN NOT NULL DEFAULT false,
        import_consent_date DATE,
        import_consent_method TEXT
      );

      CREATE TABLE public.whatsapp_promotions (
        id UUID PRIMARY KEY,
        hotel_id UUID NOT NULL,
        hotel_name_snapshot TEXT NOT NULL,
        title TEXT NOT NULL,
        coupon_code TEXT,
        valid_until DATE NOT NULL,
        audience TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft', 'scheduled', 'processing', 'completed', 'cancelled')),
        scheduled_for TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE public.whatsapp_outbox (
        id UUID PRIMARY KEY,
        hotel_id UUID NOT NULL,
        hotel_name_snapshot TEXT,
        session_id UUID,
        job_type TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'skipped', 'unknown_needs_review')),
        recipient_phone_enc TEXT,
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        dispatch_started_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        provider_message_id TEXT,
        whatsapp_log_id UUID,
        locked_at TIMESTAMPTZ,
        last_error TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE public.whatsapp_promotion_recipients (
        id UUID PRIMARY KEY,
        promotion_id UUID NOT NULL,
        hotel_id UUID NOT NULL,
        customer_id UUID NOT NULL,
        normalized_phone TEXT NOT NULL,
        customer_name TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'queued', 'accepted', 'failed', 'skipped_opt_out', 'skipped_weekly_cap')),
        skip_reason TEXT,
        sent_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE public.whatsapp_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        hotel_id UUID,
        hotel_name_snapshot TEXT,
        session_id UUID,
        outbox_id UUID,
        provider_type TEXT,
        message_category TEXT,
        status TEXT,
        billable BOOLEAN,
        provider_message_id TEXT,
        phone_number_id TEXT,
        template_name TEXT,
        error_message TEXT
      );
    `);

    const hotelId = "11111111-1111-4111-8111-111111111111";
    const cust1 = "22222222-2222-4222-8222-222222222201";
    const cust2 = "22222222-2222-4222-8222-222222222202";
    const promoId = "33333333-3333-4333-8333-333333333301";
    const rec1 = "44444444-4444-4444-8444-444444444401";
    const rec2 = "44444444-4444-4444-8444-444444444402";
    const out1 = "55555555-5555-4555-8555-555555555501";
    const out2 = "55555555-5555-4555-8555-555555555502";

    await db.query(
      `INSERT INTO public.hotels (id, name, plan, whatsapp_waba_id, whatsapp_phone_number_id, whatsapp_access_token_enc, whatsapp_templates_status)
       VALUES ($1, 'Royal Palace', 'elite', 'waba-rp', 'pnid-rp', $2, $3::jsonb)`,
      [
        hotelId,
        encryptWhatsappSecret("EAAG_REAL_DB_TEST"),
        JSON.stringify({ promo: { name: "qrdine_promo_offer_v1", status: "APPROVED", language: "en" } }),
      ]
    );

    await db.query(
      `INSERT INTO public.customers (id, hotel_id, phone, name, whatsapp_opt_in, import_consent_date, import_consent_method)
       VALUES ($1, $3, '+919876543210', 'Asha', true, '2026-12-20', 'paper_form'),
              ($2, $3, '+919876543211', 'Vikram', true, '2026-12-20', 'website_form')`,
      [cust1, cust2, hotelId]
    );

    await db.query(
      `INSERT INTO public.whatsapp_promotions (id, hotel_id, hotel_name_snapshot, title, coupon_code, valid_until, audience, status, scheduled_for)
       VALUES ($1, $2, 'Royal Palace', 'Festive Dinner', 'FEAST20', '2027-01-20', 'all_opted_in', 'scheduled', NOW())`,
      [promoId, hotelId]
    );

    await db.query(
      `INSERT INTO public.whatsapp_outbox (id, hotel_id, hotel_name_snapshot, job_type, status, recipient_phone_enc, payload)
       VALUES ($1, $3, 'Royal Palace', 'promotion', 'pending', $4, $5::jsonb),
              ($2, $3, 'Royal Palace', 'promotion', 'pending', $6, $7::jsonb)`,
      [
        out1,
        out2,
        hotelId,
        encryptWhatsappSecret("+919876543210"),
        JSON.stringify({ promotionId: promoId, recipientId: rec1, customerName: "Asha", title: "Festive Dinner", couponCode: "FEAST20", validUntil: "2027-01-20", unsubscribeToken: "tok1" }),
        encryptWhatsappSecret("+919876543211"),
        JSON.stringify({ promotionId: promoId, recipientId: rec2, customerName: "Vikram", title: "Festive Dinner", couponCode: "FEAST20", validUntil: "2027-01-20", unsubscribeToken: "tok2" }),
      ]
    );

    await db.query(
      `INSERT INTO public.whatsapp_promotion_recipients (id, promotion_id, hotel_id, customer_id, normalized_phone, customer_name, status)
       VALUES ($1, $3, $4, $5, '+919876543210', 'Asha', 'pending'),
              ($2, $3, $4, $6, '+919876543211', 'Vikram', 'pending')`,
      [rec1, rec2, promoId, hotelId, cust1, cust2]
    );

    const sb = createPgliteSupabaseAdapter(db);
    let metaSendCalls = 0;
    const mockMetaFetch = (async () => {
      metaSendCalls++;
      return new Response(JSON.stringify({ messages: [{ id: `wamid.${metaSendCalls}` }] }), { status: 200 });
    }) as typeof fetch;

    const outboxRes = await db.query<any>(`SELECT * FROM public.whatsapp_outbox ORDER BY id ASC`);
    const job1 = outboxRes.rows[0];
    const job2 = outboxRes.rows[1];

    // Real Postgres CONCURRENCY test: downgrade Elite -> Pro races concurrently with worker dispatch!
    const [downgradeRes, w1, w2] = await Promise.all([
      updateHotelPlanWithDowngrade({ sb, hotelId, newPlan: "pro" }),
      processPromotionOutboxJob(sb, job1, { fetchImpl: mockMetaFetch, nowDate: () => new Date("2027-01-01T08:00:00Z") }),
      processPromotionOutboxJob(sb, job2, { fetchImpl: mockMetaFetch, nowDate: () => new Date("2027-01-01T08:00:00Z") }),
    ]);

    assert.equal(downgradeRes.plan, "pro");
    assert.equal(downgradeRes.cancelledCampaigns, 1);
    assert.ok(["skipped", "completed"].includes(w1.status));
    assert.ok(["skipped", "completed"].includes(w2.status));

    // Verify DB state after concurrent race: campaign is cancelled, NO remaining pending outbox/recipients
    const promoCheck = await db.query<any>(`SELECT status FROM public.whatsapp_promotions WHERE id = $1`, [promoId]);
    assert.equal(promoCheck.rows[0].status, "cancelled");

    const pendingOutbox = await db.query<any>(
      `SELECT count(*)::int AS cnt FROM public.whatsapp_outbox WHERE hotel_id = $1 AND status = 'pending'`,
      [hotelId]
    );
    assert.equal(pendingOutbox.rows[0].cnt, 0);

    // Customer CRM & consent provenance strictly preserved on downgrade!
    const custCheck = await db.query<any>(
      `SELECT count(*)::int AS cnt FROM public.customers WHERE hotel_id = $1 AND whatsapp_opt_in = true AND import_consent_method IS NOT NULL`,
      [hotelId]
    );
    assert.equal(custCheck.rows[0].cnt, 2);

    // Upgrade back to Elite MUST NOT restart the cancelled campaign!
    const upgradeRes = await updateHotelPlanWithDowngrade({ sb, hotelId, newPlan: "elite" });
    assert.equal(upgradeRes.plan, "elite");

    const promoAfterUpgrade = await db.query<any>(`SELECT status FROM public.whatsapp_promotions WHERE id = $1`, [promoId]);
    assert.equal(promoAfterUpgrade.rows[0].status, "cancelled");

    // Even if a job from the cancelled campaign is retried after upgrade, worker skips it cleanly!
    const sendsBeforeRetry = metaSendCalls;
    const retryCancelled = await processPromotionOutboxJob(sb, job1, {
      fetchImpl: mockMetaFetch,
      nowDate: () => new Date("2027-01-01T08:05:00Z"),
    });
    assert.equal(retryCancelled.status, "skipped");
    assert.equal(metaSendCalls, sendsBeforeRetry);
  } finally {
    await db.close();
    if (prevSecret === undefined) delete process.env.WHATSAPP_KEY_ENCRYPTION_SECRET;
    else process.env.WHATSAPP_KEY_ENCRYPTION_SECRET = prevSecret;
  }
});

test("Superadmin per-hotel Offers switch is restricted to Elite, locked pages show Elite benefits, and basic customer list/bills stay open on all plans", () => {
  const adminPageSrc = readFileSync(path.join(process.cwd(), "src/app/admin/page.tsx"), "utf8");
  assert.equal(adminPageSrc.includes("Offers: Elite only"), true);
  assert.equal(adminPageSrc.includes("Offers (Elite only)"), true);

  const adminWaRouteSrc = readFileSync(
    path.join(process.cwd(), "src/app/api/admin/hotels/[id]/whatsapp/route.ts"),
    "utf8"
  );
  assert.equal(adminWaRouteSrc.includes("requirePlanFeature(sb, id, \"whatsapp_offers\")"), true);

  const promoPageSrc = readFileSync(
    path.join(process.cwd(), "src/app/dashboard/promotions/page.tsx"),
    "utf8"
  );
  assert.equal(promoPageSrc.includes("ELITE_PLAN_BENEFITS"), true);
  assert.equal(promoPageSrc.includes("PlanUpgradePaywall"), true);

  const customersPageSrc = readFileSync(
    path.join(process.cwd(), "src/app/dashboard/customers/page.tsx"),
    "utf8"
  );
  assert.equal(customersPageSrc.includes("ELITE_PLAN_BENEFITS"), true);
  assert.equal(customersPageSrc.includes("PlanUpgradePaywall"), true);

  // Basic customer list/add/edit/export/delete routes MUST NOT block Basic/Pro
  for (const openRel of [
    "src/app/api/hotel/customers/route.ts",
    "src/app/api/hotel/customers/[id]/route.ts",
    "src/app/api/hotel/customers/export/route.ts",
  ]) {
    const src = readFileSync(path.join(process.cwd(), openRel), "utf8");
    assert.equal(src.includes("requirePlanFeature"), false, `${openRel} must remain available on all plans`);
  }

  // Bills, unsubscribe, and privacy routes MUST NOT gate on plan
  const outboxSrc = readFileSync(path.join(process.cwd(), "src/lib/whatsapp-outbox.ts"), "utf8");
  const billStart = outboxSrc.indexOf("async function processBillOutboxJob");
  const billEnd = outboxSrc.indexOf("export async function processWhatsappOutboxBatch");
  const billSection = outboxSrc.slice(billStart, billEnd);
  assert.equal(billSection.includes("requirePlanFeature"), false);
});
