import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  PhoneCryptoConfigError,
  assertPhoneCryptoConfigured,
  computePhoneHash,
  decryptPhone,
  encryptPhone,
  protectPhone,
  tryProtectPhoneForCheckout,
} from "../phone-crypto";
import {
  buildSafeCsv,
  requestPrivacyErasureOtp,
  sanitizeSpreadsheetCell,
  submitPrivacyErasureTicket,
  verifyPrivacyErasureOtp,
} from "../customer-privacy";
import {
  listAdminErasureRequests,
  resolveAdminErasureRequest,
} from "../admin-erasure";
import {
  extractSafeTargetLabel,
  redactDatabaseSecrets,
} from "../phone-backfill";
import {
  deleteHotelCustomer,
  exportHotelCustomersCsv,
  listHotelCustomers,
} from "../customers-service";
import {
  processLoyaltyOnCheckout,
  recordCustomerWhatsappOptIn,
} from "../session-service";

const VALID_ENC_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const VALID_HASH_KEY =
  "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

async function withKeys<T>(fn: () => Promise<T> | T): Promise<T> {
  const prevEnc = process.env.PHONE_ENCRYPTION_SECRET;
  const prevHash = process.env.PHONE_HASH_SECRET;
  process.env.PHONE_ENCRYPTION_SECRET = VALID_ENC_KEY;
  process.env.PHONE_HASH_SECRET = VALID_HASH_KEY;
  try {
    return await fn();
  } finally {
    if (prevEnc === undefined) delete process.env.PHONE_ENCRYPTION_SECRET;
    else process.env.PHONE_ENCRYPTION_SECRET = prevEnc;
    if (prevHash === undefined) delete process.env.PHONE_HASH_SECRET;
    else process.env.PHONE_HASH_SECRET = prevHash;
  }
}

test("Crypto fails closed without fallback secrets, while checkout helpers do not crash", async () => {
  const prevEnc = process.env.PHONE_ENCRYPTION_SECRET;
  const prevHash = process.env.PHONE_HASH_SECRET;
  const prevSvc = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevWa = process.env.WHATSAPP_KEY_ENCRYPTION_SECRET;

  delete process.env.PHONE_ENCRYPTION_SECRET;
  delete process.env.PHONE_HASH_SECRET;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "some-super-secret-service-role-key-that-must-not-be-used";
  process.env.WHATSAPP_KEY_ENCRYPTION_SECRET = VALID_ENC_KEY;

  try {
    assert.throws(() => assertPhoneCryptoConfigured(), PhoneCryptoConfigError);
    assert.throws(() => encryptPhone("+919876543210"), PhoneCryptoConfigError);
    assert.throws(() => computePhoneHash("+919876543210"), PhoneCryptoConfigError);
    assert.throws(() => protectPhone("+919876543210"), PhoneCryptoConfigError);

    // Checkout-safe wrapper logs and returns configMissing=true rather than throwing
    const res = tryProtectPhoneForCheckout("9876543210");
    assert.deepEqual(res, { ok: false, configMissing: true, invalid: false });

    // Checkout loyalty & opt-in must NOT throw if secrets are absent
    await processLoyaltyOnCheckout("hotel-1", "9876543210", 0, 500, {});
    const optRes = await recordCustomerWhatsappOptIn(
      { hotelId: "hotel-1", phoneNumber: "9876543210", source: "dine_in" },
      {}
    );
    assert.equal(optRes.recorded, false);
  } finally {
    if (prevEnc === undefined) delete process.env.PHONE_ENCRYPTION_SECRET;
    else process.env.PHONE_ENCRYPTION_SECRET = prevEnc;
    if (prevHash === undefined) delete process.env.PHONE_HASH_SECRET;
    else process.env.PHONE_HASH_SECRET = prevHash;
    if (prevSvc === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSvc;
    if (prevWa === undefined) delete process.env.WHATSAPP_KEY_ENCRYPTION_SECRET;
    else process.env.WHATSAPP_KEY_ENCRYPTION_SECRET = prevWa;
  }

  // With both dedicated secrets set, roundtrip encryption/hash works with fresh random IVs
  await withKeys(() => {
    const a = encryptPhone("09876543210");
    const b = encryptPhone("+919876543210");
    assert.notEqual(a, b); // random IV per call
    assert.equal(decryptPhone(a), "+919876543210");
    assert.equal(computePhoneHash("09876543210"), computePhoneHash("+919876543210"));
  });
});

test("Dual-write plaintext + crypto on checkout loyalty & tombstone blocks re-opt-in", async () => {
  await withKeys(async () => {
    const insertedCustomers: any[] = [];
    const tombstones = [{ scope: "global_erasure", hotel_id: null, phone_hash: computePhoneHash("+919876543210") }];

    const mockSb = {
      from(table: string) {
        const filters: Record<string, any> = {};
        const builder: any = {
          select() { return builder; },
          eq(col: string, val: any) { filters[col] = val; return builder; },
          is() { return builder; },
          limit() { return Promise.resolve({ data: table === "customer_opt_out_tombstones" ? tombstones.filter((t) => t.phone_hash === filters.phone_hash) : [] }); },
          maybeSingle() { return Promise.resolve({ data: null }); },
          insert(payload: any) {
            if (table === "customers") insertedCustomers.push(payload);
            return Promise.resolve({ data: payload, error: null });
          },
        };
        return builder;
      },
    };

    // Tombstone blocks opt-in
    const blockedOpt = await recordCustomerWhatsappOptIn(
      { hotelId: "hotel-A", phoneNumber: "+919876543210", source: "dine_in" },
      mockSb
    );
    assert.equal(blockedOpt.recorded, false);
    assert.equal(blockedOpt.optedOutBlocked, true);
    assert.equal(insertedCustomers.length, 0);

    // Non-tombstoned customer gets dual-write plaintext phone + phone_enc + phone_hash + phone_last4
    await processLoyaltyOnCheckout("hotel-A", "9123456789", 0, 650, mockSb);
    assert.equal(insertedCustomers.length, 1);
    assert.equal(insertedCustomers[0].phone, "+919123456789");
    assert.ok(String(insertedCustomers[0].phone_enc).startsWith("enc:v1:"));
    assert.equal(insertedCustomers[0].phone_hash, computePhoneHash("+919123456789"));
    assert.equal(insertedCustomers[0].phone_last4, "6789");
  });
});

test("Hotel A vs Hotel B tenant isolation, owner-only auth routes, formula-injection CSV sanitization & logged export", async () => {
  // Check every /api/hotel/customers route requires owner auth (never requireHotelAccess)
  for (const rel of [
    "src/app/api/hotel/customers/route.ts",
    "src/app/api/hotel/customers/[id]/route.ts",
    "src/app/api/hotel/customers/export/route.ts",
  ]) {
    const src = readFileSync(path.join(process.cwd(), rel), "utf8");
    assert.equal(src.includes("requireHotelOwner"), true, `${rel} must call requireHotelOwner`);
    assert.equal(src.includes("requireHotelAccess"), false, `${rel} must NOT allow staff via requireHotelAccess`);
  }

  // Formula injection tests
  assert.equal(sanitizeSpreadsheetCell("=CMD|'/C calc'!A0"), "'=CMD|'/C calc'!A0");
  assert.equal(sanitizeSpreadsheetCell("+1+1"), "'+1+1");
  assert.equal(sanitizeSpreadsheetCell("-10"), "'-10");
  assert.equal(sanitizeSpreadsheetCell("@SUM(A1:A2)"), "'@SUM(A1:A2)");
  assert.equal(sanitizeSpreadsheetCell("  \t=1+1"), "'  \t=1+1");
  assert.equal(sanitizeSpreadsheetCell("Asha"), "Asha");

  await withKeys(async () => {
    const pA = protectPhone("+919876500001")!;
    const pB = protectPhone("+919876500002")!;
    const rows = [
      {
        id: "cust-a-1",
        hotel_id: "hotel-A",
        name: "=CMD()",
        phone: pA.normalizedE164,
        phone_enc: pA.phoneEnc,
        phone_hash: pA.phoneHash,
        phone_last4: pA.phoneLast4,
        source: "dine_in",
        total_visits: 3,
        monthly_visits: 2,
        total_spent: 1500,
        whatsapp_opt_in: true,
        whatsapp_opt_in_at: "2026-12-01T10:00:00Z",
        whatsapp_opt_in_source: "dine_in",
        whatsapp_opt_out: false,
        whatsapp_opt_out_at: null,
        last_visit_date: "2026-12-20T10:00:00Z",
        created_at: "2026-11-01T10:00:00Z",
        deleted_at: null,
      },
      {
        id: "cust-b-1",
        hotel_id: "hotel-B",
        name: "Hotel B Diner",
        phone: pB.normalizedE164,
        phone_enc: pB.phoneEnc,
        phone_hash: pB.phoneHash,
        phone_last4: pB.phoneLast4,
        source: "quick_service",
        total_visits: 1,
        monthly_visits: 1,
        total_spent: 250,
        whatsapp_opt_in: false,
        whatsapp_opt_in_at: null,
        whatsapp_opt_in_source: null,
        whatsapp_opt_out: false,
        whatsapp_opt_out_at: null,
        last_visit_date: "2026-12-22T10:00:00Z",
        created_at: "2026-12-22T10:00:00Z",
        deleted_at: null,
      },
    ];

    const auditLogs: any[] = [];
    const createTenantSb = () => ({
      from(table: string) {
        const filters: Array<(r: any) => boolean> = [];
        let headMode = false;
        let isCount = false;
        const builder: any = {
          select(_cols?: string, opts?: { count?: string; head?: boolean }) {
            headMode = Boolean(opts?.head);
            isCount = opts?.count === "exact";
            return builder;
          },
          eq(col: string, val: any) {
            filters.push((r) => r[col] === val);
            return builder;
          },
          gte(col: string, val: any) {
            filters.push((r) => Number(r[col] || 0) >= Number(val));
            return builder;
          },
          is(col: string, val: any) {
            filters.push((r) => (r[col] ?? null) === val);
            return builder;
          },
          or() { return builder; },
          order() { return builder; },
          limit() { return builder; },
          range() { return builder; },
          maybeSingle() {
            const matched = (table === "customers" ? rows : []).filter((r) =>
              filters.every((f) => f(r))
            );
            return Promise.resolve({ data: matched[0] || null, error: null });
          },
          then(resolve: any) {
            const matched = (table === "customers" ? rows : []).filter((r) =>
              filters.every((f) => f(r))
            );
            return Promise.resolve({
              data: headMode ? null : matched,
              count: isCount ? matched.length : undefined,
              error: null,
            }).then(resolve);
          },
        };
        return builder;
      },
    });

    const sb = createTenantSb();

    // Hotel A sees ONLY Hotel A rows
    const listA = await listHotelCustomers({ sb, hotelId: "hotel-A" });
    assert.equal(listA.customers.length, 1);
    assert.equal(listA.customers[0].id, "cust-a-1");

    // Hotel B tries to delete Hotel A customer -> 404
    const crossDelete = await deleteHotelCustomer({
      sb,
      hotelId: "hotel-B",
      userId: "owner-B",
      customerId: "cust-a-1",
      logAuditFn: async (e) => { auditLogs.push(e); },
    });
    assert.deepEqual(crossDelete, { ok: false, status: 404, error: "Customer not found." });

    // Hotel A export sanitizes `=CMD()` and logs audit WITHOUT any phone or name
    const exported = await exportHotelCustomersCsv({
      sb,
      hotelId: "hotel-A",
      userId: "owner-A",
      consumeRateLimitFn: async () => ({ allowed: true, remainingAttempts: 4, lockTimeLeft: 0 }),
      logAuditFn: async (e) => { auditLogs.push(e); },
    });
    assert.equal(exported.ok, true);
    if (exported.ok) {
      assert.ok(exported.csv.includes("'=CMD()"));
      assert.equal(exported.csv.includes("Hotel B Diner"), false);
    }
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0].action, "customers.exported");
    const serializedAudit = JSON.stringify(auditLogs[0]);
    assert.equal(serializedAudit.includes("9876500001"), false);
    assert.equal(serializedAudit.includes("=CMD()"), false);
  });
});

test("Privacy endpoints: zero existence disclosure, zero counts returned, rate limiting & 5-attempt OTP lockout", async () => {
  await withKeys(async () => {
    const challenges: any[] = [];
    const tickets: any[] = [];
    const rateCounters = new Map<string, number>();

    const mockLimiter = async (key: string, maxAttempts: number) => {
      const next = (rateCounters.get(key) || 0) + 1;
      rateCounters.set(key, next);
      return {
        allowed: next <= maxAttempts,
        remainingAttempts: Math.max(0, maxAttempts - next),
        lockTimeLeft: next > maxAttempts ? 600 : 0,
      };
    };

    let lastSentOtp = "";
    const mockSb = {
      from(table: string) {
        const filters: Record<string, any> = {};
        const builder: any = {
          select() { return builder; },
          eq(col: string, val: any) { filters[col] = val; return builder; },
          is() { return builder; },
          lt() { return builder; },
          order() { return builder; },
          limit() { return builder; },
          insert(payload: any) {
            if (table === "customer_erasure_challenges") challenges.push({ ...payload });
            if (table === "customer_erasure_requests") tickets.push({ ...payload });
            return Promise.resolve({ error: null });
          },
          update(patch: any) {
            return {
              eq(col: string, val: any) {
                const row = challenges.find((c) => c[col] === val);
                if (row && patch.attempts !== undefined) row.attempts = patch.attempts;
                return {
                  is() {
                    if (patch.verified_at && row && row.attempts < 5 && !row.verified_at) {
                      row.verified_at = patch.verified_at;
                      return {
                        lt() {
                          return {
                            select() {
                              return {
                                maybeSingle: async () => ({ data: { id: row.id } }),
                              };
                            },
                          };
                        },
                      };
                    }
                    return Promise.resolve({ error: null });
                  },
                };
              },
            };
          },
          maybeSingle() {
            if (table === "platform_settings") {
              return Promise.resolve({ data: { whatsapp_connected: true } });
            }
            if (table === "customer_erasure_challenges") {
              const matched = challenges
                .filter((c) => c.phone_hash === filters.phone_hash && !c.verified_at)
                .slice(-1)[0];
              return Promise.resolve({ data: matched || null });
            }
            return Promise.resolve({ data: null });
          },
        };
        return builder;
      },
      async rpc() {
        return {
          data: {
            customersAnonymized: 4,
            backupRowsDeleted: 2,
            closedSessionsScrubbed: 9,
          },
          error: null,
        };
      },
    };

    const sendOtpFn = async (_sb: any, _to: string, otp: string) => {
      lastSentOtp = otp;
      return { sent: true };
    };

    // 1. Existing vs non-existing numbers produce IDENTICAL status & payload
    const existingResp = await requestPrivacyErasureOtp(
      { sb: mockSb, ip: "1.2.3.4", rawPhone: "9876543210" },
      { sendOtpFn, consumeRateLimitFn: mockLimiter }
    );
    const nonExistingResp = await requestPrivacyErasureOtp(
      { sb: mockSb, ip: "5.6.7.8", rawPhone: "9999900000" },
      { sendOtpFn, consumeRateLimitFn: mockLimiter }
    );
    assert.deepEqual(existingResp, nonExistingResp);
    assert.equal(existingResp.status, 200);

    // 2. Five wrong OTP guesses lock out the challenge, even if 6th try uses the right OTP
    const targetOtp = challenges[1]; // otp sent for 9999900000
    assert.ok(lastSentOtp.length === 6);
    for (let i = 0; i < 5; i++) {
      const bad = await verifyPrivacyErasureOtp(
        { sb: mockSb, ip: "5.6.7.8", rawPhone: "9999900000", otpCode: "000000" },
        { consumeRateLimitFn: mockLimiter }
      );
      assert.equal(bad.status, 400);
    }
    assert.equal(targetOtp.attempts, 5);
    const blockedGoodCode = await verifyPrivacyErasureOtp(
      { sb: mockSb, ip: "5.6.7.8", rawPhone: "9999900000", otpCode: lastSentOtp },
      { consumeRateLimitFn: mockLimiter }
    );
    assert.equal(blockedGoodCode.status, 400);

    // 3. Valid OTP on unlocked challenge returns ZERO counts in public JSON
    // Request a fresh OTP for 9811111111
    let otpForSuccess = "";
    await requestPrivacyErasureOtp(
      { sb: mockSb, ip: "9.9.9.9", rawPhone: "9811111111" },
      {
        sendOtpFn: async (_s, _to, otp) => {
          otpForSuccess = otp;
          return { sent: true };
        },
        consumeRateLimitFn: mockLimiter,
      }
    );
    const okErase = await verifyPrivacyErasureOtp(
      { sb: mockSb, ip: "9.9.9.9", rawPhone: "9811111111", otpCode: otpForSuccess },
      { consumeRateLimitFn: mockLimiter }
    );
    assert.equal(okErase.status, 200);
    assert.equal(okErase.body.ok, true);
    const serializedBody = JSON.stringify(okErase.body);
    assert.equal(serializedBody.includes("customersAnonymized"), false);
    assert.equal(serializedBody.includes("sessionsScrubbed"), false);
    assert.equal(serializedBody.includes("backupRowsDeleted"), false);

    // 4. Support ticket endpoint rate limits per phoneHash (max 3/hr -> 4th gets 429) & reveals zero counts
    for (let i = 1; i <= 3; i++) {
      const t = await submitPrivacyErasureTicket(
        { sb: mockSb, ip: `10.0.0.${i}`, rawPhone: "9822222222", note: "Please delete" },
        { consumeRateLimitFn: mockLimiter }
      );
      assert.equal(t.status, 200);
      assert.equal(JSON.stringify(t.body).includes("customers"), false);
    }
    const rateLimitedTicket = await submitPrivacyErasureTicket(
      { sb: mockSb, ip: "10.0.0.4", rawPhone: "9822222222", note: "Spam" },
      { consumeRateLimitFn: mockLimiter }
    );
    assert.equal(rateLimitedTicket.status, 429);
  });
});

test("Backfill script enforces target DB display, interactive confirmation, and NEVER prints DB passwords", () => {
  const scriptSrc = readFileSync(
    path.join(process.cwd(), "scripts/backfill-customer-phone-crypto.ts"),
    "utf8"
  );
  assert.equal(scriptSrc.includes("assertPhoneCryptoConfigured()"), true);
  assert.equal(scriptSrc.includes("extractSafeTargetLabel"), true);
  assert.equal(scriptSrc.includes("redactDatabaseSecrets"), true);
  assert.equal(scriptSrc.includes("isTTY"), true);
  assert.equal(scriptSrc.includes('answer.trim() !== "YES"'), true);
  assert.equal(scriptSrc.includes("DATABASE_URL : ${targetLabel}"), true);

  const sampleConn =
    "postgresql://postgres.proj:MySuper$ecretPass99!@aws-0-ap-south-1.pooler.supabase.com:6543/postgres?sslmode=require";
  const label = extractSafeTargetLabel(sampleConn);
  assert.equal(label, "aws-0-ap-south-1.pooler.supabase.com:6543/postgres");
  assert.equal(label.includes("MySuper$ecretPass99!"), false);
  assert.equal(label.includes("postgres.proj"), false);

  const redactedErr = redactDatabaseSecrets(
    `Connection failed for ${sampleConn} (postgresql://admin:AnotherSecret123@db.internal:5432/app)`,
    sampleConn
  );
  assert.equal(redactedErr.includes("MySuper$ecretPass99!"), false);
  assert.equal(redactedErr.includes("AnotherSecret123"), false);
  assert.ok(redactedErr.includes("[REDACTED_DATABASE_URL]"));
  assert.ok(redactedErr.includes("postgresql://[redacted]:[redacted]@db.internal:5432/app"));
});

test("Admin erasure routes enforce requireSuperAdmin, mask numbers, require reason >= 10 chars, resolve/reject & audit log", async () => {
  for (const rel of [
    "src/app/api/admin/erasure-requests/route.ts",
    "src/app/api/admin/erasure-requests/[id]/route.ts",
  ]) {
    const src = readFileSync(path.join(process.cwd(), rel), "utf8");
    assert.equal(src.includes("requireSuperAdmin"), true, `${rel} must call requireSuperAdmin`);
    assert.equal(src.includes("requireHotelOwner"), false);
    assert.equal(src.includes("requireHotelAccess"), false);
  }

  await withKeys(async () => {
    const p1 = protectPhone("+919876543210")!;
    const p2 = protectPhone("+919811122233")!;
    const reqRows: any[] = [
      {
        id: "req-1",
        ticket_ref: "REQ-ALPHA1",
        phone_hash: p1.phoneHash,
        phone_enc: p1.phoneEnc,
        phone_last4: "3210",
        requester_note: "Visited Hotel A",
        status: "open",
        resolved_by: null,
        resolved_at: null,
        resolution_note: null,
        created_at: "2026-12-31T10:00:00Z",
      },
      {
        id: "req-2",
        ticket_ref: "REQ-BETA2",
        phone_hash: p2.phoneHash,
        phone_enc: p2.phoneEnc,
        phone_last4: "2233",
        requester_note: "Spam ticket test",
        status: "open",
        resolved_by: null,
        resolved_at: null,
        resolution_note: null,
        created_at: "2026-12-31T11:00:00Z",
      },
    ];
    const auditLogs: any[] = [];
    const rpcCalls: any[] = [];

    const mockSb: any = {
      from(table: string) {
        const filters: Record<string, any> = {};
        const builder: any = {
          select() { return builder; },
          eq(col: string, val: any) { filters[col] = val; return builder; },
          order() { return builder; },
          limit() { return builder; },
          maybeSingle: async () => {
            if (table !== "customer_erasure_requests") return { data: null, error: null };
            const found = reqRows.find((r) => r.id === filters.id);
            return { data: found ? { ...found } : null, error: null };
          },
          update(patch: any) {
            const uFilters: Record<string, any> = {};
            const uChain: any = {
              eq(col: string, val: any) { uFilters[col] = val; return uChain; },
              select() { return uChain; },
              maybeSingle: async () => {
                const row = reqRows.find((r) =>
                  Object.entries(uFilters).every(([k, v]) => r[k] === v)
                );
                if (!row) return { data: null, error: null };
                Object.assign(row, patch);
                return { data: { id: row.id }, error: null };
              },
            };
            return uChain;
          },
          insert: async (rows: any[]) => {
            if (table === "platform_audit_logs") auditLogs.push(...rows);
            return { error: null };
          },
          then(resolve: any) {
            const matched = reqRows.filter((r) =>
              Object.entries(filters).every(([k, v]) => r[k] === v)
            );
            return Promise.resolve({ data: matched, error: null }).then(resolve);
          },
        };
        return builder;
      },
      async rpc(name: string, args: any) {
        rpcCalls.push({ name, args });
        const row = reqRows.find((r) => r.phone_hash === args.p_phone_hash && r.status === "open");
        if (row) {
          row.status = "verified_erased";
          row.phone_enc = null;
          row.phone_last4 = null;
          row.resolution_note = args.p_reason;
        }
        return { data: { customersAnonymized: 1 }, error: null };
      },
    };

    // 1. Listing exposes maskedPhone ONLY, zero phone_enc or phone_hash or full numbers
    const list = await listAdminErasureRequests({ sb: mockSb, status: "open" });
    assert.equal(list.length, 2);
    const listJson = JSON.stringify(list);
    assert.equal(listJson.includes("9876543210"), false);
    assert.equal(listJson.includes("enc:v1:"), false);
    assert.equal(listJson.includes(p1.phoneHash), false);
    assert.equal(list[0].maskedPhone, "******3210");

    // 2. Short/empty reason is rejected
    const badReason = await resolveAdminErasureRequest({
      sb: mockSb,
      adminUserId: "super-1",
      requestId: "req-1",
      action: "verify_and_erase",
      reason: "short",
    });
    assert.equal(badReason.ok, false);
    assert.equal(badReason.status, 400);

    // 3. Verify & Erase executes erase_customer_everywhere with transient decrypted E.164 and audit logs without PII
    const okErase = await resolveAdminErasureRequest({
      sb: mockSb,
      adminUserId: "super-1",
      requestId: "req-1",
      action: "verify_and_erase",
      reason: "Verified customer ownership over WhatsApp support ticket #991",
    });
    assert.equal(okErase.ok, true);
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].name, "erase_customer_everywhere");
    assert.equal(rpcCalls[0].args.p_normalized_phone, "+919876543210");
    assert.equal(rpcCalls[0].args.p_channel, "support_ticket");
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0].action, "admin.erasure_request.verified_erased");
    assert.equal(JSON.stringify(auditLogs[0]).includes("9876543210"), false);

    // Re-running on same ticket returns 409 conflict
    const replay = await resolveAdminErasureRequest({
      sb: mockSb,
      adminUserId: "super-1",
      requestId: "req-1",
      action: "reject",
      reason: "Duplicate replay attempt check",
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.status, 409);

    // 4. Reject wipes encrypted phone + writes non-PII audit log
    const okReject = await resolveAdminErasureRequest({
      sb: mockSb,
      adminUserId: "super-1",
      requestId: "req-2",
      action: "reject",
      reason: "Requester did not respond to verification follow-up",
    });
    assert.equal(okReject.ok, true);
    assert.equal(reqRows[1].status, "rejected");
    assert.equal(reqRows[1].phone_enc, null);
    assert.equal(reqRows[1].phone_last4, null);
    assert.equal(auditLogs[1].action, "admin.erasure_request.rejected");
    assert.equal(JSON.stringify(auditLogs[1]).includes("9811122233"), false);
  });
});
