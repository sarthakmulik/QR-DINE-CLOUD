import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { deflateRawSync } from "zlib";
import ExcelJS from "exceljs";
import { PGlite } from "@electric-sql/pglite";
import {
  IMPORT_CONSENT_DECLARATION_VERSION,
  ImportValidationError,
  buildImportConsentDeclaration,
  commitCustomerImport,
  generateImportTemplateCsv,
  generateImportTemplateXlsx,
  previewCustomerImport,
  validateXlsxZipBuffer,
} from "../customer-import";
import { computePhoneHash, protectPhone } from "../phone-crypto";

const PHASE1_SQL = readFileSync(
  path.join(process.cwd(), "supabase/migrations/20261231_customers_phase1_crypto_and_privacy.sql"),
  "utf8"
);
const PHASE2_SQL = readFileSync(
  path.join(process.cwd(), "supabase/migrations/20270101_customers_phase2_import.sql"),
  "utf8"
);
const PHASE2_ROLLBACK_SQL = readFileSync(
  path.join(process.cwd(), "supabase/migrations/20270101_customers_phase2_import_rollback.sql"),
  "utf8"
);

function setTestCryptoEnv() {
  process.env.PHONE_ENCRYPTION_SECRET =
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.PHONE_HASH_SECRET =
    "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
}

function buildMinimalZip(entries: Array<{ name: string; data: Buffer; forgedUncompressedSize?: number }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const compressed = deflateRawSync(e.data);
    const nameBuf = Buffer.from(e.name, "utf8");
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(e.forgedUncompressedSize ?? e.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, compressed);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(e.forgedUncompressedSize ?? e.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);

    cdParts.push(cd);
    offset += local.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt16LE(entries.length, 12);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function createInMemoryImportSb(opts?: {
  initialCustomers?: any[];
  initialTombstones?: any[];
}) {
  const customers: any[] = [...(opts?.initialCustomers || [])];
  const tombstones: any[] = [...(opts?.initialTombstones || [])];
  const importJobs: any[] = [];
  const auditLogs: any[] = [];
  let seq = 1;

  const sb: any = {
    customers,
    tombstones,
    importJobs,
    auditLogs,
    from(table: string) {
      const filters: Array<(r: any) => boolean> = [];
      let pendingInsert: any = null;
      let pendingUpdate: any = null;
      let selectAfterMutate = false;

      const getPool = () => {
        if (table === "customers") return customers;
        if (table === "customer_opt_out_tombstones") return tombstones;
        if (table === "customer_import_jobs") return importJobs;
        if (table === "platform_audit_logs") return auditLogs;
        return [];
      };

      const chain: any = {
        select() {
          if (pendingInsert || pendingUpdate) selectAfterMutate = true;
          return chain;
        },
        eq(col: string, val: any) {
          filters.push((r) => r[col] === val);
          return chain;
        },
        is(col: string, val: any) {
          filters.push((r) => (r[col] ?? null) === val);
          return chain;
        },
        in(col: string, vals: any[]) {
          const set = new Set(vals);
          filters.push((r) => set.has(r[col]));
          return chain;
        },
        insert(payload: any) {
          const rows = Array.isArray(payload) ? payload : [payload];
          const pool = getPool();
          for (const raw of rows) {
            const row = { id: raw.id || `gen-${seq++}`, ...raw };
            if (table === "customers") {
              const dup = customers.find(
                (c) =>
                  c.deleted_at == null &&
                  c.hotel_id === row.hotel_id &&
                  ((row.phone_hash && c.phone_hash === row.phone_hash) ||
                    (row.phone && c.phone === row.phone))
              );
              if (dup) {
                return Promise.resolve({
                  data: null,
                  error: { code: "23505", message: "duplicate customer" },
                });
              }
            }
            if (table === "customer_import_jobs") {
              const dup = importJobs.find(
                (j) => j.hotel_id === row.hotel_id && j.idempotency_key === row.idempotency_key
              );
              if (dup) {
                return Promise.resolve({
                  data: null,
                  error: { code: "23505", message: "duplicate import job" },
                });
              }
            }
            pool.push(row);
          }
          pendingInsert = rows;
          return chain;
        },
        update(patch: Record<string, any>) {
          pendingUpdate = patch;
          return chain;
        },
        maybeSingle: async () => {
          const matched = getPool().filter((r) => filters.every((f) => f(r)));
          return { data: matched[0] || null, error: null };
        },
        then(resolve: any) {
          if (pendingUpdate) {
            const pool = getPool();
            for (const r of pool) {
              if (filters.every((f) => f(r))) {
                Object.assign(r, pendingUpdate);
              }
            }
            return Promise.resolve({ data: selectAfterMutate ? [] : null, error: null }).then(resolve);
          }
          if (pendingInsert) {
            return Promise.resolve({ data: pendingInsert, error: null }).then(resolve);
          }
          const matched = getPool().filter((r) => filters.every((f) => f(r)));
          return Promise.resolve({ data: matched, error: null }).then(resolve);
        },
      };
      return chain;
    },
  };

  return sb;
}

test("Real Postgres DB: Phase 2 migration rejects pos_receipt, blocks anon/authenticated, and rollback keeps proof of consent", async () => {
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
    CREATE TABLE public.whatsapp_promotions (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), hotel_id UUID NOT NULL, title TEXT);
    CREATE TABLE public.whatsapp_promotion_recipients (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), promotion_id UUID NOT NULL, hotel_id UUID, customer_id UUID, normalized_phone TEXT NOT NULL, customer_name TEXT, unsubscribe_link_id UUID, outbox_id UUID, status TEXT NOT NULL DEFAULT 'pending', skip_reason TEXT, sent_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE OR REPLACE FUNCTION public.normalize_phone_e164(p_raw TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$ SELECT p_raw; $$;
  `);

  await db.exec(PHASE1_SQL);
  await db.exec(PHASE2_SQL);

  const hotelId = "11111111-1111-4111-8111-111111111111";
  const userId = "22222222-2222-4222-8222-222222222222";
  await db.query(`INSERT INTO public.hotels (id, name) VALUES ($1, 'Royal Spice')`, [hotelId]);

  await db.query(
    `INSERT INTO public.customer_import_jobs
      (id, hotel_id, uploaded_by, idempotency_key, file_format, status, total_rows, declaration_accepted, declaration_version, declaration_text)
     VALUES ($1, $2, $3, 'idem-1', 'xlsx', 'completed', 5, true, 'v1_2027_01', 'Exact Royal Spice text')`,
    ["33333333-3333-4333-8333-333333333333", hotelId, userId]
  );

  // pos_receipt MUST be rejected by SQL CHECK constraint
  await assert.rejects(
    () =>
      db.query(
        `INSERT INTO public.customers (hotel_id, phone, import_consent_method) VALUES ($1, '+919876543210', 'pos_receipt')`,
        [hotelId]
      ),
    /check/i
  );

  // Valid provenance succeeds
  await db.query(
    `INSERT INTO public.customers (hotel_id, phone, import_consent_date, import_consent_method, import_job_id)
     VALUES ($1, '+919876543210', '2026-12-20', 'paper_form', $2)`,
    [hotelId, "33333333-3333-4333-8333-333333333333"]
  );

  // anon/authenticated blocked from customer_import_jobs
  await db.exec("BEGIN;");
  await db.exec("SET LOCAL ROLE anon;");
  await assert.rejects(() => db.query(`SELECT * FROM public.customer_import_jobs`), /permission denied/i);
  await db.exec("ROLLBACK;");

  // Rollback keeps customer_import_jobs + provenance columns
  await db.exec(PHASE2_ROLLBACK_SQL);
  const jobs = await db.query<{ declaration_version: string; declaration_text: string }>(
    `SELECT declaration_version, declaration_text FROM public.customer_import_jobs`
  );
  assert.equal(jobs.rows.length, 1);
  assert.equal(jobs.rows[0].declaration_version, "v1_2027_01");

  const cust = await db.query<{ import_consent_method: string }>(
    `SELECT import_consent_method FROM public.customers`
  );
  assert.equal(cust.rows[0].import_consent_method, "paper_form");

  await db.close();
});

test("Import preview & commit enforce owner-only auth, dual consent fields, no pos_receipt, opt-out supremacy & formula safety", async () => {
  for (const rel of [
    "src/app/api/hotel/customers/import/template/route.ts",
    "src/app/api/hotel/customers/import/preview/route.ts",
    "src/app/api/hotel/customers/import/commit/route.ts",
  ]) {
    const src = readFileSync(path.join(process.cwd(), rel), "utf8");
    assert.equal(src.includes("requireHotelOwner"), true);
    assert.equal(src.includes("requireHotelAccess"), false);
  }

  setTestCryptoEnv();
  const optedOutPhone = protectPhone("+919876543210")!;
  const existingLoyalPhone = protectPhone("+919811122233")!;
  const tombstonedPhone = protectPhone("+919822233344")!;

  const sb = createInMemoryImportSb({
    initialCustomers: [
      {
        id: "c-optout",
        hotel_id: "hotel-A",
        phone: optedOutPhone.normalizedE164,
        phone_enc: optedOutPhone.phoneEnc,
        phone_hash: optedOutPhone.phoneHash,
        phone_last4: optedOutPhone.phoneLast4,
        name: "Opted Out Guest",
        total_visits: 4,
        total_spent: 2000,
        whatsapp_opt_in: false,
        whatsapp_opt_out: true,
        deleted_at: null,
      },
      {
        id: "c-loyal",
        hotel_id: "hotel-A",
        phone: existingLoyalPhone.normalizedE164,
        phone_enc: existingLoyalPhone.phoneEnc,
        phone_hash: existingLoyalPhone.phoneHash,
        phone_last4: existingLoyalPhone.phoneLast4,
        name: "Loyal Guest",
        total_visits: 8,
        total_spent: 6400,
        whatsapp_opt_in: true,
        whatsapp_opt_out: false,
        deleted_at: null,
      },
    ],
    initialTombstones: [
      { scope: "global_erasure", hotel_id: null, phone_hash: tombstonedPhone.phoneHash },
    ],
  });

  const csvContent = [
    "name,phone,consent_date,consent_method",
    "Opted Out Retry,9876543210,2026-12-20,paper_form", // must skip opt-out
    "Tombstoned Erased,9822233344,2026-12-20,website_form", // must skip tombstone
    "Loyal Guest ContactOnly,9811122233,,", // preserves existing opt-in & spend!
    "Half Date Only,9833344455,2026-12-20,", // error: missing method
    "Half Method Only,9844455566,,paper_form", // error: missing date
    "Receipt Not Allowed,9855566677,2026-12-20,pos_receipt", // error: pos_receipt disallowed
    "=CMD(),9866677788,,", // contact only, formula neutralized
    "Consented New,09877788899,2026-12-21,verbal_in_store", // consented new
    "Consented New Dup,+919877788899,2026-12-21,verbal_in_store", // duplicate in file
  ].join("\n");

  const preview = await previewCustomerImport({
    sb,
    hotelId: "hotel-A",
    hotelName: "Spice Courtyard",
    userId: "owner-1",
    fileFormat: "csv",
    buffer: Buffer.from(csvContent, "utf8"),
    consumeRateLimitFn: async () => ({ allowed: true, remainingAttempts: 19, lockTimeLeft: 0 }),
  });

  assert.equal(preview.summary.skippedOptedOut, 2);
  assert.equal(preview.summary.existingCustomer, 1);
  assert.equal(preview.summary.validContactOnly, 1);
  assert.equal(preview.summary.validWithConsent, 1);
  assert.equal(preview.summary.duplicateInFile, 1);
  assert.equal(preview.summary.invalid, 3);
  assert.equal(preview.requiresDeclaration, true);
  assert.ok(preview.declarationText.includes("Spice Courtyard"));
  assert.ok(preview.issuesCsv?.includes("Billing receipts alone are not valid consent"));
  assert.ok(preview.issuesCsv?.includes("Both consent_date and consent_method are required together"));

  // Cross-hotel token must fail 403
  await assert.rejects(
    () =>
      commitCustomerImport({
        sb,
        hotelId: "hotel-B",
        hotelName: "Other Hotel",
        userId: "owner-1",
        commitToken: preview.commitToken!,
        declarationAccepted: true,
        consumeRateLimitFn: async () => ({ allowed: true, remainingAttempts: 9, lockTimeLeft: 0 }),
      }),
    (e: any) => e instanceof ImportValidationError && e.status === 403
  );

  // Unchecked declaration must fail 400 when consented rows exist
  await assert.rejects(
    () =>
      commitCustomerImport({
        sb,
        hotelId: "hotel-A",
        hotelName: "Spice Courtyard",
        userId: "owner-1",
        commitToken: preview.commitToken!,
        declarationAccepted: false,
        consumeRateLimitFn: async () => ({ allowed: true, remainingAttempts: 9, lockTimeLeft: 0 }),
      }),
    (e: any) => e instanceof ImportValidationError && e.status === 400
  );

  // Accepted declaration commits cleanly
  const committed = await commitCustomerImport({
    sb,
    hotelId: "hotel-A",
    hotelName: "Spice Courtyard",
    userId: "owner-1",
    commitToken: preview.commitToken!,
    declarationAccepted: true,
    consumeRateLimitFn: async () => ({ allowed: true, remainingAttempts: 9, lockTimeLeft: 0 }),
  });

  assert.equal(committed.insertedCount, 2); // '=CMD() contact-only + Consented New
  assert.equal(committed.consentedCount, 1);
  assert.equal(committed.skippedOptOutCount, 2);

  // Verify stored customer rows & security invariants
  const contactOnlyCust = sb.customers.find((c: any) => c.phone === "+919866677788");
  assert.equal(contactOnlyCust.name, "'=CMD()"); // neutralized!
  assert.equal(contactOnlyCust.whatsapp_opt_in, false);
  assert.ok(String(contactOnlyCust.phone_enc).startsWith("enc:v1:"));
  assert.equal(contactOnlyCust.phone_hash, computePhoneHash("+919866677788"));

  const consentedNew = sb.customers.find((c: any) => c.phone === "+919877788899");
  assert.equal(consentedNew.whatsapp_opt_in, true);
  assert.equal(consentedNew.import_consent_method, "verbal_in_store");
  assert.equal(consentedNew.import_consent_date, "2026-12-21");

  const loyal = sb.customers.find((c: any) => c.id === "c-loyal");
  assert.equal(loyal.total_visits, 8);
  assert.equal(loyal.total_spent, 6400);
  assert.equal(loyal.whatsapp_opt_in, true); // never downgraded!

  const optOutStillBlocked = sb.customers.find((c: any) => c.id === "c-optout");
  assert.equal(optOutStillBlocked.whatsapp_opt_in, false);
  assert.equal(optOutStillBlocked.whatsapp_opt_out, true);

  // Job proves exact restaurant declaration version & zero raw files/numbers in audit log
  assert.equal(sb.importJobs.length, 1);
  assert.equal(sb.importJobs[0].declaration_version, IMPORT_CONSENT_DECLARATION_VERSION);
  assert.equal(
    sb.importJobs[0].declaration_text,
    buildImportConsentDeclaration("Spice Courtyard")
  );
  assert.equal("filename" in sb.importJobs[0], false);
  assert.equal(JSON.stringify(sb.auditLogs[0]).includes("9877788899"), false);
});

test("Malicious and oversized .xlsx / .xls / .xlsm files are rejected before decompression", async () => {
  // 1. Legacy .xls magic bytes
  const xlsFake = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]);
  assert.throws(() => validateXlsxZipBuffer(xlsFake), /Legacy binary \.xls/);

  // 2. Macro-enabled .xlsm with xl/vbaProject.bin
  const xlsmZip = buildMinimalZip([
    { name: "xl/vbaProject.bin", data: Buffer.from("macro payload") },
  ]);
  assert.throws(() => validateXlsxZipBuffer(xlsmZip), /Macro-enabled workbooks/);

  // 3. External link attack
  const extZip = buildMinimalZip([
    { name: "xl/externalLinks/externalLink1.xml", data: Buffer.from("<ext/>") },
  ]);
  assert.throws(() => validateXlsxZipBuffer(extZip), /External links/);

  // 4. Zip path traversal
  const traversalZip = buildMinimalZip([
    { name: "../../etc/passwd", data: Buffer.from("root") },
  ]);
  assert.throws(() => validateXlsxZipBuffer(traversalZip), /Unsafe file path/);

  // 5. Forged Central Directory uncompressed size (actual DEFLATE expands > 15 MB)
  const hugeZeros = Buffer.alloc(16 * 1024 * 1024, 0); // compresses to ~16 KB!
  const zipBomb = buildMinimalZip([
    { name: "xl/worksheets/sheet1.xml", data: hugeZeros, forgedUncompressedSize: 500 },
  ]);
  assert.ok(zipBomb.length < 50 * 1024);
  assert.throws(() => validateXlsxZipBuffer(zipBomb), /decompression safety limits/i);

  // 6. Templates generate cleanly
  const csvTpl = generateImportTemplateCsv();
  assert.ok(csvTpl.includes("name,phone,consent_date,consent_method"));
  const xlsxTpl = await generateImportTemplateXlsx();
  validateXlsxZipBuffer(xlsxTpl);
});

test("Full 5,000-row XLSX import fits well within Vercel limits and commit retries idempotently without duplicates", async () => {
  setTestCryptoEnv();

  // Build genuine 5,000-row .xlsx workbook in memory
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet("Customers");
  sheet.addRow(["name", "phone", "consent_date", "consent_method"]);
  for (let i = 0; i < 5000; i++) {
    const num = String(9000000000 + i);
    sheet.addRow([`Customer ${i}`, num, i % 2 === 0 ? "2026-12-15" : "", i % 2 === 0 ? "paper_form" : ""]);
  }
  const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());
  assert.ok(xlsxBuf.length < 2 * 1024 * 1024, `5000-row XLSX too big: ${xlsxBuf.length} bytes`);

  const sb = createInMemoryImportSb();

  const t0 = Date.now();
  const preview = await previewCustomerImport({
    sb,
    hotelId: "hotel-5k",
    hotelName: "Scale Bistro",
    userId: "owner-5k",
    fileFormat: "xlsx",
    buffer: xlsxBuf,
    consumeRateLimitFn: async () => ({ allowed: true, remainingAttempts: 19, lockTimeLeft: 0 }),
  });
  const previewMs = Date.now() - t0;

  assert.equal(preview.totalRows, 5000);
  assert.equal(preview.summary.validWithConsent, 2500);
  assert.equal(preview.summary.validContactOnly, 2500);
  assert.equal(preview.summary.readyToImportCount, 5000);
  // Must comfortably clear Vercel's 4.5 MB request body ceiling
  assert.ok(
    preview.commitTokenBytes < 1024 * 1024,
    `commitTokenBytes (${preview.commitTokenBytes}) unexpectedly large`
  );

  const t1 = Date.now();
  const firstCommit = await commitCustomerImport({
    sb,
    hotelId: "hotel-5k",
    hotelName: "Scale Bistro",
    userId: "owner-5k",
    commitToken: preview.commitToken!,
    declarationAccepted: true,
    consumeRateLimitFn: async () => ({ allowed: true, remainingAttempts: 9, lockTimeLeft: 0 }),
  });
  const commitMs = Date.now() - t1;

  assert.equal(firstCommit.insertedCount, 5000);
  assert.equal(firstCommit.consentedCount, 2500);
  assert.equal(sb.customers.length, 5000);
  assert.ok(previewMs < 5000, `5000-row preview too slow: ${previewMs}ms`);
  assert.ok(commitMs < 5000, `5000-row commit too slow: ${commitMs}ms`);

  // Retry exact same commitToken -> idempotent return, ZERO duplicate customers!
  const retryCommit = await commitCustomerImport({
    sb,
    hotelId: "hotel-5k",
    hotelName: "Scale Bistro",
    userId: "owner-5k",
    commitToken: preview.commitToken!,
    declarationAccepted: true,
    consumeRateLimitFn: async () => ({ allowed: true, remainingAttempts: 9, lockTimeLeft: 0 }),
  });
  assert.equal(retryCommit.alreadyCommitted, true);
  assert.equal(retryCommit.insertedCount, 5000);
  assert.equal(sb.customers.length, 5000);
});
