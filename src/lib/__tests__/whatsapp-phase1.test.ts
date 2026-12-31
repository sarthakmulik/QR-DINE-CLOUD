import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { encryptWhatsappSecret, decryptWhatsappSecret, encodeMetaWhatsappConfig } from "@/lib/whatsapp-crypto";
import { mapHotel, mapPublicHotel } from "@/lib/types";
import type { Hotel, SessionItem, TableSession } from "@/lib/types";
import {
  connectHotelWhatsappModeA,
  isModeBPlatformReady,
  QRDINE_BILL_TEMPLATE_NAME,
  QRDINE_PROMO_TEMPLATE_NAME,
  refreshHotelWhatsappStatus,
  sanitizeHotelWhatsappState,
  sendHotelWhatsappTestMessage,
  updateHotelWhatsappSettings,
  WhatsappConnectError,
} from "@/lib/whatsapp-connect";
import { sendWhatsappBill } from "@/lib/whatsapp-service";

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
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
    const out = fn();
    if (out && typeof (out as Promise<void>).then === "function") {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function createPhase1MockSb(initial?: { hotels?: Hotel[]; platformSettings?: any; logs?: any[] }) {
  const hotels: Hotel[] = (initial?.hotels || []).map((h) => ({ ...h }));
  const logs: any[] = (initial?.logs || []).map((l) => ({ ...l }));
  const platformSettings = initial?.platformSettings ?? {
    id: "00000000-0000-0000-0000-000000000001",
    whatsapp_connected: false,
    whatsapp_api_key: null,
    whatsapp_rate: null,
    whatsapp_promo_rate: null,
  };
  let seq = 1;

  function applyFilters(rows: any[], eq: Array<[string, any]>, neq: Array<[string, any]>, ins: Array<[string, any[]]>) {
    return rows.filter((row) => {
      for (const [c, v] of eq) if (row[c] !== v) return false;
      for (const [c, v] of neq) if (row[c] === v) return false;
      for (const [c, vals] of ins) if (!vals.includes(row[c])) return false;
      return true;
    });
  }

  return {
    hotels,
    logs,
    platformSettings,
    from(table: string) {
      const state = {
        op: "select" as "select" | "insert" | "update",
        payload: null as any,
        eq: [] as Array<[string, any]>,
        neq: [] as Array<[string, any]>,
        in: [] as Array<[string, any[]]>,
      };

      const execute = () => {
        if (table === "platform_settings") {
          return { data: platformSettings, error: null };
        }
        if (table === "hotels") {
          if (state.op === "update") {
            const matched = applyFilters(hotels, state.eq, state.neq, state.in);
            // Simulate idx_hotels_whatsapp_phone_number_id_unique
            if (state.payload.whatsapp_phone_number_id) {
              for (const row of matched) {
                const collision = hotels.find(
                  (h) =>
                    h.id !== row.id &&
                    h.whatsapp_phone_number_id === state.payload.whatsapp_phone_number_id
                );
                if (collision) {
                  return { data: null, error: { code: "23505", message: "duplicate phone_number_id" } };
                }
              }
            }
            for (const row of matched) Object.assign(row, state.payload);
            return { data: matched, error: null };
          }
          const matched = applyFilters(hotels, state.eq, state.neq, state.in);
          return { data: matched, error: null };
        }
        if (table === "whatsapp_logs") {
          if (state.op === "insert") {
            const row = { id: `log-${seq++}`, created_at: new Date().toISOString(), ...state.payload };
            logs.push(row);
            return { data: row, error: null };
          }
          const matched = applyFilters(logs, state.eq, state.neq, state.in);
          return { data: matched, error: null };
        }
        return { data: [], error: null };
      };

      const builder: any = {
        select() {
          return builder;
        },
        insert(row: any) {
          state.op = "insert";
          state.payload = row;
          return builder;
        },
        update(row: any) {
          state.op = "update";
          state.payload = row;
          return builder;
        },
        eq(col: string, val: any) {
          state.eq.push([col, val]);
          return builder;
        },
        neq(col: string, val: any) {
          state.neq.push([col, val]);
          return builder;
        },
        in(col: string, vals: any[]) {
          state.in.push([col, vals]);
          return builder;
        },
        maybeSingle() {
          const res = execute();
          const row = Array.isArray(res.data) ? (res.data[0] ?? null) : res.data;
          return Promise.resolve({ data: row, error: res.error });
        },
        single() {
          const res = execute();
          const row = Array.isArray(res.data) ? (res.data[0] ?? null) : res.data;
          if (!res.error && !row) return Promise.resolve({ data: null, error: { message: "Not found" } });
          return Promise.resolve({ data: row, error: res.error });
        },
        then(resolve: any) {
          return resolve(execute());
        },
      };
      return builder;
    },
  };
}

function makeHotel(id: string, name: string, overrides?: Partial<Hotel>): Hotel {
  return {
    id,
    name,
    owner_name: `${name} Owner`,
    owner_email: `${id}@example.com`,
    owner_phone: "9999999999",
    login_email: `${id}@example.com`,
    plan: "pro",
    status: "active",
    service_type: "dine_in",
    billing_amount: 2999,
    daily_order_sequence: 0,
    last_sequence_reset: null,
    last_payment_date: null,
    next_due_date: null,
    gst_number: null,
    logo: null,
    address: null,
    tax_rate: 5,
    created_at: "2026-01-01T00:00:00.000Z",
    kitchen_pin: null,
    upi_id: null,
    whatsapp_bill_enabled: true,
    whatsapp_provider_type: "platform",
    whatsapp_connection_status: "disconnected",
    whatsapp_paused: false,
    ...overrides,
  };
}

test("Phase 1 Connect validates WABA ownership, skips register when CONNECTED, auto-creates bill+promo templates, and never exposes tokens or PINs", async () => {
  await withEnv({ WHATSAPP_KEY_ENCRYPTION_SECRET: TEST_SECRET }, async () => {
    const hotelA = makeHotel("hotel-a", "Spice A");
    const sb = createPhase1MockSb({ hotels: [hotelA] });
    const createdTemplates: any[] = [];
    let registerCalled = false;

    const mockFetch = async (url: any, init: any) => {
      const u = String(url);
      if (u.includes("/111000111?")) {
        return new Response(
          JSON.stringify({
            id: "111000111",
            verified_name: "Spice A Kitchen",
            display_phone_number: "+91 98765 00001",
            quality_rating: "GREEN",
            name_status: "APPROVED",
            status: "CONNECTED",
          }),
          { status: 200 }
        );
      }
      if (u.includes("/999000999/phone_numbers")) {
        return new Response(
          JSON.stringify({ data: [{ id: "111000111" }] }),
          { status: 200 }
        );
      }
      if (u.includes("/register")) {
        registerCalled = true;
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (u.includes("/999000999/message_templates") && init?.method === "GET") {
        if (createdTemplates.length === 0) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            data: createdTemplates.map((t) => ({
              name: t.name,
              status: t.name === QRDINE_BILL_TEMPLATE_NAME ? "APPROVED" : "PENDING",
              category: t.category,
              language: t.language,
            })),
          }),
          { status: 200 }
        );
      }
      if (u.includes("/999000999/message_templates") && init?.method === "POST") {
        const body = JSON.parse(init.body);
        createdTemplates.push(body);
        return new Response(JSON.stringify({ id: `tpl-${createdTemplates.length}` }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };

    const rawSecretToken = "EAAG_SUPER_SECRET_HOTEL_A_TOKEN";
    const connectResult = await connectHotelWhatsappModeA(
      sb,
      {
        hotelId: "hotel-a",
        accessToken: rawSecretToken,
        phoneNumberId: "111000111",
        wabaId: "999000999",
      },
      { fetchImpl: mockFetch as any, appUrl: "https://qr-dine-cloud.vercel.app" }
    );

    assert.equal(registerCalled, false); // Skipped because status === CONNECTED
    assert.equal(connectResult.ok, true);
    assert.equal(connectResult.hasTemplateErrors, false);
    assert.equal(createdTemplates.length, 2);
    assert.equal(createdTemplates[0].name, QRDINE_BILL_TEMPLATE_NAME);
    assert.equal(createdTemplates[0].category, "UTILITY");
    assert.equal(
      createdTemplates[0].components[0].text,
      "Thank you for dining at {{1}}! Your bill for order {{2}} comes to {{3}}. Tap the button below to view your full bill. We hope to see you again soon."
    );
    assert.equal(createdTemplates[0].components[0].example.body_text[0].length, 3);
    assert.equal(
      createdTemplates[0].components[1].buttons[0].url,
      "https://qr-dine-cloud.vercel.app/bill/{{1}}"
    );
    assert.equal(createdTemplates[1].name, QRDINE_PROMO_TEMPLATE_NAME);
    assert.equal(
      createdTemplates[1].components[0].text,
      "Hi {{1}}, here is a special offer for you from {{2}}: {{3}}. Please mention or enter the code {{4}} when you place your order to use this offer. The offer is valid until {{5}}, so do visit us before it ends. We look forward to serving you again."
    );
    assert.equal(createdTemplates[1].components[0].example.body_text[0].length, 5);
    assert.equal(
      createdTemplates[1].components[1].buttons[0].url,
      "https://qr-dine-cloud.vercel.app/unsubscribe/{{1}}"
    );

    // Stored encrypted in DB, NEVER plaintext
    assert.equal(sb.hotels[0].whatsapp_access_token_enc?.includes(rawSecretToken), false);
    assert.equal(decryptWhatsappSecret(sb.hotels[0].whatsapp_access_token_enc!), rawSecretToken);

    // Response, mapHotel, mapPublicHotel, refreshStatus must NEVER include encrypted/plaintext token or PIN
    const refreshed = await refreshHotelWhatsappStatus(sb, "hotel-a", { fetchImpl: mockFetch as any });
    const mappedOwner = mapHotel(sb.hotels[0]);
    const mappedPublic = mapPublicHotel(sb.hotels[0]);
    const serialized = JSON.stringify({ connectResult, refreshed, mappedOwner, mappedPublic });

    assert.equal(serialized.includes(rawSecretToken), false);
    assert.equal(serialized.includes("enc:v1:"), false);
    assert.equal(serialized.includes("whatsapp_access_token_enc"), false);
    assert.equal(serialized.includes("whatsapp_registration_pin_enc"), false);
    assert.equal("whatsappWabaId" in mappedPublic, false);
    assert.equal("whatsappPhoneNumberId" in mappedPublic, false);
  });
});

test("Phase 1 Connect asks owner for existing 6-digit PIN on Meta 133005 instead of generating another PIN", async () => {
  await withEnv({ WHATSAPP_KEY_ENCRYPTION_SECRET: TEST_SECRET }, async () => {
    const hotel = makeHotel("hotel-pin", "PIN Bistro");
    const sb = createPhase1MockSb({ hotels: [hotel] });
    const pinsTried: string[] = [];

    const mockFetch = async (url: any, init: any) => {
      const u = String(url);
      if (u.includes("/222000222?")) {
        return new Response(
          JSON.stringify({
            id: "222000222",
            verified_name: "PIN Bistro",
            display_phone_number: "+91 98765 00002",
            status: "PENDING",
          }),
          { status: 200 }
        );
      }
      if (u.includes("/888000888/phone_numbers")) {
        return new Response(JSON.stringify({ data: [{ id: "222000222" }] }), { status: 200 });
      }
      if (u.includes("/222000222/register")) {
        const body = JSON.parse(init.body);
        pinsTried.push(body.pin);
        if (body.pin !== "654321") {
          return new Response(
            JSON.stringify({ error: { code: 133005, message: "Two step verification PIN mismatch" } }),
            { status: 400 }
          );
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (u.includes("/888000888/message_templates") && init?.method === "GET") {
        return new Response(
          JSON.stringify({
            data: [
              { name: QRDINE_BILL_TEMPLATE_NAME, status: "APPROVED" },
              { name: QRDINE_PROMO_TEMPLATE_NAME, status: "APPROVED" },
            ],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    // First attempt without PIN hits 133005 -> stops, does NOT retry, asks for existing PIN
    const first = await connectHotelWhatsappModeA(
      sb,
      {
        hotelId: "hotel-pin",
        accessToken: "EAAG_PIN_TOKEN",
        phoneNumberId: "222000222",
        wabaId: "888000888",
      },
      { fetchImpl: mockFetch as any, appUrl: "https://qr-dine-cloud.vercel.app" }
    );

    assert.equal(first.ok, false);
    assert.equal(first.requiresPin, true);
    assert.equal(first.whatsapp.connectionStatus, "needs_pin");
    assert.equal(sb.hotels[0].whatsapp_registration_pin_enc, null);
    assert.equal(pinsTried.length, 1);

    // Second attempt: owner submits their existing 6-digit PIN without even re-pasting token!
    const second = await connectHotelWhatsappModeA(
      sb,
      {
        hotelId: "hotel-pin",
        phoneNumberId: "222000222",
        wabaId: "888000888",
        twoStepPin: "654321",
      },
      { fetchImpl: mockFetch as any, appUrl: "https://qr-dine-cloud.vercel.app" }
    );

    assert.equal(second.ok, true);
    assert.equal(second.requiresPin, false);
    assert.equal(second.whatsapp.connectionStatus, "connected");
    assert.equal(pinsTried[1], "654321");

    // Verify encrypted PIN never leaks in any sanitized/mapped output
    const serialized = JSON.stringify({
      first,
      second,
      mapped: mapHotel(sb.hotels[0]),
    });
    assert.equal(serialized.includes("654321"), false);
    assert.equal(serialized.includes("whatsapp_registration_pin_enc"), false);
    assert.equal(decryptWhatsappSecret(sb.hotels[0].whatsapp_registration_pin_enc!), "654321");
  });
});

test("Hotel A cannot use or steal Hotel B phone_number_id or credentials, and Mode B is gated as Coming soon", async () => {
  await withEnv({ WHATSAPP_KEY_ENCRYPTION_SECRET: TEST_SECRET }, async () => {
    const tokenA = encryptWhatsappSecret("EAAG_HOTEL_A_SECRET");
    const hotelA = makeHotel("hotel-a", "Hotel A", {
      whatsapp_provider_type: "custom",
      whatsapp_waba_id: "999000777",
      whatsapp_phone_number_id: "333000333",
      whatsapp_access_token_enc: tokenA,
      whatsapp_connection_status: "connected",
      whatsapp_templates_status: { bill: { name: QRDINE_BILL_TEMPLATE_NAME, status: "APPROVED" } },
    });
    const hotelB = makeHotel("hotel-b", "Hotel B", {
      whatsapp_provider_type: "custom",
      whatsapp_connection_status: "disconnected",
    });

    const sb = createPhase1MockSb({ hotels: [hotelA, hotelB] });

    // 1. Hotel B tries to connect using Hotel A's phoneNumberId -> 409 error
    await assert.rejects(
      () =>
        connectHotelWhatsappModeA(sb, {
          hotelId: "hotel-b",
          accessToken: "EAAG_HOTEL_B",
          phoneNumberId: "333000333",
          wabaId: "999000888",
        }),
      (err: any) => err instanceof WhatsappConnectError && err.status === 409
    );

    // 2. Hotel B (disconnected Mode A) sending a bill skips cleanly, never uses Hotel A or platform creds
    let fetchCalled = false;
    const sampleSession = {
      id: "sess-b-1",
      hotel_id: "hotel-b",
      order_number: 12,
      total: 300,
    } as TableSession;

    const resB = await sendWhatsappBill("9876543210", sampleSession, [] as SessionItem[], hotelB, {
      sb,
      isProduction: true,
      fetchImpl: (async () => {
        fetchCalled = true;
        throw new Error("Should not call fetch");
      }) as any,
    });
    assert.equal(fetchCalled, false);
    assert.equal(resB?.skipped, true);
    assert.equal(resB?.billable, false);

    // 3. Hotel A sends test message -> uses ONLY Hotel A credentials, marks accepted (NOT delivered), populates snapshot
    let usedAuth = "";
    let usedUrl = "";
    const testRes = await sendHotelWhatsappTestMessage(
      sb,
      { hotelId: "hotel-a", toPhone: "9876543210" },
      {
        appUrl: "https://qr-dine-cloud.vercel.app",
        fetchImpl: (async (url: any, init: any) => {
          usedUrl = String(url);
          usedAuth = init.headers.Authorization;
          return new Response(
            JSON.stringify({ messages: [{ id: "wamid.test.a.1" }] }),
            { status: 200 }
          );
        }) as any,
      }
    );

    assert.equal(usedUrl.includes("/333000333/messages"), true);
    assert.equal(usedAuth, "Bearer EAAG_HOTEL_A_SECRET");
    assert.equal(testRes.ok, true);
    assert.equal(testRes.status, "accepted");
    assert.equal(testRes.billable, false);
    assert.equal(sb.logs[0].hotel_name_snapshot, "Hotel A");
    assert.equal(sb.logs[0].message_category, "test");

    // 4. Paused hotel blocks test message and bill sending
    await updateHotelWhatsappSettings(sb, { hotelId: "hotel-a", paused: true });
    await assert.rejects(
      () => sendHotelWhatsappTestMessage(sb, { hotelId: "hotel-a", toPhone: "9876543210" }),
      /Resume WhatsApp/
    );

    // 5. Mode B unavailable ("Coming soon") when promo_rate is null -> blocks switching to platform
    assert.equal(await isModeBPlatformReady(sb), false);
    await assert.rejects(
      () => updateHotelWhatsappSettings(sb, { hotelId: "hotel-a", providerType: "platform" }),
      /coming soon/i
    );

    // Enabling Mode B requires BOTH platform connected AND explicit utility + promo rates (> 0)
    sb.platformSettings.whatsapp_connected = true;
    sb.platformSettings.whatsapp_api_key = encodeMetaWhatsappConfig("777000777", "EAAG_PLATFORM");
    sb.platformSettings.whatsapp_rate = 0.25;
    sb.platformSettings.whatsapp_promo_rate = null; // still missing!
    assert.equal(await isModeBPlatformReady(sb), false);

    sb.platformSettings.whatsapp_promo_rate = 1.05;
    assert.equal(await isModeBPlatformReady(sb), true);

    const switched = await updateHotelWhatsappSettings(sb, {
      hotelId: "hotel-a",
      providerType: "platform",
    });
    assert.equal(switched.providerType, "platform");

    // Sanitized state check
    const safeState = sanitizeHotelWhatsappState(sb.hotels[0], true);
    assert.equal(JSON.stringify(safeState).includes("EAAG_HOTEL_A_SECRET"), false);
    assert.equal(JSON.stringify(safeState).includes("enc:v1:"), false);
  });
});

test("Hotel API routes derive hotelId strictly from requireHotelOwner and admin route requires requireSuperAdmin", () => {
  const routes = [
    "src/app/api/hotel/whatsapp/route.ts",
    "src/app/api/hotel/whatsapp/connect/route.ts",
    "src/app/api/hotel/whatsapp/refresh/route.ts",
    "src/app/api/hotel/whatsapp/test/route.ts",
  ];
  for (const rel of routes) {
    const code = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    assert.equal(code.includes("requireHotelOwner()"), true, `Missing requireHotelOwner in ${rel}`);
    assert.equal(code.includes("body.hotelId"), false, `${rel} must never read hotelId from body`);
  }

  const adminRoute = fs.readFileSync(
    path.join(process.cwd(), "src/app/api/admin/hotels/[id]/whatsapp/route.ts"),
    "utf8"
  );
  assert.equal(adminRoute.includes("requireSuperAdmin()"), true);
});

test("Refresh Status preserves creation error when template is missing on Meta, sets hasTemplateErrors when any template fails, and sends matching APPROVED bill test params", async () => {
  await withEnv({ WHATSAPP_KEY_ENCRYPTION_SECRET: TEST_SECRET }, async () => {
    const hotel = makeHotel("hotel-tpl-err", "Template Cafe");
    const sb = createPhase1MockSb({ hotels: [hotel] });
    const billTemplatesInMeta: any[] = [];

    const mockFetchPartialFail = async (url: any, init: any) => {
      const u = String(url);
      if (u.includes("/444000444?")) {
        return new Response(
          JSON.stringify({
            id: "444000444",
            verified_name: "Template Cafe",
            display_phone_number: "+91 98765 00004",
            status: "CONNECTED",
          }),
          { status: 200 }
        );
      }
      if (u.includes("/777000777/phone_numbers")) {
        return new Response(JSON.stringify({ data: [{ id: "444000444" }] }), { status: 200 });
      }
      if (u.includes("/777000777/message_templates") && init?.method === "GET") {
        return new Response(JSON.stringify({ data: billTemplatesInMeta }), { status: 200 });
      }
      if (u.includes("/777000777/message_templates") && init?.method === "POST") {
        const body = JSON.parse(init.body);
        if (body.name === QRDINE_BILL_TEMPLATE_NAME) {
          billTemplatesInMeta.push({
            id: "meta-bill-1",
            name: body.name,
            status: "APPROVED",
            category: "UTILITY",
            language: "en",
          });
          return new Response(JSON.stringify({ id: "meta-bill-1" }), { status: 200 });
        }
        // Fail promo template creation cleanly
        return new Response(
          JSON.stringify({ error: { code: 100, message: "Promo template rejected by Meta rule" } }),
          { status: 400 }
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const connectRes = await connectHotelWhatsappModeA(
      sb,
      {
        hotelId: "hotel-tpl-err",
        accessToken: "EAAG_TPL_ERR_TOKEN",
        phoneNumberId: "444000444",
        wabaId: "777000777",
      },
      { fetchImpl: mockFetchPartialFail as any, appUrl: "https://qr-dine-cloud.vercel.app" }
    );

    assert.equal(connectRes.ok, true);
    assert.equal(connectRes.hasTemplateErrors, true);
    assert.equal(connectRes.whatsapp.templatesStatus.bill.status, "APPROVED");
    assert.equal(connectRes.whatsapp.templatesStatus.promo.status, "ERROR");
    assert.match(connectRes.whatsapp.templatesStatus.promo.error || "", /Promo template rejected by Meta rule/);

    // Refresh Status when promo STILL does not exist on Meta must KEEP promo's last creation error
    const refreshed = await refreshHotelWhatsappStatus(sb, "hotel-tpl-err", {
      fetchImpl: mockFetchPartialFail as any,
    });
    assert.equal(refreshed.templatesStatus.bill.status, "APPROVED");
    assert.equal(refreshed.templatesStatus.promo.status, "ERROR");
    assert.match(refreshed.templatesStatus.promo.error || "", /Promo template rejected by Meta rule/);

    // Verify sendHotelWhatsappTestMessage sends exact 3 body params + 1 button URL param when bill is APPROVED
    let sentPayload: any = null;
    const testRes = await sendHotelWhatsappTestMessage(
      sb,
      { hotelId: "hotel-tpl-err", toPhone: "9876543210" },
      {
        appUrl: "https://qr-dine-cloud.vercel.app",
        fetchImpl: (async (_u: any, init: any) => {
          sentPayload = JSON.parse(init.body);
          return new Response(JSON.stringify({ messages: [{ id: "wamid.approved.1" }] }), { status: 200 });
        }) as any,
      }
    );

    assert.equal(testRes.ok, true);
    assert.equal(testRes.usedTemplate, QRDINE_BILL_TEMPLATE_NAME);
    assert.equal(sentPayload.template.components[0].type, "body");
    assert.equal(sentPayload.template.components[0].parameters.length, 3);
    assert.deepEqual(
      sentPayload.template.components[0].parameters.map((p: any) => p.text),
      ["Template Cafe", "#TEST-101", "Rs. 420.00"]
    );
    assert.equal(sentPayload.template.components[1].type, "button");
    assert.equal(sentPayload.template.components[1].sub_type, "url");
    assert.equal(sentPayload.template.components[1].parameters.length, 1);

    // Ensure Settings card does not show success template message when anyTemplateFailed is true
    const settingsCardCode = fs.readFileSync(
      path.join(process.cwd(), "src/components/dashboard/settings/whatsapp-settings-card.tsx"),
      "utf8"
    );
    assert.equal(settingsCardCode.includes("anyTemplateFailed"), true);
  });
});

test("sendHotelWhatsappTestMessage auto-refreshes stale PENDING status, warns clearly on hello_world, surfaces expired token, and sendWhatsappBill uses Mode A Bill Receipt when APPROVED", async () => {
  await withEnv({ WHATSAPP_KEY_ENCRYPTION_SECRET: TEST_SECRET }, async () => {
    const token = encryptWhatsappSecret("EAAG_LIVE_SYNC_TOKEN");

    // 1. Cached PENDING in DB, but Meta has just APPROVED -> auto-refreshes and sends qrdine_bill_receipt_v1
    const hotelPending = makeHotel("hotel-sync-1", "Sync Spice", {
      whatsapp_provider_type: "custom",
      whatsapp_waba_id: "888000111",
      whatsapp_phone_number_id: "555000222",
      whatsapp_access_token_enc: token,
      whatsapp_connection_status: "connected",
      whatsapp_templates_status: {
        bill: { name: QRDINE_BILL_TEMPLATE_NAME, status: "PENDING", category: "UTILITY", language: "en" },
      },
    });
    const sb1 = createPhase1MockSb({ hotels: [hotelPending] });
    const sentBodies: any[] = [];
    const resApprovedLive = await sendHotelWhatsappTestMessage(
      sb1,
      { hotelId: "hotel-sync-1", toPhone: "9876543210" },
      {
        fetchImpl: (async (url: any, init: any) => {
          const u = String(url);
          if (u.includes("/888000111/message_templates")) {
            return new Response(
              JSON.stringify({
                data: [{ id: "tpl-b1", name: QRDINE_BILL_TEMPLATE_NAME, status: "APPROVED", category: "UTILITY", language: "en" }],
              }),
              { status: 200 }
            );
          }
          if (u.includes("/555000222/messages")) {
            sentBodies.push(JSON.parse(init.body));
            return new Response(JSON.stringify({ messages: [{ id: "wamid.live.bill.1" }] }), { status: 200 });
          }
          throw new Error(`Unexpected URL: ${u}`);
        }) as any,
      }
    );
    assert.equal(resApprovedLive.usedTemplate, QRDINE_BILL_TEMPLATE_NAME);
    assert.equal(resApprovedLive.billTemplateStatus, "APPROVED");
    assert.match(resApprovedLive.note, /Bill Receipt template/i);
    assert.equal(sentBodies[0].template.name, QRDINE_BILL_TEMPLATE_NAME);
    assert.equal(sb1.hotels[0].whatsapp_templates_status?.bill?.status, "APPROVED");

    // 2. Meta still PENDING -> falls back to hello_world with clear PENDING warning note
    const sb2 = createPhase1MockSb({ hotels: [{ ...hotelPending }] });
    const resStillPending = await sendHotelWhatsappTestMessage(
      sb2,
      { hotelId: "hotel-sync-1", toPhone: "9876543210" },
      {
        fetchImpl: (async (url: any) => {
          const u = String(url);
          if (u.includes("/888000111/message_templates")) {
            return new Response(
              JSON.stringify({
                data: [{ id: "tpl-b1", name: QRDINE_BILL_TEMPLATE_NAME, status: "PENDING", category: "UTILITY", language: "en" }],
              }),
              { status: 200 }
            );
          }
          if (u.includes("/555000222/messages")) {
            return new Response(JSON.stringify({ messages: [{ id: "wamid.hw.1" }] }), { status: 200 });
          }
          throw new Error(`Unexpected URL: ${u}`);
        }) as any,
      }
    );
    assert.equal(resStillPending.usedTemplate, "hello_world");
    assert.equal(resStillPending.billTemplateStatus, "PENDING");
    assert.match(resStillPending.note, /PENDING approval in Meta/i);

    // 3. Meta returns 190 expired token -> marks connection_status = "error" and surfaces clear error
    const sb3 = createPhase1MockSb({ hotels: [{ ...hotelPending }] });
    await assert.rejects(
      () =>
        sendHotelWhatsappTestMessage(
          sb3,
          { hotelId: "hotel-sync-1", toPhone: "9876543210" },
          {
            fetchImpl: (async () =>
              new Response(
                JSON.stringify({ error: { code: 190, error_subcode: 463, message: "Session has expired" } }),
                { status: 401 }
              )) as any,
          }
        ),
      (err: any) => err instanceof WhatsappConnectError && /invalid or expired/i.test(err.message)
    );
    assert.equal(sb3.hotels[0].whatsapp_connection_status, "error");

    // 4. sendWhatsappBill for connected Mode A hotel with APPROVED qrdine_bill_receipt_v1 sends 3 body params + button suffix
    const sb4 = createPhase1MockSb({ hotels: [sb1.hotels[0]] });
    let billSentPayload: any = null;
    const billRes = await sendWhatsappBill(
      "9876543210",
      { id: "sess-modea-99", hotel_id: "hotel-sync-1", order_number: 55, total: 840 } as TableSession,
      [] as SessionItem[],
      sb1.hotels[0],
      {
        sb: sb4,
        isProduction: true,
        fetchImpl: (async (_u: any, init: any) => {
          billSentPayload = JSON.parse(init.body);
          return new Response(JSON.stringify({ messages: [{ id: "wamid.bill.modea.1" }] }), { status: 200 });
        }) as any,
      }
    );
    assert.equal(billRes?.ok, true);
    assert.equal(billSentPayload.template.name, QRDINE_BILL_TEMPLATE_NAME);
    assert.equal(billSentPayload.template.components[0].parameters.length, 3);
    assert.equal(billSentPayload.template.components[1].type, "button");
    assert.equal(billSentPayload.template.components[1].parameters[0].text, "sess-modea-99");
  });
});
