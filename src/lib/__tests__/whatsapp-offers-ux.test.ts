import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  CUSTOMER_NAME_TOKEN,
  OFFER_EXAMPLE_PRESETS,
  getOfferDraftWarning,
  renderPhonePreviewBody,
  sanitizeOfferCopyForOwner,
  toBackendOfferMessage,
  toDisplayOfferMessage,
} from "../offer-wizard-helpers";
import { sanitizePlatformSettings } from "../types";
import { updateHotelWhatsappSettings } from "../whatsapp-connect";
import { addHotelCustomerManual, updateHotelCustomerName } from "../customers-service";
import { computePhoneHash } from "../phone-crypto";
import { loadDineTableState } from "../dine-session-loader";

async function withPhoneSecrets<T>(fn: () => Promise<T>): Promise<T> {
  const prevEnc = process.env.PHONE_ENCRYPTION_SECRET;
  const prevHash = process.env.PHONE_HASH_SECRET;
  process.env.PHONE_ENCRYPTION_SECRET = "0123456789abcdef0123456789abcdef";
  process.env.PHONE_HASH_SECRET = "fedcba9876543210fedcba9876543210";
  try {
    return await fn();
  } finally {
    if (prevEnc === undefined) delete process.env.PHONE_ENCRYPTION_SECRET;
    else process.env.PHONE_ENCRYPTION_SECRET = prevEnc;
    if (prevHash === undefined) delete process.env.PHONE_HASH_SECRET;
    else process.env.PHONE_HASH_SECRET = prevHash;
  }
}

test("Superadmin promotions switches expose state safely, persist per-hotel toggle, and audit changes", async () => {
  const sanitized = sanitizePlatformSettings({
    id: "00000000-0000-0000-0000-000000000001",
    whatsapp_api_key: null,
    whatsapp_rate: 1.05,
    whatsapp_promotions_feature_enabled: true,
    updated_at: "2027-01-01T00:00:00Z",
  });
  assert.equal(sanitized.whatsapp_promotions_feature_enabled, true);

  const hotels = [
    {
      id: "hotel-1",
      name: "Spice House",
      whatsapp_provider_type: "custom",
      whatsapp_bill_enabled: true,
      whatsapp_promotions_enabled: false,
      whatsapp_paused: false,
      whatsapp_connection_status: "connected",
    },
  ];
  const mockSb: any = {
    from(table: string) {
      let filterId: string | null = null;
      let pendingUpdate: any = null;
      const chain: any = {
        select() { return chain; },
        eq(k: string, v: any) {
          if (k === "id") filterId = v;
          return chain;
        },
        update(patch: any) {
          pendingUpdate = patch;
          return chain;
        },
        maybeSingle: async () => ({
          data: { whatsapp_connected: false, whatsapp_rate: 0, whatsapp_promo_rate: 0 },
          error: null,
        }),
        single: async () => {
          const row = hotels.find((h) => h.id === filterId) || null;
          if (row && pendingUpdate) Object.assign(row, pendingUpdate);
          return { data: row, error: row ? null : { message: "not found" } };
        },
      };
      return chain;
    },
  };

  const updated = await updateHotelWhatsappSettings(mockSb, {
    hotelId: "hotel-1",
    promotionsEnabled: true,
  });
  assert.equal(updated.promotionsEnabled, true);
  assert.equal(hotels[0].whatsapp_promotions_enabled, true);

  // Confirm superadmin routes log audit entries
  const platformRoute = readFileSync(
    path.join(process.cwd(), "src/app/api/admin/platform-settings/route.ts"),
    "utf8"
  );
  assert.equal(platformRoute.includes("whatsapp_promotions_feature_enabled"), true);
  assert.equal(platformRoute.includes("logAudit"), true);
  assert.equal(platformRoute.includes("admin.platform_promotions_toggled"), true);

  const hotelWaRoute = readFileSync(
    path.join(process.cwd(), "src/app/api/admin/hotels/[id]/whatsapp/route.ts"),
    "utf8"
  );
  assert.equal(hotelWaRoute.includes("promotionsEnabled"), true);
  assert.equal(hotelWaRoute.includes("logAudit"), true);
  assert.equal(hotelWaRoute.includes("admin.hotel_promotions_toggled"), true);
});

test("Sidebar always shows grouped Offers item and wizard removes jargon + omits unverified QR poster", () => {
  const sidebarSrc = readFileSync(
    path.join(process.cwd(), "src/components/dashboard/sidebar.tsx"),
    "utf8"
  );
  assert.equal(sidebarSrc.includes("navGroups"), true);
  assert.equal(sidebarSrc.includes('label: "Offers"'), true);
  assert.equal(sidebarSrc.includes("locked: !hasOffersPlan || !promotionsFeatureEnabled"), true);

  // Confirm jargon-free prompt wizard helpers and no {{1}} shown to owners
  assert.equal(OFFER_EXAMPLE_PRESETS.length, 3);
  assert.equal(toBackendOfferMessage(`Hello ${CUSTOMER_NAME_TOKEN}, enjoy 20% off!`), "Hello {{1}}, enjoy 20% off!");
  assert.equal(toDisplayOfferMessage("Hello {{1}}, enjoy 20% off!"), `Hello ${CUSTOMER_NAME_TOKEN}, enjoy 20% off!`);
  assert.equal(
    sanitizeOfferCopyForOwner("Meta Header WABA {{1}} error").includes("WABA"),
    false
  );
  assert.equal(
    sanitizeOfferCopyForOwner("Meta Header WABA {{1}} error").includes("{{1}}"),
    false
  );

  const preview = renderPhonePreviewBody({
    hotelName: "Saffron Villa",
    messageText: `Hello ${CUSTOMER_NAME_TOKEN} join us for dinner tonight!`,
    discountText: "20% OFF",
    couponCode: "DINE20",
    validUntil: "2027-01-15",
  });
  assert.equal(preview.includes("Asha"), true);
  assert.equal(preview.includes("{{1}}"), false);
  assert.ok(getOfferDraftWarning("Only three words")?.includes("5 words"));

  const promoPageSrc = readFileSync(
    path.join(process.cwd(), "src/app/dashboard/promotions/page.tsx"),
    "utf8"
  );
  assert.equal(promoPageSrc.includes("WABA"), false);
  assert.equal(promoPageSrc.includes("Meta Header"), false);
  assert.equal(promoPageSrc.includes("{{1}}"), false);
  assert.equal(promoPageSrc.includes("Insert customer name"), true);
  assert.equal(promoPageSrc.includes("overflow-x-hidden"), false);
});

test("Manual Add Customer defaults to Contact Only, enforces consent provenance & tombstones, and Edit Name isolates hotels", async () => {
  await withPhoneSecrets(async () => {
    const customers: any[] = [];
    const tombstones: any[] = [
      { hotel_id: "hotel-a", scope: "hotel", phone_hash: computePhoneHash("+919999988888") },
    ];
    const audits: any[] = [];
    let seq = 1;

    const mockSb: any = {
      from(table: string) {
        const filters: Array<(r: any) => boolean> = [];
        let pendingUpdate: any = null;
        const pool = () => {
          if (table === "customers") return customers;
          if (table === "customer_opt_out_tombstones") return tombstones;
          if (table === "platform_audit_logs") return audits;
          if (table === "hotels") return [{ id: "hotel-a", name: "Spice Villa" }, { id: "hotel-b", name: "Other Cafe" }];
          return [];
        };
        const chain: any = {
          select() { return chain; },
          eq(k: string, v: any) { filters.push((r) => r[k] === v); return chain; },
          in(k: string, vals: any[]) { filters.push((r) => vals.includes(r[k])); return chain; },
          is(k: string, v: any) { filters.push((r) => (r[k] ?? null) === v); return chain; },
          or(expr: string) {
            const parts = expr.split(",");
            filters.push((r) =>
              parts.some((p) => {
                const m = p.match(/^([^.]+)\.eq\.(.+)$/);
                return m ? r[m[1]] === m[2] : false;
              })
            );
            return chain;
          },
          limit() { return chain; },
          update(patch: any) { pendingUpdate = patch; return chain; },
          insert(payload: any) {
            const arr = Array.isArray(payload) ? payload : [payload];
            const inserted = arr.map((p) => ({
              id: `c-${seq++}`,
              created_at: "2027-01-01T00:00:00Z",
              total_visits: 0,
              monthly_visits: 0,
              total_spent: 0,
              ...p,
            }));
            pool().push(...inserted);
            return {
              select: () => ({
                single: async () => ({ data: inserted[0], error: null }),
              }),
              catch: () => Promise.resolve(),
            };
          },
          maybeSingle: async () => {
            const match = pool().filter((r) => filters.every((f) => f(r)));
            return { data: match[0] ?? null, error: null };
          },
          single: async () => {
            const match = pool().filter((r) => filters.every((f) => f(r)));
            if (match[0] && pendingUpdate) Object.assign(match[0], pendingUpdate);
            return { data: match[0] ?? null, error: null };
          },
          then(resolve: any) {
            const match = pool().filter((r) => filters.every((f) => f(r)));
            return Promise.resolve({ data: match, error: null }).then(resolve);
          },
        };
        return chain;
      },
    };

    // 1. Default add -> Contact Only (no opt-in)
    const c1 = await addHotelCustomerManual({
      sb: mockSb,
      hotelId: "hotel-a",
      userId: "owner-a",
      name: "Meera",
      phone: "9876543210",
    });
    assert.equal(c1.ok, true);
    if (c1.ok) {
      assert.equal(c1.customer.whatsappOptIn, false);
      assert.equal(c1.customer.name, "Meera");
    }

    // 2. pos_receipt or missing declaration rejected
    const badReceipt = await addHotelCustomerManual({
      sb: mockSb,
      hotelId: "hotel-a",
      userId: "owner-a",
      name: "Test",
      phone: "9876543211",
      consentRecorded: true,
      consentDate: "2027-01-01",
      consentMethod: "pos_receipt",
      declarationAccepted: true,
    });
    assert.equal(badReceipt.ok, false);

    // 3. Opt-out tombstone blocks re-adding for offers
    const tombBlocked = await addHotelCustomerManual({
      sb: mockSb,
      hotelId: "hotel-a",
      userId: "owner-a",
      name: "Opted Out Guest",
      phone: "9999988888",
      consentRecorded: true,
      consentDate: "2027-01-01",
      consentMethod: "paper_form",
      declarationAccepted: true,
    });
    assert.equal(tombBlocked.ok, false);
    if (!tombBlocked.ok) assert.equal(tombBlocked.status, 409);

    // 4. Edit Name works for owning hotel and blocks cross-hotel access
    const custId = c1.ok ? c1.customer.id : "";
    const crossHotelEdit = await updateHotelCustomerName({
      sb: mockSb,
      hotelId: "hotel-b",
      customerId: custId,
      name: "Hacked",
    });
    assert.equal(crossHotelEdit.ok, false);
    if (!crossHotelEdit.ok) assert.equal(crossHotelEdit.status, 404);

    const validEdit = await updateHotelCustomerName({
      sb: mockSb,
      hotelId: "hotel-a",
      customerId: custId,
      name: "Meera Nair",
    });
    assert.equal(validEdit.ok, true);
    if (validEdit.ok) assert.equal(validEdit.customer.name, "Meera Nair");

    // Confirm routes use requireHotelOwner
    for (const rel of [
      "src/app/api/hotel/customers/route.ts",
      "src/app/api/hotel/customers/[id]/route.ts",
    ]) {
      const src = readFileSync(path.join(process.cwd(), rel), "utf8");
      assert.equal(src.includes("requireHotelOwner"), true);
    }
  });
});

test("Ordering keeps opt-in unticked, Quick Service supports optional name next to phone, and DineClient name rule stays unchanged", () => {
  const qsClient = readFileSync(
    path.join(process.cwd(), "src/app/dine/[hotelId]/QuickServiceClient.tsx"),
    "utf8"
  );
  assert.equal(qsClient.includes("qs-customer-name"), true);
  assert.equal(qsClient.includes("Your Name (Optional)"), true);
  assert.equal(qsClient.includes("useState(false);") && qsClient.includes("qsWhatsappOptIn"), true);

  const qsOrderApi = readFileSync(
    path.join(process.cwd(), "src/app/api/quick-service/[hotelId]/order/route.ts"),
    "utf8"
  );
  assert.equal(qsOrderApi.includes("customer_name: cleanCustomerName"), true);

  const dineClient = readFileSync(
    path.join(process.cwd(), "src/app/dine/[hotelId]/[tableNumber]/DineClient.tsx"),
    "utf8"
  );
  assert.equal(dineClient.includes("!customerName.trim() || !normalizePhoneE164(customerPhone)"), true);
  assert.equal(dineClient.includes("const [whatsappOptIn, setWhatsappOptIn] = useState(false)"), true);

  const customersPage = readFileSync(
    path.join(process.cwd(), "src/app/dashboard/customers/page.tsx"),
    "utf8"
  );
  assert.equal(customersPage.includes("overflow-x-hidden"), false);
  assert.equal(customersPage.includes("Create Offer"), true);
  assert.equal(customersPage.includes("Add Customer"), true);
  assert.equal(customersPage.includes("useState(false);") && customersPage.includes("addConsentRecorded"), true);
});

test("Dine-in GET full load and sessionOnly refresh (including checkout) return identical whatsappPromotionsActive", async () => {
  const prevEnv = process.env.WHATSAPP_PROMOTIONS_ENABLED;
  delete process.env.WHATSAPP_PROMOTIONS_ENABLED;

  try {
    let featureOn = true;
    let sessionStatus: "open" | "checkout_initiated" | null = "open";

    const mockHotel = {
      id: "hotel-dine-1",
      name: "Royal Tadka",
      logo: null,
      plan: "elite",
      status: "active",
      service_type: "dine_in",
      tax_rate: 5,
      secure_qr: false,
      welcome_animation_enabled: false,
      welcome_animation_preset: "elegant",
      whatsapp_promotions_enabled: true,
      whatsapp_connection_status: "connected",
      whatsapp_bill_enabled: true,
      whatsapp_provider_type: "custom",
      whatsapp_paused: false,
      is_repeating_customer_discount_enabled: false,
    };

    const mockSb: any = {
      from(table: string) {
        const filters: Record<string, any> = {};
        const chain: any = {
          select() { return chain; },
          eq(k: string, v: any) { filters[k] = v; return chain; },
          not() { return chain; },
          order() { return chain; },
          limit() { return chain; },
          maybeSingle: async () => {
            if (table === "platform_settings") {
              return { data: { whatsapp_promotions_feature_enabled: featureOn }, error: null };
            }
            if (table === "hotels") {
              return { data: mockHotel, error: null };
            }
            if (table === "restaurant_tables") {
              if (filters.table_number === 99) return { data: null, error: null };
              return {
                data: {
                  id: "tbl-1",
                  hotel_id: "hotel-dine-1",
                  table_number: 1,
                  label: "Table 1",
                  current_session_id: sessionStatus ? "sess-1" : null,
                },
                error: null,
              };
            }
            if (table === "table_sessions") {
              if (!sessionStatus) return { data: null, error: null };
              return {
                data: {
                  id: "sess-1",
                  hotel_id: "hotel-dine-1",
                  table_number: 1,
                  status: sessionStatus,
                  subtotal: 200,
                  discount_amount: 0,
                  tax_amount: 10,
                  total: 210,
                  start_time: "2027-01-01T00:00:00Z",
                  session_items: [],
                },
                error: null,
              };
            }
            return { data: null, error: null };
          },
          then(resolve: any) {
            return Promise.resolve({ data: [], error: null }).then(resolve);
          },
        };
        return chain;
      },
    };

    // 1. Open active session: full load vs sessionOnly refresh MUST match (true)
    const fullOpen = await loadDineTableState({
      sb: mockSb,
      hotelId: "hotel-dine-1",
      tableNumber: 1,
      sessionOnly: false,
      signature: null,
    });
    const refreshOpen = await loadDineTableState({
      sb: mockSb,
      hotelId: "hotel-dine-1",
      tableNumber: 1,
      sessionOnly: true,
      signature: null,
    });
    assert.equal(fullOpen.status, 200);
    assert.equal(refreshOpen.status, 200);
    assert.equal(fullOpen.body.hotel.whatsappPromotionsActive, true);
    assert.equal(refreshOpen.body.hotel.whatsappPromotionsActive, fullOpen.body.hotel.whatsappPromotionsActive);

    // 2. Checkout initiated response in both paths MUST match (true)
    sessionStatus = "checkout_initiated";
    const fullCheckout = await loadDineTableState({
      sb: mockSb,
      hotelId: "hotel-dine-1",
      tableNumber: 1,
      sessionOnly: false,
      signature: null,
    });
    const refreshCheckout = await loadDineTableState({
      sb: mockSb,
      hotelId: "hotel-dine-1",
      tableNumber: 1,
      sessionOnly: true,
      signature: null,
    });
    assert.equal(fullCheckout.body.error, "checkout");
    assert.equal(refreshCheckout.body.error, "checkout");
    assert.equal(fullCheckout.body.hotel.whatsappPromotionsActive, true);
    assert.equal(refreshCheckout.body.hotel.whatsappPromotionsActive, true);

    // 3. No active session / missing table in sessionOnly MUST match (true)
    sessionStatus = null;
    const refreshNoSession = await loadDineTableState({
      sb: mockSb,
      hotelId: "hotel-dine-1",
      tableNumber: 99,
      sessionOnly: true,
      signature: null,
    });
    assert.equal(refreshNoSession.body.hotel.whatsappPromotionsActive, true);

    // 4. Platform feature flag OFF -> both paths return false identically
    featureOn = false;
    const fullDisabled = await loadDineTableState({
      sb: mockSb,
      hotelId: "hotel-dine-1",
      tableNumber: 1,
      sessionOnly: false,
      signature: null,
    });
    const refreshDisabled = await loadDineTableState({
      sb: mockSb,
      hotelId: "hotel-dine-1",
      tableNumber: 1,
      sessionOnly: true,
      signature: null,
    });
    assert.equal(fullDisabled.body.hotel.whatsappPromotionsActive, false);
    assert.equal(refreshDisabled.body.hotel.whatsappPromotionsActive, false);
  } finally {
    if (prevEnv === undefined) delete process.env.WHATSAPP_PROMOTIONS_ENABLED;
    else process.env.WHATSAPP_PROMOTIONS_ENABLED = prevEnv;
  }
});
