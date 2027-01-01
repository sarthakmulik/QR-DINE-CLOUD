import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { normalizePhone, normalizePhoneE164 } from "../phone";
import { processLoyaltyOnCheckout, recordCustomerWhatsappOptIn } from "../session-service";
import { encryptWhatsappSecret } from "../whatsapp-crypto";
import {
  clampToNextIstPromoWindow,
  createWhatsappPromotionCampaign,
  generateUnsubscribeToken,
  isPromotionsFeatureEnabled,
  isWithinIstPromoWindow,
  processPromotionOutboxJob,
} from "../whatsapp-promotions";
import { processWhatsappOutboxBatch } from "../whatsapp-outbox";
import { mapPublicHotel, type Hotel } from "../types";

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function withEnv(patch: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(patch)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const res = fn();
    if (res && typeof (res as Promise<void>).then === "function") {
      return (res as Promise<void>).finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

/** Pure JS mirror of SQL `public.normalize_phone_e164` to assert 100% SQL/TS parity */
function sqlNormalizePhoneMirror(raw: string): string | null {
  const cleaned = raw.replace(/[^0-9+]/g, "");
  const hasPlus = cleaned.startsWith("+");
  const digits = hasPlus
    ? cleaned.slice(1).replace(/[^0-9]/g, "")
    : cleaned.replace(/[^0-9]/g, "").replace(/^0+/, "");
  if (digits.length < 10 || digits.length > 15) return null;
  if (!hasPlus && digits.length === 10) return `+91${digits}`;
  return `+${digits}`;
}

test("Phase 4: TS normalizePhone matches SQL normalize_phone_e164 across leading zero & formatting variants", () => {
  const samples = [
    ["09876543210", "+919876543210"],
    ["00919876543210", "+919876543210"],
    ["9876543210", "+919876543210"],
    ["91 98765-43210", "+919876543210"],
    ["+91 98765 43210", "+919876543210"],
    ["+1 (555) 669-4031", "+15556694031"],
    ["0000000000", null],
    ["12345", null],
    ["", null],
  ] as const;

  for (const [input, expected] of samples) {
    assert.equal(normalizePhoneE164(input), expected, `TS failed for ${input}`);
    assert.equal(sqlNormalizePhoneMirror(input), expected, `SQL mirror failed for ${input}`);
    assert.equal(normalizePhoneE164(input), sqlNormalizePhoneMirror(input));
  }
  assert.equal(normalizePhone("09876543210").metaDigits, "919876543210");
});

test("Phase 4: loyalty & opt-in deduplicate phone formats into single E.164 customer row and respect opt-out", async () => {
  await withEnv(
    {
      PHONE_ENCRYPTION_SECRET: TEST_SECRET,
      PHONE_HASH_SECRET: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
    },
    async () => {
      const customers: any[] = [];
      let seq = 1;
      const mockSb = {
        from: (table: string) => {
          assert.ok(table === "customers" || table === "customer_opt_out_tombstones");
          const eqs: Array<[string, any]> = [];
          const iss: Array<[string, any]> = [];
          const chain: any = {
            select: () => chain,
            eq: (k: string, v: any) => {
              eqs.push([k, v]);
              return chain;
            },
            is: (k: string, v: any) => {
              iss.push([k, v]);
              return chain;
            },
            limit: async () => ({ data: [], error: null }),
            maybeSingle: async () => ({
              data:
                table === "customers"
                  ? customers.find(
                      (c) =>
                        eqs.every(([k, v]) => c[k] === v) &&
                        iss.every(([k, v]) => (c[k] ?? null) === v)
                    ) ?? null
                  : null,
              error: null,
            }),
            insert: async (row: any) => {
              const dup = customers.find((c) => c.hotel_id === row.hotel_id && c.phone === row.phone);
              if (dup) throw new Error("23505 duplicate");
              customers.push({ id: `cust-${seq++}`, ...row });
              return { error: null };
            },
            update: (patch: Record<string, any>) => ({
              eq: async (k: string, v: any) => {
                const row = customers.find((c) => c[k] === v);
                if (row) Object.assign(row, patch);
                return { error: null };
              },
            }),
          };
          return chain;
        },
      };

      await processLoyaltyOnCheckout("hotel-1", "09876543210", 0, 250, mockSb);
      await processLoyaltyOnCheckout("hotel-1", "+91 98765-43210", 5, 300, mockSb);
      assert.equal(customers.length, 1);
      assert.equal(customers[0].phone, "+919876543210");
      assert.equal(customers[0].total_visits, 2);
      assert.equal(customers[0].whatsapp_opt_in, undefined); // never auto-opted-in

      const optIn1 = await recordCustomerWhatsappOptIn(
        { hotelId: "hotel-1", phoneNumber: "09876543210", customerName: "Asha", source: "dine_in" },
        mockSb
      );
      assert.equal(optIn1.recorded, true);
      assert.equal(customers[0].whatsapp_opt_in, true);

      // Permanent opt-out blocks subsequent opt-in
      customers[0].whatsapp_opt_out = true;
      const optInAfterOptOut = await recordCustomerWhatsappOptIn(
        { hotelId: "hotel-1", phoneNumber: "9876543210", source: "quick_service" },
        mockSb
      );
      assert.equal(optInAfterOptOut.recorded, false);
      assert.equal(optInAfterOptOut.optedOutBlocked, true);
    }
  );
});

test("Phase 4: IST quiet hours (10:00-20:00 IST), weekly cap <= 2, random unsubscribe token, & feature flag off by default", async () => {
  await withEnv({ WHATSAPP_KEY_ENCRYPTION_SECRET: TEST_SECRET }, async () => {
    // 1. IST window helpers:
    // 2026-12-31 15:00 UTC == 20:30 IST (outside) -> next 10:00 IST == 2027-01-01 04:30 UTC
    const nightIst = new Date("2026-12-31T15:00:00Z");
    assert.equal(isWithinIstPromoWindow(nightIst), false);
    assert.equal(clampToNextIstPromoWindow(nightIst).toISOString(), "2027-01-01T04:30:00.000Z");

    // 2026-12-31 03:30 UTC == 09:00 IST (outside) -> same day 10:00 IST == 2026-12-31 04:30 UTC
    const morningIst = new Date("2026-12-31T03:30:00Z");
    assert.equal(isWithinIstPromoWindow(morningIst), false);
    assert.equal(clampToNextIstPromoWindow(morningIst).toISOString(), "2026-12-31T04:30:00.000Z");

    // 2026-12-31 09:00 UTC == 14:30 IST (inside)
    const afternoonIst = new Date("2026-12-31T09:00:00Z");
    assert.equal(isWithinIstPromoWindow(afternoonIst), true);
    assert.equal(clampToNextIstPromoWindow(afternoonIst).toISOString(), afternoonIst.toISOString());

    // 2. Opaque unsubscribe token contains no phone digits
    const tok = generateUnsubscribeToken();
    assert.equal(tok.length >= 24, true);
    assert.equal(tok.includes("98765"), false);

    // 3. Feature flag defaults OFF
    const hotel = {
      id: "h-p4",
      name: "Spice Garden",
      plan: "elite",
      whatsapp_provider_type: "custom",
      whatsapp_waba_id: "888000111",
      whatsapp_phone_number_id: "555000222",
      whatsapp_access_token_enc: encryptWhatsappSecret("EAAG_PROMO_TOKEN"),
      whatsapp_connection_status: "connected",
      whatsapp_promotions_enabled: true,
      whatsapp_templates_status: {
        promo: { name: "qrdine_promo_offer_v1", status: "APPROVED", category: "MARKETING", language: "en" },
      },
    } as unknown as Hotel;

    assert.equal(mapPublicHotel(hotel).whatsappPromotionsActive, false);

    let flagEnabled = false;
    let fakeIstHour = 21; // start outside IST window!
    const recipients: any[] = [];
    const outbox: any[] = [];
    const unsubLinks: any[] = [];
    const promotions: any[] = [];
    const logs: any[] = [];
    const customers = [
      {
        id: "c-1",
        hotel_id: "h-p4",
        phone: "+919876543210",
        name: "Asha",
        total_visits: 3,
        last_visit_date: "2026-12-30T10:00:00Z",
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
      },
    ];
    let seq = 1;

    const sb: any = {
      rpc: async (name: string, args: any) => {
        if (name === "recover_stale_whatsapp_outbox") return { data: [], error: null };
        if (name === "claim_whatsapp_outbox") {
          const due = outbox.filter((o) => o.status === "pending");
          for (const o of due) {
            o.status = "processing";
            o.locked_at = new Date().toISOString();
            o.attempts += 1;
          }
          return { data: due.map((x) => ({ ...x })), error: null };
        }
        if (name === "mark_whatsapp_outbox_dispatch_started") {
          const row = outbox.find((o) => o.id === args.p_outbox_id);
          if (!row) return { data: false, error: null };
          row.dispatch_started_at = new Date().toISOString();
          return { data: true, error: null };
        }
        if (name === "claim_promotion_weekly_slot") {
          const rec = recipients.find((r) => r.id === args.p_recipient_id);
          if (fakeIstHour < 10 || fakeIstHour >= 20) {
            // Keep recipient PENDING & reschedule outbox (NEVER skip!)
            rec.status = "pending";
            const ob = outbox.find((o) => o.id === rec.outbox_id);
            ob.status = "pending";
            ob.next_run_at = "2027-01-01T04:30:00.000Z";
            return { data: [{ allowed: false, skip_reason: "rescheduled_quiet_hours" }], error: null };
          }
          const cust = customers.find((c) => c.phone === rec.normalized_phone);
          if (!cust || cust.whatsapp_opt_out || !cust.whatsapp_opt_in) {
            rec.status = "skipped_opt_out";
            return { data: [{ allowed: false, skip_reason: "opted_out_or_unconsented" }], error: null };
          }
          const count = recipients.filter(
            (r) => r.normalized_phone === rec.normalized_phone && (r.status === "queued" || r.status === "accepted")
          ).length;
          if (count >= 2) {
            rec.status = "skipped_weekly_cap";
            return { data: [{ allowed: false, skip_reason: "weekly_cap_reached" }], error: null };
          }
          rec.status = "queued";
          rec.sent_at = new Date().toISOString();
          return { data: [{ allowed: true, skip_reason: null }], error: null };
        }
        return { data: null, error: null };
      },
      from: (table: string) => {
        const eqs: Array<[string, any]> = [];
        const ins: Array<[string, any[]]> = [];
        const iss: Array<[string, any]> = [];
        const chain: any = {
          select: () => chain,
          eq: (k: string, v: any) => {
            eqs.push([k, v]);
            return chain;
          },
          in: (k: string, vals: any[]) => {
            ins.push([k, vals]);
            return chain;
          },
          is: (k: string, v: any) => {
            iss.push([k, v]);
            return chain;
          },
          gte: () => chain,
          maybeSingle: async () => {
            if (table === "platform_settings") return { data: { whatsapp_promotions_feature_enabled: flagEnabled }, error: null };
            const pool =
              table === "hotels"
                ? [hotel]
                : table === "whatsapp_unsubscribe_links"
                  ? unsubLinks
                  : table === "whatsapp_promotion_recipients"
                    ? recipients
                    : [];
            return { data: pool.find((r) => eqs.every(([k, v]) => r[k] === v)) ?? null, error: null };
          },
          single: async () => {
            if (table === "hotels") return { data: hotel, error: null };
            return { data: null, error: null };
          },
          then: (resolve: any) => {
            const pool =
              table === "customers"
                ? customers
                : table === "customer_opt_out_tombstones"
                  ? []
                  : recipients;
            const filtered = pool.filter(
              (r) =>
                eqs.every(([k, v]) => r[k] === v) &&
                ins.every(([k, vals]) => vals.includes(r[k])) &&
                iss.every(([k, v]) => (r[k] ?? null) === v)
            );
            resolve({ data: filtered, error: null });
          },
          insert: (row: any) => {
            const created = { id: `row-${seq++}`, ...row };
            if (table === "whatsapp_unsubscribe_links") unsubLinks.push(created);
            else if (table === "whatsapp_promotions") promotions.push(created);
            else if (table === "whatsapp_promotion_recipients") recipients.push(created);
            else if (table === "whatsapp_outbox") outbox.push(created);
            else if (table === "whatsapp_logs") logs.push(created);
            return {
              select: () => ({
                single: async () => ({ data: created, error: null }),
                maybeSingle: async () => ({ data: created, error: null }),
              }),
            };
          },
          update: (patch: any) => {
            const ueq: Array<[string, any]> = [];
            const uchain: any = {
              eq: (k: string, v: any) => {
                ueq.push([k, v]);
                return uchain;
              },
              then: (resolve: any) => {
                const pool = table === "whatsapp_promotion_recipients" ? recipients : outbox;
                for (const r of pool) {
                  if (ueq.every(([k, v]) => r[k] === v)) Object.assign(r, patch);
                }
                resolve({ data: null, error: null });
              },
            };
            return uchain;
          },
        };
        return chain;
      },
    };

    assert.equal(await isPromotionsFeatureEnabled(sb), false);
    await assert.rejects(
      () =>
        createWhatsappPromotionCampaign(
          sb,
          { hotelId: "h-p4", title: "20% Off", couponCode: "SAVE20", validUntil: "2027-01-31", audience: "all_opted_in" },
          { sb, nowDate: () => afternoonIst }
        ),
      /turned off/i
    );

    // Enable feature flag -> create Campaign 1, 2, 3
    flagEnabled = true;
    const c1 = await createWhatsappPromotionCampaign(
      sb,
      { hotelId: "h-p4", title: "Offer 1", couponCode: "OFF1", validUntil: "2027-01-31", audience: "all_opted_in" },
      { sb, nowDate: () => afternoonIst }
    );
    assert.equal(c1.queuedCount, 1);

    // Outside IST (21:00 IST) -> worker reschedules pending cleanly, NEVER marks skipped!
    const resNight = await processWhatsappOutboxBatch({}, { sb });
    assert.equal(resNight.rescheduled, 1);
    assert.equal(recipients[0].status, "pending");
    assert.equal(outbox[0].status, "pending");
    assert.equal(outbox[0].next_run_at, "2027-01-01T04:30:00.000Z");

    // Inside IST (14:00 IST) -> sends Offer 1 & Offer 2; Offer 3 blocked by 2/week cap!
    fakeIstHour = 14;
    const sentPayloads: any[] = [];
    const resDay1 = await processPromotionOutboxJob(sb, outbox[0], {
      fetchImpl: (async (_u: any, init: any) => {
        sentPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ messages: [{ id: "wamid.p1" }] }), { status: 200 });
      }) as any,
    });
    assert.equal(resDay1.status, "completed");
    assert.equal(sentPayloads[0].template.name, "qrdine_promo_offer_v1");
    assert.equal(sentPayloads[0].template.components[1].parameters[0].text, unsubLinks[0].token);

    // 2nd campaign same week succeeds
    await createWhatsappPromotionCampaign(
      sb,
      { hotelId: "h-p4", title: "Offer 2", couponCode: "OFF2", validUntil: "2027-01-31", audience: "all_opted_in" },
      { sb, nowDate: () => afternoonIst }
    );
    const resDay2 = await processPromotionOutboxJob(sb, outbox[1], {
      fetchImpl: (async () => new Response(JSON.stringify({ messages: [{ id: "wamid.p2" }] }), { status: 200 })) as any,
    });
    assert.equal(resDay2.status, "completed");

    // 3rd campaign attempt same week -> eligibleCount excludes weekly capped customer
    const c3 = await createWhatsappPromotionCampaign(
      sb,
      { hotelId: "h-p4", title: "Offer 3", couponCode: "OFF3", validUntil: "2027-01-31", audience: "all_opted_in" },
      { sb, nowDate: () => afternoonIst }
    );
    assert.equal(c3.queuedCount, 0);
    assert.equal(c3.weeklyCappedCount, 1);
  });
});

test("Phase 4 SQL includes pre-merge locked backup table, valid_until DATE, leading 0 handling, and no quiet-hour skip status", () => {
  const sql = fs.readFileSync(
    path.join(process.cwd(), "supabase/migrations/20261231_whatsapp_phase4_promotions_optin.sql"),
    "utf8"
  );
  assert.equal(sql.includes("customers_pre_phase4_backup"), true);
  assert.equal(sql.includes("REVOKE ALL ON TABLE public.customers_pre_phase4_backup FROM PUBLIC, anon, authenticated;"), true);
  assert.equal(sql.includes("valid_until DATE NOT NULL"), true);
  assert.equal(sql.includes("'^0+'"), true);
  assert.equal(sql.includes("skipped_quiet_hours"), false);
  assert.equal(sql.includes("rescheduled_quiet_hours"), true);
});
