import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  decodeMetaWhatsappConfig,
  decryptWhatsappSecret,
  encodeMetaWhatsappConfig,
  encryptWhatsappSecret,
  isEncryptedWhatsappSecret,
  parseStoredMetaWhatsappConfig,
} from "@/lib/whatsapp-crypto";
import { mapHotel, sanitizePlatformSettings } from "@/lib/types";
import type { Hotel, SessionItem, TableSession } from "@/lib/types";
import {
  DEFAULT_META_GRAPH_API_VERSION,
  resolveWhatsappGateway,
  sendWhatsappBill,
  sendWhatsappTemplateMessage,
} from "@/lib/whatsapp-service";
import {
  BILLABLE_WHATSAPP_STATUSES,
  calculateWhatsappCost,
  getBillableWhatsappUsage,
} from "@/lib/whatsapp-billing";
import {
  handleMetaWebhookGet,
  handleMetaWebhookPost,
  processMetaWebhookPayload,
} from "@/lib/meta-webhook";
import { GET as billingCronGet } from "@/app/api/cron/billing-reminders/route";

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

function createMockWhatsappSb(options?: {
  platformApiKey?: string | null;
  logs?: any[];
  webhookEvents?: any[];
}) {
  const logs: any[] = options?.logs ? options.logs.map((r) => ({ ...r })) : [];
  const webhookEvents: any[] = options?.webhookEvents
    ? options.webhookEvents.map((r) => ({ ...r }))
    : [];
  const platformApiKey = options?.platformApiKey ?? null;
  let seq = 1;

  function applyFilters(rows: any[], eq: Array<[string, any]>, neq: Array<[string, any]>, ins: Array<[string, any[]]>, gtes: Array<[string, string]>) {
    return rows.filter((row) => {
      for (const [c, v] of eq) if (row[c] !== v) return false;
      for (const [c, v] of neq) if (row[c] === v) return false;
      for (const [c, vals] of ins) if (!vals.includes(row[c])) return false;
      for (const [c, val] of gtes) {
        if (new Date(row[c]).getTime() < new Date(val).getTime()) return false;
      }
      return true;
    });
  }

  return {
    logs,
    webhookEvents,
    from(table: string) {
      const state = {
        op: "select" as "select" | "insert" | "update" | "upsert",
        payload: null as any,
        upsertOpts: null as any,
        eq: [] as Array<[string, any]>,
        neq: [] as Array<[string, any]>,
        in: [] as Array<[string, any[]]>,
        gte: [] as Array<[string, string]>,
      };

      const targetArray = () =>
        table === "whatsapp_logs"
          ? logs
          : table === "whatsapp_webhook_events"
            ? webhookEvents
            : [];

      const execute = () => {
        if (table === "platform_settings") {
          return {
            data: platformApiKey
              ? {
                  id: "00000000-0000-0000-0000-000000000001",
                  whatsapp_api_key: platformApiKey,
                }
              : null,
            error: null,
          };
        }

        const arr = targetArray();

        if (state.op === "insert") {
          const row = {
            id: `row-${seq++}`,
            created_at: new Date().toISOString(),
            ...state.payload,
          };
          arr.push(row);
          return { data: row, error: null };
        }

        if (state.op === "upsert" && table === "whatsapp_webhook_events") {
          const existingIdx = arr.findIndex(
            (r) =>
              r.provider_message_id === state.payload.provider_message_id &&
              r.phone_number_id === state.payload.phone_number_id
          );
          if (existingIdx >= 0) {
            if (!state.upsertOpts?.ignoreDuplicates) {
              arr[existingIdx] = { ...arr[existingIdx], ...state.payload };
            }
            return { data: arr[existingIdx], error: null };
          }
          const created = { created_at: new Date().toISOString(), ...state.payload };
          arr.push(created);
          return { data: created, error: null };
        }

        if (state.op === "update") {
          const matched = applyFilters(arr, state.eq, state.neq, state.in, state.gte);
          for (const row of matched) {
            Object.assign(row, state.payload);
          }
          return { data: matched, error: null };
        }

        const matched = applyFilters(arr, state.eq, state.neq, state.in, state.gte);
        return { data: matched, error: null };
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
        upsert(row: any, opts?: any) {
          state.op = "upsert";
          state.payload = row;
          state.upsertOpts = opts;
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
        gte(col: string, val: string) {
          state.gte.push([col, val]);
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

const sampleSession: TableSession = {
  id: "sess-1234-5678",
  hotel_id: "hotel-1",
  table_id: "table-1",
  table_number: 4,
  start_time: "2026-12-01T10:00:00.000Z",
  end_time: "2026-12-01T11:00:00.000Z",
  status: "closed",
  subtotal: 400,
  discount_amount: 0,
  tax_amount: 20,
  total: 420,
  payment_method: "UPI",
  closed_at: "2026-12-01T11:00:00.000Z",
  customer_count: 2,
  coupon_code: null,
  discount_percent: 0,
  order_number: 88,
};

const sampleItems: SessionItem[] = [
  {
    id: "item-1",
    session_id: "sess-1234-5678",
    menu_item_id: "menu-1",
    name: "Secret Paneer Tikka Should Not Appear In Bill Template",
    price: 400,
    quantity: 1,
    added_at: "2026-12-01T10:05:00.000Z",
    status: "served",
  },
];

const baseHotel: Hotel = {
  id: "hotel-1",
  name: "Spice Garden",
  owner_name: "Owner",
  owner_email: "owner@example.com",
  owner_phone: "9999999999",
  login_email: "owner@example.com",
  plan: "pro",
  status: "active",
  service_type: "dine_in",
  daily_order_sequence: 0,
  last_sequence_reset: null,
  kitchen_pin: null,
  upi_id: null,
  billing_amount: 2999,
  last_payment_date: null,
  next_due_date: null,
  gst_number: null,
  logo: null,
  address: null,
  tax_rate: 5,
  created_at: "2026-01-01T00:00:00.000Z",
  welcome_animation_enabled: true,
  welcome_animation_preset: "elegant",
  whatsapp_bill_enabled: true,
  whatsapp_provider_type: "platform",
  whatsapp_custom_api_key: null,
};

const TEST_HEX_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

test("Meta token encryption fails closed without secret and never exposes token via sanitizePlatformSettings or mapHotel", async () => {
  await withEnv({ WHATSAPP_KEY_ENCRYPTION_SECRET: undefined }, () => {
    assert.throws(
      () => encryptWhatsappSecret("EAAG_META_SECRET_TOKEN"),
      /WHATSAPP_KEY_ENCRYPTION_SECRET/
    );
  });

  await withEnv({ WHATSAPP_KEY_ENCRYPTION_SECRET: TEST_HEX_SECRET }, () => {
    const encoded = encodeMetaWhatsappConfig("10987654321", "EAAG_META_SECRET_TOKEN");
    assert.equal(encoded.includes("EAAG_META_SECRET_TOKEN"), false);

    const parsed = parseStoredMetaWhatsappConfig(encoded);
    assert.equal(parsed?.phoneNumberId, "10987654321");
    assert.equal(isEncryptedWhatsappSecret(parsed?.encryptedAccessToken), true);

    const decoded = decodeMetaWhatsappConfig(encoded);
    assert.deepEqual(decoded, {
      phoneNumberId: "10987654321",
      accessToken: "EAAG_META_SECRET_TOKEN",
    });

    const sanitized = sanitizePlatformSettings({
      id: "00000000-0000-0000-0000-000000000001",
      whatsapp_api_key: encoded,
      whatsapp_rate: 0.48,
      updated_at: "2026-12-28T00:00:00.000Z",
    });
    assert.equal("whatsapp_api_key" in sanitized, false);
    assert.equal(JSON.stringify(sanitized).includes("EAAG_META_SECRET_TOKEN"), false);
    assert.equal(sanitized.whatsapp_phone_number_id, "10987654321");
    assert.equal(sanitized.whatsapp_api_key_set, true);
  });

  const mapped = mapHotel({ ...baseHotel, whatsapp_custom_api_key: "enc:v1:aa:bb:cc" });
  assert.equal("whatsappCustomApiKey" in mapped, false);
  assert.equal("whatsapp_custom_api_key" in mapped, false);
});

test("unconfigured WhatsApp and hidden custom accounts skip sending cleanly and bill nothing", async () => {
  await withEnv(
    {
      META_WHATSAPP_ACCESS_TOKEN: undefined,
      META_WHATSAPP_PHONE_NUMBER_ID: undefined,
      TWILIO_ACCOUNT_SID: "AC_SHOULD_NOT_TRIGGER_META",
      TWILIO_AUTH_TOKEN: "TOK_SHOULD_NOT_TRIGGER_META",
      WHATSAPP_PLATFORM_PROVIDER: undefined,
    },
    async () => {
      const sb = createMockWhatsappSb({ platformApiKey: null });
      let fetched = false;

      const unconf = await sendWhatsappBill("9876543210", sampleSession, sampleItems, baseHotel, {
        sb,
        isProduction: true,
        fetchImpl: (async () => {
          fetched = true;
          throw new Error("should not call fetch");
        }) as any,
      });

      assert.equal(fetched, false);
      assert.equal(unconf?.ok, false);
      assert.equal(unconf?.skipped, true);
      assert.equal(unconf?.status, "skipped");
      assert.equal(unconf?.billable, false);
      assert.equal(sb.logs.length, 0);

      // Custom hotel option is disabled/hidden for now -> also skips without calling fetch or falling back
      const customHotel: Hotel = { ...baseHotel, whatsapp_provider_type: "custom" };
      const customRes = await withEnv(
        {
          META_WHATSAPP_ACCESS_TOKEN: "EAAG_PLAT_TOKEN",
          META_WHATSAPP_PHONE_NUMBER_ID: "111222333",
        },
        () =>
          sendWhatsappBill("9876543210", sampleSession, sampleItems, customHotel, {
            sb,
            isProduction: true,
            fetchImpl: (async () => {
              fetched = true;
              throw new Error("should not call fetch");
            }) as any,
          })
      );

      assert.equal(fetched, false);
      assert.equal(customRes?.skipped, true);
      assert.equal(customRes?.billable, false);
    }
  );
});

test("production uses Meta Cloud API (>= v26.0, not v22.0), sends approved template only, logs accepted/unbilled until webhook", async () => {
  await withEnv(
    {
      WHATSAPP_KEY_ENCRYPTION_SECRET: TEST_HEX_SECRET,
      WHATSAPP_PLATFORM_PROVIDER: "twilio", // Must be ignored in production
      TWILIO_ACCOUNT_SID: "AC_DEV_ONLY",
      TWILIO_AUTH_TOKEN: "TOK_DEV_ONLY",
      META_WHATSAPP_ACCESS_TOKEN: undefined,
      META_WHATSAPP_PHONE_NUMBER_ID: undefined,
      WHATSAPP_BILL_TEMPLATE_NAME: "bill_receipt_v1",
      WHATSAPP_TEMPLATE_LANGUAGE: "en",
    },
    async () => {
      assert.equal(resolveWhatsappGateway("platform", true), "meta");
      assert.notEqual(DEFAULT_META_GRAPH_API_VERSION, "v22.0");

      const encodedConfig = encodeMetaWhatsappConfig("555000111", "EAAG_DB_ENCRYPTED_TOKEN");
      const sb = createMockWhatsappSb({ platformApiKey: encodedConfig });
      let calledUrl = "";
      let calledHeaders: Record<string, string> = {};
      let calledBody: any = null;

      const res = await sendWhatsappBill("+91 98765-43210", sampleSession, sampleItems, baseHotel, {
        sb,
        isProduction: true,
        appUrl: "https://qrdine.test/",
        fetchImpl: (async (url: any, init: any) => {
          calledUrl = String(url);
          calledHeaders = init.headers;
          calledBody = JSON.parse(init.body);
          return new Response(
            JSON.stringify({
              messaging_product: "whatsapp",
              messages: [{ id: "wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgS" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }) as any,
      });

      assert.equal(
        calledUrl,
        `https://graph.facebook.com/${DEFAULT_META_GRAPH_API_VERSION}/555000111/messages`
      );
      assert.equal(calledHeaders.Authorization, "Bearer EAAG_DB_ENCRYPTED_TOKEN");
      assert.equal(calledBody.messaging_product, "whatsapp");
      assert.equal(calledBody.type, "template");
      assert.equal(calledBody.to, "919876543210");
      assert.equal(calledBody.template.name, "bill_receipt_v1");
      assert.deepEqual(
        calledBody.template.components[0].parameters.map((p: any) => p.text),
        ["Spice Garden", "#88", "₹420.00", "https://qrdine.test/bill/sess-1234-5678"]
      );
      assert.equal(JSON.stringify(calledBody).includes("Secret Paneer Tikka"), false);

      // Accepted by Meta, NOT yet delivered -> billable MUST be false!
      assert.equal(res?.ok, true);
      assert.equal(res?.status, "accepted");
      assert.equal(res?.billable, false);
      assert.equal(res?.phoneNumberId, "555000111");
      assert.equal(res?.providerMessageId, "wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgS");
      assert.equal(sb.logs[0].status, "accepted");
      assert.equal(sb.logs[0].billable, false);
      assert.equal(sb.logs[0].phone_number_id, "555000111");
      assert.equal("customer_phone" in sb.logs[0], false);
    }
  );
});

test("Meta 2xx without message id and missing template count as failed and are never billed", async () => {
  await withEnv(
    {
      META_WHATSAPP_ACCESS_TOKEN: "EAAG_TOKEN",
      META_WHATSAPP_PHONE_NUMBER_ID: "555000111",
    },
    async () => {
      const sb = createMockWhatsappSb();

      // 1. 2xx response missing messages[0].id
      const noIdRes = await sendWhatsappBill("9876543210", sampleSession, sampleItems, baseHotel, {
        sb,
        isProduction: true,
        appUrl: "https://qrdine.test",
        fetchImpl: (async () =>
          new Response(JSON.stringify({ messaging_product: "whatsapp", messages: [] }), {
            status: 200,
          })) as any,
      });

      assert.equal(noIdRes?.ok, false);
      assert.equal(noIdRes?.status, "failed");
      assert.equal(noIdRes?.billable, false);
      assert.equal(sb.logs[0].status, "failed");
      assert.equal(sb.logs[0].billable, false);

      // 2. Empty template name -> fails before calling fetch, no free-form fallback
      let fetched = false;
      const emptyTplRes = await sendWhatsappTemplateMessage(
        {
          phoneNumber: "9876543210",
          templateName: "  ",
          bodyValues: ["Spice Garden"],
          hotel: baseHotel,
          sessionId: sampleSession.id,
          isBill: true,
          twilioFallbackText: "Free-form must never send",
        },
        {
          sb,
          isProduction: true,
          fetchImpl: (async () => {
            fetched = true;
            return new Response("{}", { status: 200 });
          }) as any,
        }
      );

      assert.equal(fetched, false);
      assert.equal(emptyTplRes.ok, false);
      assert.equal(emptyTplRes.status, "failed");
      assert.equal(emptyTplRes.billable, false);
    }
  );
});

test("non-production WHATSAPP_PLATFORM_PROVIDER=twilio uses TWILIO env vars only, never DB config", async () => {
  await withEnv(
    {
      WHATSAPP_PLATFORM_PROVIDER: "twilio",
      TWILIO_ACCOUNT_SID: "AC_DEV_ENV",
      TWILIO_AUTH_TOKEN: "TOK_DEV_ENV",
      TWILIO_WHATSAPP_NUMBER: "+14155238886",
    },
    async () => {
      assert.equal(resolveWhatsappGateway("platform", false), "twilio");
      const sb = createMockWhatsappSb({ platformApiKey: "DB_VALUE_MUST_BE_IGNORED" });
      let urlHit = "";

      const res = await sendWhatsappBill("9876543210", sampleSession, sampleItems, baseHotel, {
        sb,
        isProduction: false,
        appUrl: "http://localhost:3000",
        fetchImpl: (async (url: any) => {
          urlHit = String(url);
          return new Response(JSON.stringify({ sid: "SM_SANDBOX_1" }), { status: 201 });
        }) as any,
      });

      assert.equal(
        urlHit,
        "https://api.twilio.com/2010-04-01/Accounts/AC_DEV_ENV/Messages.json"
      );
      assert.equal(res?.ok, true);
      assert.equal(res?.providerMessageId, "SM_SANDBOX_1");
      assert.equal(res?.billable, false);
    }
  );
});

test("Meta webhook verifies hub.verify_token on GET and HMAC X-Hub-Signature-256 on POST", async () => {
  await withEnv({ META_WEBHOOK_VERIFY_TOKEN: undefined, META_APP_SECRET: undefined }, async () => {
    const get500 = await handleMetaWebhookGet(
      new Request("http://localhost/api/webhooks/meta/whatsapp?hub.mode=subscribe&hub.verify_token=x&hub.challenge=123")
    );
    assert.equal(get500.status, 500);

    const post500 = await handleMetaWebhookPost(
      new Request("http://localhost/api/webhooks/meta/whatsapp", { method: "POST", body: "{}" })
    );
    assert.equal(post500.status, 500);
  });

  await withEnv(
    {
      META_WEBHOOK_VERIFY_TOKEN: "verify_secret_tok",
      META_APP_SECRET: "meta_app_secret_123",
    },
    async () => {
      const okGet = await handleMetaWebhookGet(
        new Request(
          "http://localhost/api/webhooks/meta/whatsapp?hub.mode=subscribe&hub.verify_token=verify_secret_tok&hub.challenge=ch_999"
        )
      );
      assert.equal(okGet.status, 200);
      assert.equal(await okGet.text(), "ch_999");

      const badGet = await handleMetaWebhookGet(
        new Request(
          "http://localhost/api/webhooks/meta/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=ch_999"
        )
      );
      assert.equal(badGet.status, 403);

      const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
      const validSig =
        "sha256=" + createHmac("sha256", "meta_app_secret_123").update(raw, "utf8").digest("hex");

      const sb = createMockWhatsappSb();
      const badSigPost = await handleMetaWebhookPost(
        new Request("http://localhost/api/webhooks/meta/whatsapp", {
          method: "POST",
          headers: { "x-hub-signature-256": "sha256=deadbeef" },
          body: raw,
        }),
        { sb }
      );
      assert.equal(badSigPost.status, 401);

      const okPost = await handleMetaWebhookPost(
        new Request("http://localhost/api/webhooks/meta/whatsapp", {
          method: "POST",
          headers: { "x-hub-signature-256": validSig },
          body: raw,
        }),
        { sb }
      );
      assert.equal(okPost.status, 200);
    }
  );
});

test("webhook matches BOTH message ID and phone_number_id, bills only delivered bills, prevents overwrite of delivered, and reconciles early webhooks", async () => {
  const sb = createMockWhatsappSb({
    logs: [
      {
        id: "log-bill-1",
        hotel_id: "h1",
        session_id: "sess-bill-1",
        provider_type: "platform",
        status: "accepted",
        billable: false,
        provider_message_id: "wamid.bill.1",
        phone_number_id: "phone-1",
        error_message: null,
        created_at: new Date().toISOString(),
      },
      {
        id: "log-rem-1",
        hotel_id: "h1",
        session_id: null,
        provider_type: "platform",
        status: "accepted",
        billable: false,
        provider_message_id: "wamid.rem.1",
        phone_number_id: "phone-1",
        error_message: null,
        created_at: new Date().toISOString(),
      },
      {
        id: "log-fail-1",
        hotel_id: "h1",
        session_id: "sess-fail-1",
        provider_type: "platform",
        status: "accepted",
        billable: false,
        provider_message_id: "wamid.fail.1",
        phone_number_id: "phone-1",
        error_message: null,
        created_at: new Date().toISOString(),
      },
    ],
  });

  // 1. Mismatched phone_number_id must NOT update log-bill-1
  await processMetaWebhookPayload(sb, {
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            field: "messages",
            value: {
              metadata: { phone_number_id: "WRONG_PHONE_ID" },
              statuses: [{ id: "wamid.bill.1", status: "delivered", timestamp: "1766900000" }],
            },
          },
        ],
      },
    ],
  });
  assert.equal(sb.logs[0].status, "accepted");
  assert.equal(sb.logs[0].billable, false);

  // 2. Matching phone_number_id marks bill delivered + billable=true, reminder delivered + billable=false, failed + billable=false
  await processMetaWebhookPayload(sb, {
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            field: "messages",
            value: {
              metadata: { phone_number_id: "phone-1" },
              statuses: [
                { id: "wamid.bill.1", status: "delivered", timestamp: "1766900100" },
                { id: "wamid.rem.1", status: "delivered", timestamp: "1766900100" },
                {
                  id: "wamid.fail.1",
                  status: "failed",
                  timestamp: "1766900100",
                  errors: [{ code: 131047, title: "Re-engagement", message: "24h window closed" }],
                },
              ],
            },
          },
        ],
      },
    ],
  });

  assert.equal(sb.logs[0].status, "delivered");
  assert.equal(sb.logs[0].billable, true);
  assert.equal(sb.logs[1].status, "delivered");
  assert.equal(sb.logs[1].billable, false); // Reminder stays non-billable!
  assert.equal(sb.logs[2].status, "failed");
  assert.equal(sb.logs[2].billable, false);
  assert.match(sb.logs[2].error_message, /131047/);

  // 3. Older or duplicate failed/sent webhook after 'delivered' MUST NOT overwrite 'delivered' or billable=true
  await processMetaWebhookPayload(sb, {
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            field: "messages",
            value: {
              metadata: { phone_number_id: "phone-1" },
              statuses: [
                { id: "wamid.bill.1", status: "failed", timestamp: "1766900050", errors: [{ code: 1, title: "Late" }] },
                { id: "wamid.bill.1", status: "sent", timestamp: "1766900010" },
                { id: "wamid.bill.1", status: "delivered", timestamp: "1766900090" },
              ],
            },
          },
        ],
      },
    ],
  });
  assert.equal(sb.logs[0].status, "delivered");
  assert.equal(sb.logs[0].billable, true);

  // 4. Early webhook arriving BEFORE whatsapp_logs insert is buffered and reconciled on send completion
  await withEnv(
    {
      META_WHATSAPP_ACCESS_TOKEN: "EAAG_TOKEN",
      META_WHATSAPP_PHONE_NUMBER_ID: "phone-race-1",
    },
    async () => {
      const earlyRes = await sendWhatsappBill("9876543210", sampleSession, sampleItems, baseHotel, {
        sb,
        isProduction: true,
        appUrl: "https://qrdine.test",
        fetchImpl: (async () => {
          // Simulate Meta firing webhook AFTER HTTP 200 is returned by Meta, BEFORE logger saves row!
          await processMetaWebhookPayload(sb, {
            object: "whatsapp_business_account",
            entry: [
              {
                changes: [
                  {
                    field: "messages",
                    value: {
                      metadata: { phone_number_id: "phone-race-1" },
                      statuses: [{ id: "wamid.EARLY.1", status: "delivered", timestamp: "1766900500" }],
                    },
                  },
                ],
              },
            ],
          });
          return new Response(
            JSON.stringify({ messaging_product: "whatsapp", messages: [{ id: "wamid.EARLY.1" }] }),
            { status: 200 }
          );
        }) as any,
      });

      assert.equal(earlyRes?.ok, true);
      assert.equal(earlyRes?.status, "delivered");
      assert.equal(earlyRes?.billable, true);
      const savedEarlyRow = sb.logs.find((r) => r.provider_message_id === "wamid.EARLY.1");
      assert.equal(savedEarlyRow?.status, "delivered");
      assert.equal(savedEarlyRow?.billable, true);
    }
  );
});

test("shared billing counts ONLY delivered (and legacy sent) billable=true rows; accepted/failed are never billed", async () => {
  assert.deepEqual([...BILLABLE_WHATSAPP_STATUSES], ["delivered", "sent"]);

  const sb = createMockWhatsappSb({
    logs: [
      {
        hotel_id: "h1",
        provider_type: "platform",
        status: "delivered",
        billable: true,
        created_at: new Date(Date.now() - 2 * 86400_000).toISOString(),
      },
      {
        hotel_id: "h1",
        provider_type: "platform",
        status: "sent", // Legacy pre-webhook row
        billable: true,
        created_at: new Date(Date.now() - 90 * 86400_000).toISOString(),
      },
      {
        hotel_id: "h1",
        provider_type: "platform",
        status: "accepted", // Queued, not yet delivered -> MUST NOT BE BILLED
        billable: true,
        created_at: new Date(Date.now() - 1 * 86400_000).toISOString(),
      },
      {
        hotel_id: "h1",
        provider_type: "platform",
        status: "delivered",
        billable: false, // Reminder delivered -> MUST NOT BE BILLED
        created_at: new Date(Date.now() - 1 * 86400_000).toISOString(),
      },
      {
        hotel_id: "h1",
        provider_type: "platform",
        status: "failed",
        billable: false,
        created_at: new Date(Date.now() - 1 * 86400_000).toISOString(),
      },
    ],
  });

  const usage = await getBillableWhatsappUsage(sb, [
    { id: "h1", last_payment_date: new Date(Date.now() - 120 * 86400_000).toISOString() },
  ]);

  assert.equal(usage.h1.platform, 2);
  assert.equal(calculateWhatsappCost(usage.h1.platform, 0.48), 0.96);
});

test("billing-reminders cron fails closed when CRON_SECRET missing or mismatched", async () => {
  await withEnv({ CRON_SECRET: undefined }, async () => {
    const res = await billingCronGet(new Request("http://localhost/api/cron/billing-reminders"));
    assert.equal(res.status, 500);
  });

  await withEnv({ CRON_SECRET: "super_secret_cron_token" }, async () => {
    const resNoAuth = await billingCronGet(new Request("http://localhost/api/cron/billing-reminders"));
    assert.equal(resNoAuth.status, 401);

    const resWrong = await billingCronGet(
      new Request("http://localhost/api/cron/billing-reminders", {
        headers: { authorization: "Bearer wrong_token" },
      })
    );
    assert.equal(resWrong.status, 401);
  });
});

test("no Interakt references, customer_phone writes, or raw tokens leak in UI/services", () => {
  const checkedFiles = [
    "src/lib/whatsapp-service.ts",
    "src/app/admin/page.tsx",
    "src/app/dashboard/settings/page.tsx",
    "src/app/api/admin/platform-settings/route.ts",
    "src/app/api/hotel/profile/route.ts",
  ];
  for (const rel of checkedFiles) {
    const content = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    assert.equal(content.toLowerCase().includes("interakt"), false, `Unexpected Interakt reference in ${rel}`);
  }

  const waService = fs.readFileSync(path.join(process.cwd(), "src/lib/whatsapp-service.ts"), "utf8");
  assert.equal(waService.includes("customer_phone"), false);
  assert.equal(waService.includes("[SIMULATION]"), false);
  assert.equal(waService.includes('apiKey.includes(":")'), false);
});
