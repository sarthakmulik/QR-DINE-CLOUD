import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  checkLoginRateLimit,
  clearKitchenLockoutForHotel,
  consumeRateLimit,
} from "@/lib/rate-limit";
import {
  handleKitchenPinAuth,
  KDS_HOTEL_DAILY_MAX,
} from "@/lib/kitchen-auth";

interface RateRow {
  key: string;
  attempts: number;
  lock_until: string | null;
}

function createRateLimitDb(seed?: {
  hotels?: { id: string; kitchen_pin: string | null }[];
  rate_limits?: RateRow[];
  nowMs?: () => number;
}) {
  const rateLimits = new Map<string, RateRow>(
    (seed?.rate_limits || []).map((r) => [r.key, { ...r }])
  );
  const hotels = new Map<string, { id: string; kitchen_pin: string | null }>(
    (seed?.hotels || []).map((h) => [h.id, { ...h }])
  );
  const getNowMs = seed?.nowMs ?? (() => Date.now());

  // Single-threaded JS execution models Postgres row lock on INSERT ... ON CONFLICT DO UPDATE
  function rpc(fnName: string, args: Record<string, any>) {
    const nowMs = getNowMs();

    if (fnName === "consume_rate_limit") {
      const { p_key, p_max_attempts, p_window_ms } = args;
      const untilIso = new Date(nowMs + p_window_ms).toISOString();
      const existing = rateLimits.get(p_key);

      let row: RateRow;
      if (!existing || !existing.lock_until || new Date(existing.lock_until).getTime() <= nowMs) {
        row = { key: p_key, attempts: 1, lock_until: untilIso };
      } else {
        row = {
          key: p_key,
          attempts: existing.attempts > p_max_attempts ? existing.attempts : existing.attempts + 1,
          lock_until: existing.lock_until,
        };
      }
      rateLimits.set(p_key, row);

      if (row.attempts > p_max_attempts) {
        const retry = Math.max(1, Math.ceil((new Date(row.lock_until!).getTime() - nowMs) / 1000));
        return Promise.resolve({
          data: [{ allowed: false, remaining: 0, retry_after_seconds: retry }],
          error: null,
        });
      }
      return Promise.resolve({
        data: [{ allowed: true, remaining: Math.max(0, p_max_attempts - row.attempts), retry_after_seconds: 0 }],
        error: null,
      });
    }

    if (fnName === "record_login_failure_atomic") {
      const { p_key, p_max_attempts, p_window_ms, p_lockout_ms } = args;
      const windowIso = new Date(nowMs + p_window_ms).toISOString();
      const lockIso = new Date(nowMs + p_lockout_ms).toISOString();
      const existing = rateLimits.get(p_key);

      let row: RateRow;
      if (!existing || !existing.lock_until || new Date(existing.lock_until).getTime() <= nowMs) {
        row = {
          key: p_key,
          attempts: 1,
          lock_until: 1 >= p_max_attempts ? lockIso : windowIso,
        };
      } else if (existing.attempts >= p_max_attempts) {
        row = { ...existing };
      } else {
        const nextAttempts = existing.attempts + 1;
        row = {
          key: p_key,
          attempts: nextAttempts,
          lock_until: nextAttempts >= p_max_attempts ? lockIso : existing.lock_until,
        };
      }
      rateLimits.set(p_key, row);

      if (row.attempts >= p_max_attempts && row.lock_until && new Date(row.lock_until).getTime() > nowMs) {
        const retry = Math.max(1, Math.ceil((new Date(row.lock_until).getTime() - nowMs) / 1000));
        return Promise.resolve({
          data: [{ allowed: false, remaining: 0, retry_after_seconds: retry }],
          error: null,
        });
      }
      return Promise.resolve({
        data: [{ allowed: true, remaining: Math.max(0, p_max_attempts - row.attempts), retry_after_seconds: 0 }],
        error: null,
      });
    }

    return Promise.resolve({ data: null, error: { message: `Unknown RPC: ${fnName}` } });
  }

  function from(table: string) {
    let mode: "select" | "delete" = "select";
    const filters: ((r: RateRow) => boolean)[] = [];

    const builder: any = {
      select() {
        return builder;
      },
      delete() {
        mode = "delete";
        return builder;
      },
      eq(col: string, val: any) {
        if (table === "hotels" && col === "id") {
          return {
            async single() {
              const h = hotels.get(val) ?? null;
              return { data: h, error: h ? null : { message: "Not found" } };
            },
          };
        }
        filters.push((r) => (r as any)[col] === val);
        return builder;
      },
      like(col: string, pattern: string) {
        const prefix = pattern.endsWith("%") ? pattern.slice(0, -1) : pattern;
        filters.push((r) => String((r as any)[col] || "").startsWith(prefix));
        return builder;
      },
      async maybeSingle() {
        const matched = Array.from(rateLimits.values()).filter((r) => filters.every((f) => f(r)));
        return { data: matched[0] ?? null, error: null };
      },
      then(resolve: (val: any) => void, reject?: (err: any) => void) {
        if (mode === "delete") {
          for (const [k, row] of rateLimits.entries()) {
            if (filters.every((f) => f(row))) {
              rateLimits.delete(k);
            }
          }
          return Promise.resolve({ data: null, error: null }).then(resolve, reject);
        }
        const matched = Array.from(rateLimits.values()).filter((r) => filters.every((f) => f(r)));
        return Promise.resolve({ data: matched, error: null }).then(resolve, reject);
      },
    };
    return builder;
  }

  return { rateLimits, rpc, from };
}

function withKitchenSecret(fn: () => Promise<void> | void) {
  const prev = process.env.STAFF_TOKEN_SECRET;
  process.env.STAFF_TOKEN_SECRET = "test-kitchen-secret-32-chars-minimum";
  const done = () => {
    if (prev === undefined) delete process.env.STAFF_TOKEN_SECRET;
    else process.env.STAFF_TOKEN_SECRET = prev;
  };
  try {
    const res = fn();
    if (res && typeof (res as Promise<void>).finally === "function") {
      return (res as Promise<void>).finally(done);
    }
    done();
  } catch (e) {
    done();
    throw e;
  }
}

test("1. Kitchen PIN lockout after 5 wrong attempts on hotel+IP and 15-minute window/lockout expiry", async () => {
  await withKitchenSecret(async () => {
    let clock = Date.now();
    const sb = createRateLimitDb({
      hotels: [{ id: "h1", kitchen_pin: "123456" }],
      nowMs: () => clock,
    });

    // 3 wrong attempts at t=0
    for (let i = 0; i < 3; i++) {
      const r = await handleKitchenPinAuth({ hotelId: "h1", pin: "000000", ip: "10.0.0.1" }, { sb });
      assert.equal(r.status, 401);
    }

    // Advance clock 16 minutes -> earlier 3 attempts expire instead of accumulating forever
    clock += 16 * 60 * 1000;
    const checkExpired = await checkLoginRateLimit("kds:hi:h1:10.0.0.1", 5, sb, new Date(clock));
    assert.equal(checkExpired.allowed, true);

    // Trigger 5 consecutive wrong attempts from t+16m -> 5th locks out
    for (let i = 0; i < 4; i++) {
      const r = await handleKitchenPinAuth({ hotelId: "h1", pin: "999999", ip: "10.0.0.1" }, { sb });
      assert.equal(r.status, 401);
    }
    const lockRes = await handleKitchenPinAuth({ hotelId: "h1", pin: "999999", ip: "10.0.0.1" }, { sb });
    assert.equal(lockRes.status, 429);

    // Another IP for the same hotel can still authenticate cleanly
    const otherIpRes = await handleKitchenPinAuth({ hotelId: "h1", pin: "123456", ip: "10.0.0.2" }, { sb });
    assert.equal(otherIpRes.status, 200);
    assert.ok(otherIpRes.body.token);

    // Advance clock another 16 minutes -> lockout on 10.0.0.1 expires
    clock += 16 * 60 * 1000;
    const afterExpiry = await checkLoginRateLimit("kds:hi:h1:10.0.0.1", 5, sb, new Date(clock));
    assert.equal(afterExpiry.allowed, true);
  });
});

test("2. Successful kitchen login resets only hotel+IP counter and NOT hotel-wide burst/daily counters", async () => {
  await withKitchenSecret(async () => {
    const sb = createRateLimitDb({
      hotels: [{ id: "h1", kitchen_pin: "4321" }], // legacy 4-digit PIN still works
    });

    await handleKitchenPinAuth({ hotelId: "h1", pin: "0000", ip: "1.1.1.1" }, { sb });
    await handleKitchenPinAuth({ hotelId: "h1", pin: "0000", ip: "1.1.1.1" }, { sb });
    assert.equal(sb.rateLimits.get("kds:hi:h1:1.1.1.1")?.attempts, 2);
    assert.equal(sb.rateLimits.get("kds:hotel:h1")?.attempts, 2);
    assert.equal(sb.rateLimits.get("kds:hotel:day:h1")?.attempts, 2);

    const ok = await handleKitchenPinAuth({ hotelId: "h1", pin: "4321", ip: "1.1.1.1" }, { sb });
    assert.equal(ok.status, 200);

    // Hotel+IP cleared; hotel-wide counters preserved
    assert.equal(sb.rateLimits.get("kds:hi:h1:1.1.1.1"), undefined);
    assert.equal(sb.rateLimits.get("kds:hotel:h1")?.attempts, 2);
    assert.equal(sb.rateLimits.get("kds:hotel:day:h1")?.attempts, 2);
  });
});

test("3. Daily cap of 100 failed hotel attempts locks hotel and owner unlock clears all counters", async () => {
  await withKitchenSecret(async () => {
    const sb = createRateLimitDb({
      hotels: [{ id: "h1", kitchen_pin: "654321" }],
      rate_limits: [
        {
          key: "kds:hotel:day:h1",
          attempts: KDS_HOTEL_DAILY_MAX,
          lock_until: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        },
        {
          key: "kds:hi:h1:9.9.9.9",
          attempts: 5,
          lock_until: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        },
      ],
    });

    // Even a fresh IP is blocked by daily cap of 100
    const blocked = await handleKitchenPinAuth({ hotelId: "h1", pin: "654321", ip: "8.8.8.8" }, { sb });
    assert.equal(blocked.status, 429);

    // Owner clears lockout
    await clearKitchenLockoutForHotel("h1", sb);
    assert.equal(sb.rateLimits.has("kds:hotel:day:h1"), false);
    assert.equal(sb.rateLimits.has("kds:hi:h1:9.9.9.9"), false);

    // Now login works again
    const ok = await handleKitchenPinAuth({ hotelId: "h1", pin: "654321", ip: "8.8.8.8" }, { sb });
    assert.equal(ok.status, 200);
  });
});

test("4. Parallel wrong PIN attempts serialize atomically and enforce the 5-attempt lockout", async () => {
  await withKitchenSecret(async () => {
    const sb = createRateLimitDb({
      hotels: [{ id: "h1", kitchen_pin: "123456" }],
    });

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        handleKitchenPinAuth({ hotelId: "h1", pin: "000000", ip: "5.5.5.5" }, { sb })
      )
    );

    const unauthorized = results.filter((r) => r.status === 401);
    const locked = results.filter((r) => r.status === 429);
    assert.equal(unauthorized.length, 4);
    assert.equal(locked.length, 6);

    // Parallel consumeRateLimit bursts also enforce exact ceiling
    const burst = await Promise.all(
      Array.from({ length: 8 }, () => consumeRateLimit("waiter:tbl:h1:3", 2, 30_000, sb))
    );
    assert.equal(burst.filter((b) => b.allowed).length, 2);
    assert.equal(burst.filter((b) => !b.allowed).length, 6);
  });
});

test("5. Migration grants service_role access to every RPC the app invokes", () => {
  const srcRoot = "C:/QR-DINE-CLOUD/src";
  const rpcNames = new Set<string>();

  function scan(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(full);
      else if (/\.(ts|tsx)$/.test(entry.name) && !full.includes("__tests__")) {
        const text = fs.readFileSync(full, "utf8");
        for (const m of text.matchAll(/\.rpc\(\s*["']([a-zA-Z0-9_]+)["']/g)) {
          rpcNames.add(m[1]);
        }
      }
    }
  }
  scan(srcRoot);

  assert.deepEqual(
    Array.from(rpcNames).sort(),
    [
      "apply_session_coupon_atomic",
      "assign_session_order_number_atomic",
      "atomic_decrement_inventory",
      "claim_promotion_weekly_slot",
      "claim_whatsapp_outbox",
      "cleanup_old_order_submissions",
      "consume_rate_limit",
      "erase_customer_everywhere",
      "mark_whatsapp_outbox_dispatch_started",
      "process_loyalty_checkout_atomic",
      "record_login_failure_atomic",
      "recover_stale_whatsapp_outbox",
      "submit_dine_order_idempotent",
      "submit_quick_service_order_idempotent",
      "submit_staff_order_idempotent",
    ]
  );

  const allMigrations = fs
    .readdirSync("C:/QR-DINE-CLOUD/supabase/migrations")
    .filter((f) => f.endsWith(".sql") && !f.endsWith(".rollback.sql") && !f.endsWith("_rollback.sql"))
    .map((f) => fs.readFileSync(path.join("C:/QR-DINE-CLOUD/supabase/migrations", f), "utf8"))
    .join("\n");

  for (const rpc of [
    "apply_session_coupon_atomic",
    "assign_session_order_number_atomic",
    "claim_promotion_weekly_slot",
    "claim_whatsapp_outbox",
    "cleanup_old_order_submissions",
    "erase_customer_everywhere",
    "mark_whatsapp_outbox_dispatch_started",
    "process_loyalty_checkout_atomic",
    "recover_stale_whatsapp_outbox",
    "submit_dine_order_idempotent",
    "submit_quick_service_order_idempotent",
    "submit_staff_order_idempotent",
  ]) {
    assert.ok(allMigrations.includes(`GRANT EXECUTE ON FUNCTION public.${rpc}`), `Missing service_role grant for ${rpc}`);
  }

  const migrationSql = fs.readFileSync(
    "C:/QR-DINE-CLOUD/supabase/migrations/20261228_security_rls_grants_hardening.sql",
    "utf8"
  );
  assert.ok(migrationSql.includes("GRANT USAGE ON SCHEMA public TO service_role;"));
  assert.ok(migrationSql.includes("GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO service_role;"));
  assert.ok(migrationSql.includes("GRANT EXECUTE ON FUNCTION public.consume_rate_limit"));
  assert.ok(migrationSql.includes("GRANT EXECUTE ON FUNCTION public.record_login_failure_atomic"));
  assert.ok(migrationSql.includes("SET search_path = public, pg_temp"));
});
