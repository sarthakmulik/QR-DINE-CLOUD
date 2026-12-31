import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { Hotel, TableSession } from "../types";
import { encryptWhatsappSecret } from "../whatsapp-crypto";
import {
  enqueueAndKickWhatsappBill,
  enqueueWhatsappBillJob,
  processWhatsappOutboxBatch,
  type WhatsappOutboxRow,
} from "../whatsapp-outbox";
import { POST as workerPost, GET as workerGet } from "../../app/api/cron/whatsapp-worker/route";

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

function createPhase2MockSb(init?: { hotels?: Hotel[]; sessions?: TableSession[] }) {
  const hotels: Hotel[] = [...(init?.hotels || [])];
  const sessions: TableSession[] = [...(init?.sessions || [])];
  const outbox: WhatsappOutboxRow[] = [];
  const logs: any[] = [];
  let seq = 1;

  const nextUuid = () => `00000000-0000-4000-8000-${String(seq++).padStart(12, "0")}`;

  const sb = {
    hotels,
    sessions,
    outbox,
    logs,
    rpc: async (fnName: string, args: Record<string, any> = {}) => {
      if (fnName === "recover_stale_whatsapp_outbox") {
        const cutoff = Date.now() - Number(args.p_stale_after_seconds ?? 180) * 1000;
        const recovered: Array<{ outbox_id: string; action_taken: string }> = [];
        for (const row of outbox) {
          if (row.status === "processing" && row.locked_at && new Date(row.locked_at).getTime() < cutoff) {
            if (row.dispatch_started_at) {
              row.status = "unknown_needs_review";
              row.locked_at = null;
              row.last_error =
                "Send timed out mid-request; not retried automatically to avoid duplicate customer messages.";
              recovered.push({ outbox_id: row.id, action_taken: "marked_unknown" });
            } else if (row.attempts >= row.max_attempts) {
              row.status = "failed";
              row.locked_at = null;
              recovered.push({ outbox_id: row.id, action_taken: "failed_max_attempts" });
            } else {
              row.status = "pending";
              row.locked_at = null;
              row.next_run_at = new Date(Date.now() + 30_000).toISOString();
              recovered.push({ outbox_id: row.id, action_taken: "requeued" });
            }
          }
        }
        return { data: recovered, error: null };
      }

      if (fnName === "claim_whatsapp_outbox") {
        const limit = Number(args.p_limit ?? 20);
        const now = Date.now();
        const due = outbox
          .filter(
            (r) =>
              r.status === "pending" &&
              new Date(r.next_run_at).getTime() <= now &&
              (!args.p_job_types || args.p_job_types.includes(r.job_type))
          )
          .slice(0, limit);
        for (const r of due) {
          r.status = "processing";
          r.locked_at = new Date().toISOString();
          r.dispatch_started_at = null;
          r.attempts += 1;
        }
        return { data: due.map((d) => ({ ...d })), error: null };
      }

      if (fnName === "mark_whatsapp_outbox_dispatch_started") {
        const row = outbox.find((r) => r.id === args.p_outbox_id && r.status === "processing");
        if (!row) return { data: false, error: null };
        row.dispatch_started_at = row.dispatch_started_at || new Date().toISOString();
        return { data: true, error: null };
      }

      return { data: null, error: null };
    },
    from: (table: string) => {
      const filters: Array<(row: any) => boolean> = [];
      let isFilterNullField: string | null = null;

      const applyFilters = (rows: any[]) =>
        rows.filter((r) => filters.every((f) => f(r)) && (!isFilterNullField || r[isFilterNullField] == null));

      const query: any = {
        select: () => query,
        eq: (k: string, v: any) => {
          filters.push((r) => r[k] === v);
          return query;
        },
        is: (k: string, v: any) => {
          if (v === null) isFilterNullField = k;
          else filters.push((r) => r[k] === v);
          return query;
        },
        maybeSingle: async () => {
          const pool = table === "hotels" ? hotels : table === "table_sessions" ? sessions : table === "whatsapp_outbox" ? outbox : logs;
          return { data: applyFilters(pool)[0] ?? null, error: null };
        },
        insert: (row: any) => {
          if (table === "whatsapp_outbox") {
            const dupIdem = outbox.some((o) => o.idempotency_key === row.idempotency_key);
            const dupSessionBill =
              row.job_type === "bill" &&
              row.session_id &&
              outbox.some((o) => o.job_type === "bill" && o.session_id === row.session_id);
            if (dupIdem || dupSessionBill) {
              return {
                select: () => ({
                  maybeSingle: async () => ({
                    data: null,
                    error: { code: "23505", message: "duplicate key value violates unique constraint" },
                  }),
                }),
              };
            }
            const created: WhatsappOutboxRow = {
              id: nextUuid(),
              attempts: 0,
              max_attempts: 5,
              next_run_at: new Date().toISOString(),
              locked_at: null,
              dispatch_started_at: null,
              completed_at: null,
              last_error: null,
              provider_message_id: null,
              whatsapp_log_id: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              ...row,
            };
            outbox.push(created);
            return {
              select: () => ({ maybeSingle: async () => ({ data: created, error: null }) }),
            };
          }
          if (table === "whatsapp_logs") {
            const created = { id: nextUuid(), created_at: new Date().toISOString(), ...row };
            logs.push(created);
            return {
              select: () => ({ maybeSingle: async () => ({ data: created, error: null }) }),
            };
          }
          return { select: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) };
        },
        update: (patch: Record<string, any>) => {
          const updFilters: Array<(row: any) => boolean> = [];
          const updNulls: string[] = [];
          const updChain: any = {
            eq: (k: string, v: any) => {
              updFilters.push((r) => r[k] === v);
              return updChain;
            },
            is: (k: string, v: any) => {
              if (v === null) updNulls.push(k);
              return updChain;
            },
            then: (resolve: any) => {
              const pool = table === "hotels" ? hotels : outbox;
              for (const r of pool) {
                if (updFilters.every((f) => f(r)) && updNulls.every((k) => (r as any)[k] == null)) {
                  Object.assign(r, patch);
                }
              }
              resolve({ data: null, error: null });
            },
          };
          return updChain;
        },
      };
      return query;
    },
  };
  return sb;
}

function makeHotel(id: string, extra?: Partial<Hotel>): Hotel {
  return {
    id,
    name: "Spice Garden",
    owner_name: "Owner",
    owner_email: "o@test.com",
    owner_phone: "+919876500001",
    login_email: "o@test.com",
    plan: "pro",
    status: "active",
    service_type: "dine_in",
    billing_amount: 999,
    tax_rate: 5,
    created_at: new Date().toISOString(),
    whatsapp_provider_type: "custom",
    whatsapp_bill_enabled: true,
    whatsapp_paused: false,
    whatsapp_waba_id: "888000111",
    whatsapp_phone_number_id: "555000222",
    whatsapp_access_token_enc: encryptWhatsappSecret("EAAG_PHASE2_TOKEN"),
    whatsapp_connection_status: "connected",
    whatsapp_templates_status: {
      bill: { name: "qrdine_bill_receipt_v1", status: "PENDING", category: "UTILITY", language: "en" },
    },
    ...extra,
  } as Hotel;
}

test("Phase 2: enforces strictly ONE bill per session across every order type and payment method, non-blocking", async () => {
  await withEnv({ WHATSAPP_KEY_ENCRYPTION_SECRET: TEST_SECRET }, async () => {
    const hotel = makeHotel("h-p2-1");
    const sb = createPhase2MockSb({ hotels: [hotel] });

    const cases = [
      { id: "sess-dine-cash", orderType: "dine_in", paymentMethod: "Cash", orderNumber: 1 },
      { id: "sess-qs-razorpay", orderType: "quick_service", paymentMethod: "UPI", orderNumber: 2 },
      { id: "sess-takeaway-card", orderType: "takeaway", paymentMethod: "Card", orderNumber: 3 },
    ];

    for (const c of cases) {
      const first = await enqueueWhatsappBillJob(
        {
          sessionId: c.id,
          hotelId: hotel.id,
          hotel,
          phoneNumber: "09876543210",
          orderNumber: c.orderNumber,
          total: 420,
          orderType: c.orderType,
          paymentMethod: c.paymentMethod,
        },
        { sb }
      );
      assert.equal(first.enqueued, true);

      // Duplicate enqueue attempt (e.g. concurrent webhook + verify) -> blocked cleanly
      const dup = await enqueueWhatsappBillJob(
        {
          sessionId: c.id,
          hotelId: hotel.id,
          hotel,
          phoneNumber: "9876543210",
          orderNumber: c.orderNumber,
          total: 420,
          orderType: c.orderType,
          paymentMethod: c.paymentMethod,
        },
        { sb }
      );
      assert.equal(dup.enqueued, false);
      assert.equal(dup.duplicate, true);
    }

    assert.equal(sb.outbox.length, 3);
    assert.equal(sb.outbox.every((row) => !JSON.stringify(row.payload).includes("9876543210")), true);

    // Non-blocking enqueueAndKickWhatsappBill returns immediately even if fetch throws
    enqueueAndKickWhatsappBill(
      {
        sessionId: "sess-nonblock",
        hotelId: hotel.id,
        hotel,
        phoneNumber: "9876543210",
        total: 100,
      },
      {
        sb,
        appUrl: "https://qr-dine-cloud.vercel.app",
        fetchImpl: (() => Promise.reject(new Error("Worker down"))) as any,
      }
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sb.outbox.length, 4);
  });
});

test("Phase 2 worker: checks Meta before skipping when cached status != APPROVED; never falls back to other template or credentials", async () => {
  await withEnv({ WHATSAPP_KEY_ENCRYPTION_SECRET: TEST_SECRET }, async () => {
    // Case A: cached PENDING -> live Meta says APPROVED -> dispatches qrdine_bill_receipt_v1 cleanly
    const hotelA = makeHotel("h-meta-ok");
    const sbA = createPhase2MockSb({
      hotels: [hotelA],
      sessions: [{ id: "sess-a1", hotel_id: hotelA.id, order_number: 101, total: 550, customer_phone: "+919876543210" } as any],
    });
    await enqueueWhatsappBillJob({ sessionId: "sess-a1", hotelId: hotelA.id, hotel: hotelA, phoneNumber: "09876543210", orderNumber: 101, total: 550 }, { sb: sbA });

    const sentUrls: string[] = [];
    const sentPayloads: any[] = [];
    const resA = await processWhatsappOutboxBatch({}, {
      sb: sbA,
      fetchImpl: (async (url: any, init: any) => {
        const u = String(url);
        if (u.includes("/message_templates")) {
          return new Response(
            JSON.stringify({
              data: [{ id: "t1", name: "qrdine_bill_receipt_v1", status: "APPROVED", category: "UTILITY", language: "en" }],
            }),
            { status: 200 }
          );
        }
        sentUrls.push(u);
        sentPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ messages: [{ id: "wamid.outbox.1" }] }), { status: 200 });
      }) as any,
    });

    assert.equal(resA.completed, 1);
    assert.equal(sentUrls[0].includes("/555000222/messages"), true);
    assert.equal(sentPayloads[0].template.name, "qrdine_bill_receipt_v1");
    assert.equal(sentPayloads[0].template.components[0].parameters.length, 3);
    assert.equal(sentPayloads[0].template.components[1].parameters[0].text, "sess-a1");
    assert.equal(sbA.outbox[0].status, "completed");
    assert.equal(sbA.logs[0].outbox_id, sbA.outbox[0].id);

    // Case B: cached PENDING -> live Meta still says PENDING -> MUST skip cleanly, NEVER send hello_world!
    const hotelB = makeHotel("h-meta-pend");
    const sbB = createPhase2MockSb({
      hotels: [hotelB],
      sessions: [{ id: "sess-b1", hotel_id: hotelB.id, order_number: 102, total: 300, customer_phone: "+919876543210" } as any],
    });
    await enqueueWhatsappBillJob({ sessionId: "sess-b1", hotelId: hotelB.id, hotel: hotelB, phoneNumber: "9876543210", orderNumber: 102, total: 300 }, { sb: sbB });

    let calledMessages = false;
    const resB = await processWhatsappOutboxBatch({}, {
      sb: sbB,
      fetchImpl: (async (url: any) => {
        if (String(url).includes("/message_templates")) {
          return new Response(
            JSON.stringify({
              data: [{ id: "t1", name: "qrdine_bill_receipt_v1", status: "PENDING", category: "UTILITY", language: "en" }],
            }),
            { status: 200 }
          );
        }
        calledMessages = true;
        return new Response("{}", { status: 200 });
      }) as any,
    });
    assert.equal(calledMessages, false);
    assert.equal(resB.skipped, 1);
    assert.equal(sbB.outbox[0].status, "skipped");
  });
});

test("Phase 2 recovery & crash safety: never auto-resends unknown_needs_review after dispatch_started_at, respects deadline", async () => {
  await withEnv({ WHATSAPP_KEY_ENCRYPTION_SECRET: TEST_SECRET }, async () => {
    const hotel = makeHotel("h-unk", {
      whatsapp_templates_status: {
        bill: { name: "qrdine_bill_receipt_v1", status: "APPROVED", category: "UTILITY", language: "en" },
      },
    });
    const sb = createPhase2MockSb({
      hotels: [hotel],
      sessions: [{ id: "sess-unk-1", hotel_id: hotel.id, order_number: 77, total: 200, customer_phone: "+919876543210" } as any],
    });
    await enqueueWhatsappBillJob({ sessionId: "sess-unk-1", hotelId: hotel.id, hotel, phoneNumber: "9876543210", orderNumber: 77, total: 200 }, { sb });

    // Network timeout/drop mid-HTTP call -> status becomes unknown_needs_review
    let callCount = 0;
    const run1 = await processWhatsappOutboxBatch({}, {
      sb,
      fetchImpl: (async () => {
        callCount++;
        throw new Error("ETIMEDOUT");
      }) as any,
    });
    assert.equal(callCount, 1);
    assert.equal(run1.unknownNeedsReview, 1);
    assert.equal(sb.outbox[0].status, "unknown_needs_review");
    assert.notEqual(sb.outbox[0].dispatch_started_at, null);

    // Subsequent worker batch MUST NOT pick up or auto-resend unknown_needs_review
    const run2 = await processWhatsappOutboxBatch({}, {
      sb,
      fetchImpl: (async () => {
        callCount++;
        return new Response("{}", { status: 200 });
      }) as any,
    });
    assert.equal(callCount, 1);
    assert.equal(run2.claimed, 0);

    // Simulate a stuck worker crashed BEFORE dispatch_started_at -> safely requeued!
    const preCrashRow: WhatsappOutboxRow = {
      id: "pre-crash-id",
      hotel_id: hotel.id,
      hotel_name_snapshot: "Spice Garden",
      session_id: "sess-pre-crash",
      idempotency_key: "bill:sess-pre-crash",
      job_type: "bill",
      status: "processing",
      recipient_phone_enc: null,
      payload: {},
      attempts: 1,
      max_attempts: 5,
      next_run_at: new Date(Date.now() - 10_000).toISOString(),
      locked_at: new Date(Date.now() - 300_000).toISOString(),
      dispatch_started_at: null,
      completed_at: null,
      last_error: null,
      provider_message_id: null,
      whatsapp_log_id: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    sb.outbox.push(preCrashRow);
    await sb.rpc("recover_stale_whatsapp_outbox", { p_stale_after_seconds: 180 });
    assert.equal(preCrashRow.status, "pending");
  });
});

test("Phase 2 cron endpoint fails closed and pg_cron config specifies 30000ms timeout", async () => {
  await withEnv({ CRON_SECRET: undefined }, async () => {
    const r1 = await workerPost(new Request("http://localhost/api/cron/whatsapp-worker", { method: "POST" }));
    assert.equal(r1.status, 500);
  });

  await withEnv({ CRON_SECRET: "super_secret_cron_val" }, async () => {
    const rBad = await workerGet(new Request("http://localhost/api/cron/whatsapp-worker", { headers: { authorization: "Bearer wrong" } }));
    assert.equal(rBad.status, 401);
  });

  const pgCronSql = fs.readFileSync(path.join(process.cwd(), "supabase/pg_cron_whatsapp_worker.sql"), "utf8");
  assert.equal(pgCronSql.includes("timeout_milliseconds := 30000"), true);
  assert.equal(pgCronSql.includes("vault.decrypted_secrets"), true);
});
