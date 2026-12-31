import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  getCustomerPhoneRequirement,
  isWhatsappBillReady,
  mapPublicHotel,
  sanitizePublicTableSession,
  type Hotel,
} from "../types";
import { normalizePhoneE164 } from "../phone";

function makeBaseHotel(overrides?: Partial<Hotel>): Hotel {
  return {
    id: "hotel-pr-1",
    name: "Spice Garden",
    owner_name: "Owner",
    owner_email: "owner@spice.test",
    owner_phone: "+919876500001",
    login_email: "login@spice.test",
    plan: "pro",
    status: "active",
    service_type: "dine_in",
    billing_amount: 999,
    tax_rate: 5,
    daily_order_sequence: 1,
    created_at: new Date().toISOString(),
    whatsapp_bill_enabled: false,
    whatsapp_provider_type: "platform",
    whatsapp_connection_status: "disconnected",
    whatsapp_paused: false,
    is_repeating_customer_discount_enabled: false,
    ...overrides,
  } as Hotel;
}

test("phoneRequired: matrix of WhatsApp bill toggle, connection, pause, and repeating discount", () => {
  // 1. Both settings OFF -> phoneRequired = false, reason null
  const bothOff = makeBaseHotel();
  assert.equal(isWhatsappBillReady(bothOff), false);
  assert.deepEqual(getCustomerPhoneRequirement(bothOff), {
    phoneRequired: false,
    phoneReasonText: null,
  });

  // 2. WhatsApp bill toggle ON, but disconnected / Mode B / paused -> NEVER promises WhatsApp bill!
  for (const brokenWa of [
    { whatsapp_bill_enabled: true, whatsapp_provider_type: "platform", whatsapp_connection_status: "disconnected" },
    { whatsapp_bill_enabled: true, whatsapp_provider_type: "custom", whatsapp_connection_status: "disconnected" },
    { whatsapp_bill_enabled: true, whatsapp_provider_type: "custom", whatsapp_connection_status: "needs_pin" },
    { whatsapp_bill_enabled: true, whatsapp_provider_type: "custom", whatsapp_connection_status: "error" },
    { whatsapp_bill_enabled: true, whatsapp_provider_type: "custom", whatsapp_connection_status: "connected", whatsapp_paused: true },
  ] as Partial<Hotel>[]) {
    const h = makeBaseHotel({ ...brokenWa, is_repeating_customer_discount_enabled: false });
    assert.equal(isWhatsappBillReady(h), false);
    assert.equal(getCustomerPhoneRequirement(h).phoneRequired, false);
    assert.equal(getCustomerPhoneRequirement(h).phoneReasonText, null);
  }

  // 3. Connected & unpaused WhatsApp bills ON, repeating discount OFF -> mentions ONLY WhatsApp bill
  const billOnly = makeBaseHotel({
    whatsapp_bill_enabled: true,
    whatsapp_provider_type: "custom",
    whatsapp_connection_status: "connected",
    whatsapp_paused: false,
    is_repeating_customer_discount_enabled: false,
  });
  const resBillOnly = getCustomerPhoneRequirement(billOnly);
  assert.equal(resBillOnly.phoneRequired, true);
  assert.match(resBillOnly.phoneReasonText || "", /WhatsApp/i);
  assert.equal(/loyalty|discount/i.test(resBillOnly.phoneReasonText || ""), false);

  // 4. Repeating discount ON, WhatsApp bills OFF -> mentions ONLY loyalty rewards
  const loyaltyOnly = makeBaseHotel({
    whatsapp_bill_enabled: false,
    is_repeating_customer_discount_enabled: true,
  });
  const resLoyaltyOnly = getCustomerPhoneRequirement(loyaltyOnly);
  assert.equal(resLoyaltyOnly.phoneRequired, true);
  assert.match(resLoyaltyOnly.phoneReasonText || "", /loyalty/i);
  assert.equal(/WhatsApp/i.test(resLoyaltyOnly.phoneReasonText || ""), false);

  // 5. Both ON & WhatsApp connected & unpaused -> mentions BOTH
  const bothOn = makeBaseHotel({
    whatsapp_bill_enabled: true,
    whatsapp_provider_type: "custom",
    whatsapp_connection_status: "connected",
    whatsapp_paused: false,
    is_repeating_customer_discount_enabled: true,
  });
  const resBoth = getCustomerPhoneRequirement(bothOn);
  assert.equal(resBoth.phoneRequired, true);
  assert.match(resBoth.phoneReasonText || "", /WhatsApp/i);
  assert.match(resBoth.phoneReasonText || "", /loyalty/i);
});

test("mapPublicHotel and sanitizePublicTableSession expose only safe flags without leaking other settings or phone PII", () => {
  const pub = mapPublicHotel(
    makeBaseHotel({
      whatsapp_bill_enabled: true,
      whatsapp_provider_type: "custom",
      whatsapp_connection_status: "connected",
      is_repeating_customer_discount_enabled: true,
      whatsapp_access_token_enc: "enc:v1:secret",
      kitchen_pin: "123456",
    })
  );

  assert.equal(pub.phoneRequired, true);
  assert.ok(pub.phoneReasonText);
  assert.equal("isRepeatingCustomerDiscountEnabled" in pub, false);
  assert.equal("whatsappBillEnabled" in pub, false);
  assert.equal("whatsapp_bill_enabled" in pub, false);
  assert.equal("whatsappConnectionStatus" in pub, false);
  assert.equal("whatsappPaused" in pub, false);
  assert.equal("kitchenPin" in pub, false);

  const withPhone = sanitizePublicTableSession({
    id: "s1",
    customerPhone: "+919876543210",
    customerName: "Rahul",
    status: "open",
  });
  assert.equal(withPhone.hasCustomerPhone, true);
  assert.equal("customerPhone" in withPhone, false);

  const withoutPhone = sanitizePublicTableSession({
    id: "s2",
    customerPhone: null,
    status: "open",
  });
  assert.equal(withoutPhone.hasCustomerPhone, false);
});

test("phone validation accepts 10-digit Indian and international numbers, rejects invalid, and keeps offers unticked", () => {
  assert.equal(normalizePhoneE164("9876543210"), "+919876543210");
  assert.equal(normalizePhoneE164("09876543210"), "+919876543210");
  assert.equal(normalizePhoneE164("+1 (555) 669-4031"), "+15556694031");
  assert.equal(normalizePhoneE164("+44 7911 123456"), "+447911123456");
  assert.equal(normalizePhoneE164("12345"), null);
  assert.equal(normalizePhoneE164("0000000000"), null);

  // Order APIs enforce phoneRequired & allow adding items to session that already has a phone; staff routes stay open
  const dineOrderApi = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/dine/[hotelId]/[tableNumber]/order/route.ts"),
    "utf8"
  );
  assert.equal(dineOrderApi.includes("getCustomerPhoneRequirement"), true);
  assert.equal(dineOrderApi.includes("existingSessionHasPhone"), true);
  assert.equal(dineOrderApi.includes("phone_required"), true);

  const qsOrderApi = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/quick-service/[hotelId]/order/route.ts"),
    "utf8"
  );
  assert.equal(qsOrderApi.includes("getCustomerPhoneRequirement"), true);
  assert.equal(qsOrderApi.includes("normalizedCustomerPhone"), true);

  for (const staffRel of [
    "src/app/api/staff/order/route.ts",
    "src/app/api/hotel/sessions/route.ts",
    "src/app/api/hotel/sessions/[id]/items/route.ts",
  ]) {
    const staffCode = fs.readFileSync(path.join(process.cwd(), staffRel), "utf8");
    assert.equal(staffCode.includes("phoneRequired"), false, `${staffRel} must not block staff/POS orders`);
  }

  // UI opt-in checkboxes remain strictly unticked (false) by default
  const dineUi = fs.readFileSync(
    path.join(process.cwd(), "src/app/dine/[hotelId]/[tableNumber]/DineClient.tsx"),
    "utf8"
  );
  const qsUi = fs.readFileSync(
    path.join(process.cwd(), "src/app/dine/[hotelId]/QuickServiceClient.tsx"),
    "utf8"
  );
  assert.equal(dineUi.includes("useState(false)"), true);
  assert.equal(dineUi.includes("whatsappOptIn"), true);
  assert.equal(qsUi.includes("setQsWhatsappOptIn"), true);
  assert.equal(qsUi.includes("useState(false)"), true);
});
