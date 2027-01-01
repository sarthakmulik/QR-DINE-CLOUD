import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "crypto";
import { deflateSync, inflateRawSync, inflateSync } from "zlib";
import ExcelJS from "exceljs";
import {
  buildSafeCsv,
  hasHotelOptOutOrErasureTombstone,
  sanitizeSpreadsheetCell,
} from "./customer-privacy";
import { maskPhoneLast4, normalizePhoneE164 } from "./phone";
import {
  assertPhoneCryptoConfigured,
  computePhoneHash,
  getPhoneEncryptionKey,
  protectPhone,
} from "./phone-crypto";
import { consumeRateLimit } from "./rate-limit";

export const IMPORT_MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MB
export const IMPORT_MAX_DATA_ROWS = 5000;
export const IMPORT_CONSENT_METHODS = [
  "paper_form",
  "website_form",
  "verbal_in_store",
] as const;
export type ImportConsentMethod = (typeof IMPORT_CONSENT_METHODS)[number];

export const IMPORT_CONSENT_DECLARATION_VERSION = "v1_2027_01";

export function buildImportConsentDeclaration(hotelName: string): string {
  const safeName = String(hotelName || "this restaurant").trim() || "this restaurant";
  return `I confirm that every contact with a consent date in this import explicitly agreed to receive promotional WhatsApp offers from ${safeName}, that I hold verifiable consent records, and that this list was not purchased or collected solely from billing receipts.`;
}

export class ImportValidationError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "ImportValidationError";
    this.status = status;
  }
}

export type ImportPreviewCategory =
  | "valid_contact_only"
  | "valid_with_consent"
  | "existing_customer"
  | "duplicate_in_file"
  | "skipped_opted_out"
  | "invalid";

export interface ImportPreviewSampleRow {
  rowNumber: number;
  name: string;
  maskedPhone: string;
  consentDate: string | null;
  consentMethod: string | null;
  status: ImportPreviewCategory;
  note: string;
}

export interface ImportIssueReportRow {
  rowNumber: number;
  name: string;
  maskedPhone: string;
  status: "duplicate_in_file" | "skipped_opted_out" | "invalid";
  reason: string;
}

export interface ImportPreviewResult {
  fileFormat: "csv" | "xlsx";
  totalRows: number;
  summary: {
    validContactOnly: number;
    validWithConsent: number;
    existingCustomer: number;
    duplicateInFile: number;
    skippedOptedOut: number;
    invalid: number;
    readyToImportCount: number;
    newConsentCount: number;
  };
  requiresDeclaration: boolean;
  declarationVersion: string;
  declarationText: string;
  previewRows: ImportPreviewSampleRow[];
  issuesCsv: string | null;
  commitToken: string | null;
  commitTokenBytes: number;
}

type CompactCommitRow = [
  e164: string,
  name: string | null,
  consentDate: string | null,
  consentMethod: ImportConsentMethod | null
];

interface CommitTokenPayload {
  v: 1;
  jobId: string;
  hotelId: string;
  userId: string;
  fileFormat: "csv" | "xlsx";
  totalRows: number;
  skippedOptOutCount: number;
  duplicateCount: number;
  errorCount: number;
  exp: number;
  rows: CompactCommitRow[];
}

const TOKEN_PREFIX = "imp:v1:";
const MAX_ZIP_ENTRIES = 120;
const MAX_SINGLE_UNCOMPRESSED_BYTES = 15 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;
const MAX_COMPRESSION_RATIO = 120;

/**
 * Inspects ZIP Central Directory BEFORE inflating any bytes into memory.
 * Blocks legacy .xls, macro-enabled .xlsm, external links, path traversal, and ZIP bombs.
 */
export function validateXlsxZipBuffer(buffer: Buffer): void {
  if (!buffer || buffer.length === 0) {
    throw new ImportValidationError("Uploaded file is empty.");
  }
  if (buffer.length > IMPORT_MAX_FILE_BYTES) {
    throw new ImportValidationError("File exceeds the 2 MB maximum upload limit.", 413);
  }

  // Legacy OLE2 binary .xls signature: D0 CF 11 E0 A1 B1 1A E1
  if (
    buffer.length >= 8 &&
    buffer[0] === 0xd0 &&
    buffer[1] === 0xcf &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xe0
  ) {
    throw new ImportValidationError(
      "Legacy binary .xls files are not supported. Please save as .xlsx or .csv."
    );
  }

  // Require PKZip local file header signature
  if (
    buffer.length < 22 ||
    buffer[0] !== 0x50 ||
    buffer[1] !== 0x4b ||
    buffer[2] !== 0x03 ||
    buffer[3] !== 0x04
  ) {
    throw new ImportValidationError("Invalid .xlsx file format.");
  }

  // Locate End of Central Directory (PK\x05\x06) scanning from the end
  const minStart = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minStart; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new ImportValidationError("Corrupted .xlsx archive (missing ZIP directory).");
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0 || totalEntries > MAX_ZIP_ENTRIES) {
    throw new ImportValidationError(
      "The .xlsx archive contains too many entries or is invalid."
    );
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new ImportValidationError("Corrupted .xlsx central directory.");
  }

  let cursor = cdOffset;
  let cumulativeUncompressed = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new ImportValidationError("Corrupted .xlsx entry header.");
    }
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const method = buffer.readUInt16LE(cursor + 10);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new ImportValidationError("Oversized ZIP64 .xlsx files are not allowed.", 413);
    }

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd > buffer.length) {
      throw new ImportValidationError("Malformed .xlsx filename entry.");
    }

    const entryName = buffer.toString("utf8", cursor + 46, nameEnd);
    const lowerName = entryName.toLowerCase();

    if (
      entryName.includes("..") ||
      entryName.startsWith("/") ||
      entryName.startsWith("\\")
    ) {
      throw new ImportValidationError("Unsafe file path detected inside .xlsx archive.");
    }

    if (lowerName.endsWith("vbaproject.bin") || lowerName.includes("macros/")) {
      throw new ImportValidationError(
        "Macro-enabled workbooks (.xlsm) are blocked for security."
      );
    }

    if (
      lowerName.includes("externallinks") ||
      lowerName.includes("embeddings/") ||
      lowerName.includes("activex/")
    ) {
      throw new ImportValidationError(
        "External links and embedded objects are not allowed inside .xlsx imports."
      );
    }

    if (uncompressedSize > MAX_SINGLE_UNCOMPRESSED_BYTES) {
      throw new ImportValidationError(
        "Workbook XML entry exceeds maximum safe size.",
        413
      );
    }
    cumulativeUncompressed += uncompressedSize;
    if (cumulativeUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new ImportValidationError(
        "Uncompressed .xlsx size exceeds maximum safe threshold.",
        413
      );
    }

    if (
      compressedSize > 0 &&
      uncompressedSize > 1024 * 1024 &&
      uncompressedSize / compressedSize > MAX_COMPRESSION_RATIO
    ) {
      throw new ImportValidationError(
        "Rejected suspicious .xlsx compression ratio.",
        413
      );
    }

    // Even if Central Directory uncompressedSize was forged, enforce hard output cap during raw inflate
    if (method === 8 && compressedSize > 0 && localHeaderOffset + 30 <= buffer.length) {
      const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > buffer.length) {
        throw new ImportValidationError("Truncated .xlsx ZIP entry.", 400);
      }
      try {
        const inflated = inflateRawSync(buffer.subarray(dataStart, dataEnd), {
          maxOutputLength: MAX_SINGLE_UNCOMPRESSED_BYTES,
        });
        if (compressedSize > 0 && inflated.length > 1024 * 1024 && inflated.length / compressedSize > MAX_COMPRESSION_RATIO) {
          throw new ImportValidationError("Rejected suspicious .xlsx compression ratio.", 413);
        }
      } catch (err: any) {
        if (err instanceof ImportValidationError) throw err;
        throw new ImportValidationError(
          "Uploaded .xlsx archive failed decompression safety limits.",
          413
        );
      }
    }

    cursor += 46 + nameLen + extraLen + commentLen;
  }
}

/**
 * Strict RFC4180 CSV parser honoring row caps and refusing null-byte binaries.
 */
export function parseCsvBuffer(buffer: Buffer): string[][] {
  if (!buffer || buffer.length === 0) {
    throw new ImportValidationError("Uploaded CSV file is empty.");
  }
  if (buffer.length > IMPORT_MAX_FILE_BYTES) {
    throw new ImportValidationError("File exceeds the 2 MB maximum upload limit.", 413);
  }
  if (buffer.includes(0)) {
    throw new ImportValidationError("Invalid CSV content (binary bytes detected).");
  }

  let text = buffer.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (field.length === 0) {
        inQuotes = true;
      } else {
        field += ch;
      }
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      // Header + max 5000 rows (+ trailing empty check tolerated later)
      if (rows.length > IMPORT_MAX_DATA_ROWS + 50) {
        throw new ImportValidationError(
          `CSV exceeds the maximum limit of ${IMPORT_MAX_DATA_ROWS.toLocaleString()} data rows.`
        );
      }
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new ImportValidationError("Malformed CSV: unclosed quote.");
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => String(cell || "").trim().length > 0));
}

function formatDateIsoUtc(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function normalizeCellValue(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return "";
  if (val instanceof Date) {
    return formatDateIsoUtc(val);
  }
  if (typeof val === "object") {
    if ("result" in val && val.result !== undefined && val.result !== null) {
      if (val.result instanceof Date) return formatDateIsoUtc(val.result);
      return String(val.result).trim();
    }
    if ("richText" in val && Array.isArray(val.richText)) {
      return val.richText.map((rt) => rt.text || "").join("").trim();
    }
    if ("text" in val && typeof val.text === "string") {
      return val.text.trim();
    }
    if ("hyperlink" in val && typeof val.text === "string") {
      return val.text.trim();
    }
    return "";
  }
  return String(val).trim();
}

export async function parseXlsxBuffer(buffer: Buffer): Promise<string[][]> {
  validateXlsxZipBuffer(buffer);

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as Parameters<ExcelJS.Xlsx["load"]>[0]);
  } catch {
    throw new ImportValidationError("Could not read .xlsx workbook. Ensure the file is valid.");
  }

  const worksheet = workbook.worksheets.find((ws) => ws && ws.rowCount > 0);
  if (!worksheet) {
    throw new ImportValidationError("The .xlsx workbook has no data sheet.");
  }

  if (worksheet.rowCount > IMPORT_MAX_DATA_ROWS + 20) {
    throw new ImportValidationError(
      `Workbook exceeds the maximum limit of ${IMPORT_MAX_DATA_ROWS.toLocaleString()} data rows.`
    );
  }

  const rows: string[][] = [];
  worksheet.eachRow({ includeEmpty: false }, (row) => {
    const arr: string[] = [];
    const maxCols = Math.min(12, row.cellCount || 12);
    for (let c = 1; c <= maxCols; c++) {
      arr.push(normalizeCellValue(row.getCell(c).value));
    }
    if (arr.some((v) => v.length > 0)) {
      rows.push(arr);
    }
  });

  return rows;
}

function getTodayIstIso(): string {
  const istNow = new Date(Date.now() + 19_800_000);
  return formatDateIsoUtc(istNow);
}

function parseConsentDate(raw: string): { ok: true; iso: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return { ok: false, error: "consent_date must use YYYY-MM-DD format." };
  }
  const d = new Date(`${trimmed}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== trimmed) {
    return { ok: false, error: "Invalid calendar date in consent_date." };
  }
  if (trimmed < "2015-01-01") {
    return { ok: false, error: "consent_date is unreasonably old." };
  }
  if (trimmed > getTodayIstIso()) {
    return { ok: false, error: "consent_date cannot be in the future." };
  }
  return { ok: true, iso: trimmed };
}

function parseConsentMethod(
  raw: string
): { ok: true; method: ImportConsentMethod } | { ok: false; error: string } {
  const norm = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

  if (norm === "pos_receipt" || norm === "receipt" || norm === "bill") {
    return {
      ok: false,
      error:
        "Billing receipts alone are not valid consent. Allowed methods: paper_form, website_form, verbal_in_store.",
    };
  }
  if ((IMPORT_CONSENT_METHODS as readonly string[]).includes(norm)) {
    return { ok: true, method: norm as ImportConsentMethod };
  }
  return {
    ok: false,
    error: `Invalid consent_method. Allowed: ${IMPORT_CONSENT_METHODS.join(", ")}.`,
  };
}

function encryptCommitToken(payload: CommitTokenPayload): string {
  const key = getPhoneEncryptionKey();
  const compressed = deflateSync(Buffer.from(JSON.stringify(payload), "utf8"));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${TOKEN_PREFIX}${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("base64url")}`;
}

export function decryptCommitToken(
  token: string,
  expectedHotelId: string,
  expectedUserId: string
): CommitTokenPayload {
  const trimmed = String(token || "").trim();
  if (!trimmed.startsWith(TOKEN_PREFIX)) {
    throw new ImportValidationError("Invalid import confirmation token.");
  }
  const rest = trimmed.slice(TOKEN_PREFIX.length);
  const parts = rest.split(":");
  if (parts.length !== 3) {
    throw new ImportValidationError("Malformed import confirmation token.");
  }

  let parsed: CommitTokenPayload;
  try {
    const key = getPhoneEncryptionKey();
    const iv = Buffer.from(parts[0], "hex");
    const tag = Buffer.from(parts[1], "hex");
    const data = Buffer.from(parts[2], "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const compressed = Buffer.concat([decipher.update(data), decipher.final()]);
    const json = inflateSync(compressed).toString("utf8");
    parsed = JSON.parse(json) as CommitTokenPayload;
  } catch {
    throw new ImportValidationError("Could not verify import confirmation token.");
  }

  if (
    parsed.v !== 1 ||
    parsed.hotelId !== expectedHotelId ||
    parsed.userId !== expectedUserId ||
    !Array.isArray(parsed.rows)
  ) {
    throw new ImportValidationError("Import token does not match this restaurant or session.", 403);
  }
  if (Date.now() > Number(parsed.exp || 0)) {
    throw new ImportValidationError(
      "Import preview expired after 30 minutes. Please re-upload your file."
    );
  }
  return parsed;
}

function normalizeHeaderName(raw: string): string {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

function findColumnIndices(headerRow: string[]) {
  const normalized = headerRow.map(normalizeHeaderName);
  const phoneIdx = normalized.findIndex((h) =>
    ["phone", "phone_number", "mobile", "whatsapp", "contact"].includes(h)
  );
  if (phoneIdx < 0) {
    throw new ImportValidationError(
      'Missing required "phone" column. Expected columns: name, phone, consent_date, consent_method.'
    );
  }
  const nameIdx = normalized.findIndex((h) =>
    ["name", "customer_name", "full_name"].includes(h)
  );
  const consentDateIdx = normalized.findIndex((h) =>
    ["consent_date", "opted_in_date", "opt_in_date"].includes(h)
  );
  const consentMethodIdx = normalized.findIndex((h) =>
    ["consent_method", "consent_source", "opt_in_method"].includes(h)
  );
  return { nameIdx, phoneIdx, consentDateIdx, consentMethodIdx };
}

async function fetchExistingStateForHashes(
  sb: any,
  hotelId: string,
  hashes: string[],
  phones: string[]
): Promise<{
  tombstoneHashes: Set<string>;
  existingByHash: Map<string, any>;
  existingByPhone: Map<string, any>;
}> {
  const tombstoneHashes = new Set<string>();
  const existingByHash = new Map<string, any>();
  const existingByPhone = new Map<string, any>();

  const CHUNK = 250;
  for (let i = 0; i < hashes.length; i += CHUNK) {
    const hashSlice = hashes.slice(i, i + CHUNK);
    const phoneSlice = phones.slice(i, i + CHUNK);

    const [tombRes, custHashRes, custPhoneRes] = await Promise.all([
      sb
        .from("customer_opt_out_tombstones")
        .select("phone_hash, scope, hotel_id")
        .in("phone_hash", hashSlice),
      sb
        .from("customers")
        .select(
          "id, phone, phone_hash, name, whatsapp_opt_in, whatsapp_opt_out, total_visits, total_spent"
        )
        .eq("hotel_id", hotelId)
        .is("deleted_at", null)
        .in("phone_hash", hashSlice),
      sb
        .from("customers")
        .select(
          "id, phone, phone_hash, name, whatsapp_opt_in, whatsapp_opt_out, total_visits, total_spent"
        )
        .eq("hotel_id", hotelId)
        .is("deleted_at", null)
        .in("phone", phoneSlice),
    ]);

    for (const t of tombRes?.data || []) {
      if (
        t.scope === "global_erasure" ||
        (t.scope === "hotel" && t.hotel_id === hotelId)
      ) {
        if (t.phone_hash) tombstoneHashes.add(String(t.phone_hash));
      }
    }
    for (const c of [...(custHashRes?.data || []), ...(custPhoneRes?.data || [])]) {
      if (c.phone_hash) existingByHash.set(String(c.phone_hash), c);
      if (c.phone) existingByPhone.set(String(c.phone), c);
    }
  }

  return { tombstoneHashes, existingByHash, existingByPhone };
}

export async function previewCustomerImport(input: {
  sb: any;
  hotelId: string;
  hotelName: string;
  userId: string;
  fileFormat: "csv" | "xlsx";
  buffer: Buffer;
  consumeRateLimitFn?: typeof consumeRateLimit;
}): Promise<ImportPreviewResult> {
  assertPhoneCryptoConfigured();

  const limiter = input.consumeRateLimitFn ?? consumeRateLimit;
  const limitRes = await limiter(
    `customers:import-preview:${input.hotelId}`,
    20,
    60 * 60 * 1000,
    input.sb
  );
  if (!limitRes.allowed) {
    throw new ImportValidationError(
      "Too many import preview requests. Please wait before trying again.",
      429
    );
  }

  const rawRows =
    input.fileFormat === "xlsx"
      ? await parseXlsxBuffer(input.buffer)
      : parseCsvBuffer(input.buffer);

  if (rawRows.length < 2) {
    throw new ImportValidationError("The uploaded file contains no customer rows.");
  }

  const dataRows = rawRows.slice(1);
  if (dataRows.length > IMPORT_MAX_DATA_ROWS) {
    throw new ImportValidationError(
      `Upload contains ${dataRows.length.toLocaleString()} rows, exceeding the ${IMPORT_MAX_DATA_ROWS.toLocaleString()} row limit.`
    );
  }

  const { nameIdx, phoneIdx, consentDateIdx, consentMethodIdx } = findColumnIndices(rawRows[0]);

  const seenHashes = new Set<string>();
  const issueRows: ImportIssueReportRow[] = [];
  const validCandidates: Array<{
    rowNumber: number;
    e164: string;
    phoneHash: string;
    name: string | null;
    consentDate: string | null;
    consentMethod: ImportConsentMethod | null;
  }> = [];

  for (let i = 0; i < dataRows.length; i++) {
    const rowNumber = i + 2; // 1-indexed spreadsheet line
    const row = dataRows[i];

    const rawName = nameIdx >= 0 ? String(row[nameIdx] || "").trim() : "";
    const safeDisplayName = rawName ? sanitizeSpreadsheetCell(rawName).slice(0, 100) : "";
    const rawPhone = String(row[phoneIdx] || "").trim();
    const rawDate = consentDateIdx >= 0 ? String(row[consentDateIdx] || "").trim() : "";
    const rawMethod = consentMethodIdx >= 0 ? String(row[consentMethodIdx] || "").trim() : "";

    const normalizedE164 = normalizePhoneE164(rawPhone);
    if (!normalizedE164) {
      issueRows.push({
        rowNumber,
        name: safeDisplayName,
        maskedPhone: rawPhone ? `******${rawPhone.replace(/\D/g, "").slice(-4) || "????"}` : "—",
        status: "invalid",
        reason: "Invalid or missing mobile number.",
      });
      continue;
    }

    const phoneHash = computePhoneHash(normalizedE164);
    const maskedPhone = maskPhoneLast4(normalizedE164);

    if (seenHashes.has(phoneHash)) {
      issueRows.push({
        rowNumber,
        name: safeDisplayName,
        maskedPhone,
        status: "duplicate_in_file",
        reason: "Duplicate mobile number within uploaded file.",
      });
      continue;
    }

    // Strict Requirement: consent counts ONLY when BOTH consent_date and consent_method are present
    let consentDate: string | null = null;
    let consentMethod: ImportConsentMethod | null = null;

    const hasDate = rawDate.length > 0;
    const hasMethod = rawMethod.length > 0;

    if (hasDate !== hasMethod) {
      issueRows.push({
        rowNumber,
        name: safeDisplayName,
        maskedPhone,
        status: "invalid",
        reason: "Both consent_date and consent_method are required together.",
      });
      continue;
    }

    if (hasDate && hasMethod) {
      const dateCheck = parseConsentDate(rawDate);
      if (!dateCheck.ok) {
        issueRows.push({
          rowNumber,
          name: safeDisplayName,
          maskedPhone,
          status: "invalid",
          reason: dateCheck.error,
        });
        continue;
      }
      const methodCheck = parseConsentMethod(rawMethod);
      if (!methodCheck.ok) {
        issueRows.push({
          rowNumber,
          name: safeDisplayName,
          maskedPhone,
          status: "invalid",
          reason: methodCheck.error,
        });
        continue;
      }
      consentDate = dateCheck.iso;
      consentMethod = methodCheck.method;
    }

    seenHashes.add(phoneHash);
    validCandidates.push({
      rowNumber,
      e164: normalizedE164,
      phoneHash,
      name: safeDisplayName || null,
      consentDate,
      consentMethod,
    });
  }

  // Query DB in chunks for opt-out tombstones and existing customer matches
  const candidateHashes = validCandidates.map((c) => c.phoneHash);
  const candidatePhones = validCandidates.map((c) => c.e164);
  const { tombstoneHashes, existingByHash, existingByPhone } =
    await fetchExistingStateForHashes(input.sb, input.hotelId, candidateHashes, candidatePhones);

  const commitRows: CompactCommitRow[] = [];
  const sampleRows: ImportPreviewSampleRow[] = [];

  let validContactOnly = 0;
  let validWithConsent = 0;
  let existingCustomer = 0;
  let skippedOptedOut = 0;
  let newConsentCount = 0;

  for (const cand of validCandidates) {
    const existing =
      existingByHash.get(cand.phoneHash) || existingByPhone.get(cand.e164) || null;
    const isOptedOut =
      tombstoneHashes.has(cand.phoneHash) || Boolean(existing?.whatsapp_opt_out);
    const maskedPhone = maskPhoneLast4(cand.e164);

    if (isOptedOut) {
      skippedOptedOut++;
      issueRows.push({
        rowNumber: cand.rowNumber,
        name: cand.name || "",
        maskedPhone,
        status: "skipped_opted_out",
        reason: "Customer previously opted out or requested global erasure. Opt-out wins.",
      });
      if (sampleRows.length < 50) {
        sampleRows.push({
          rowNumber: cand.rowNumber,
          name: cand.name || "Guest",
          maskedPhone,
          consentDate: cand.consentDate,
          consentMethod: cand.consentMethod,
          status: "skipped_opted_out",
          note: "Skipped (existing opt-out/erasure tombstone)",
        });
      }
      continue;
    }

    commitRows.push([cand.e164, cand.name, cand.consentDate, cand.consentMethod]);

    const hasConsent = Boolean(cand.consentDate && cand.consentMethod);
    if (existing) {
      existingCustomer++;
      if (hasConsent && !existing.whatsapp_opt_in) {
        newConsentCount++;
      }
    } else if (hasConsent) {
      validWithConsent++;
      newConsentCount++;
    } else {
      validContactOnly++;
    }

    if (sampleRows.length < 50) {
      sampleRows.push({
        rowNumber: cand.rowNumber,
        name: cand.name || existing?.name || "Guest",
        maskedPhone,
        consentDate: cand.consentDate,
        consentMethod: cand.consentMethod,
        status: existing
          ? "existing_customer"
          : hasConsent
            ? "valid_with_consent"
            : "valid_contact_only",
        note: existing
          ? existing.whatsapp_opt_in
            ? "Existing consented customer (preserved)"
            : hasConsent
              ? "Existing contact -> upgrades to consented after declaration"
              : "Existing contact (visits & spend preserved)"
          : hasConsent
            ? "New contact with consent (declaration required)"
            : "New contact only (no promo consent)",
      });
    }
  }

  for (const iss of issueRows) {
    if (sampleRows.length >= 50) break;
    if (iss.status !== "skipped_opted_out") {
      sampleRows.push({
        rowNumber: iss.rowNumber,
        name: iss.name || "—",
        maskedPhone: iss.maskedPhone,
        consentDate: null,
        consentMethod: null,
        status: iss.status,
        note: iss.reason,
      });
    }
  }

  sampleRows.sort((a, b) => a.rowNumber - b.rowNumber);

  const duplicateInFile = issueRows.filter((r) => r.status === "duplicate_in_file").length;
  const invalid = issueRows.filter((r) => r.status === "invalid").length;

  const requiresDeclaration = newConsentCount > 0;
  const declarationText = buildImportConsentDeclaration(input.hotelName);

  let commitToken: string | null = null;
  if (commitRows.length > 0) {
    commitToken = encryptCommitToken({
      v: 1,
      jobId: randomUUID(),
      hotelId: input.hotelId,
      userId: input.userId,
      fileFormat: input.fileFormat,
      totalRows: dataRows.length,
      skippedOptOutCount: skippedOptedOut,
      duplicateCount: duplicateInFile,
      errorCount: invalid,
      exp: Date.now() + 30 * 60 * 1000,
      rows: commitRows,
    });
  }

  const issuesCsv =
    issueRows.length > 0
      ? buildSafeCsv(
          ["Row Number", "Name", "Phone (Masked)", "Issue Type", "Reason"],
          issueRows.map((r) => [r.rowNumber, r.name, r.maskedPhone, r.status, r.reason])
        )
      : null;

  return {
    fileFormat: input.fileFormat,
    totalRows: dataRows.length,
    summary: {
      validContactOnly,
      validWithConsent,
      existingCustomer,
      duplicateInFile,
      skippedOptedOut,
      invalid,
      readyToImportCount: commitRows.length,
      newConsentCount,
    },
    requiresDeclaration,
    declarationVersion: IMPORT_CONSENT_DECLARATION_VERSION,
    declarationText,
    previewRows: sampleRows,
    issuesCsv,
    commitToken,
    commitTokenBytes: commitToken ? Buffer.byteLength(commitToken, "utf8") : 0,
  };
}

export async function commitCustomerImport(input: {
  sb: any;
  hotelId: string;
  hotelName: string;
  userId: string;
  commitToken: string;
  declarationAccepted: boolean;
  consumeRateLimitFn?: typeof consumeRateLimit;
}): Promise<{
  ok: true;
  alreadyCommitted?: boolean;
  jobId: string;
  insertedCount: number;
  updatedCount: number;
  consentedCount: number;
  skippedOptOutCount: number;
  duplicateCount: number;
  errorCount: number;
}> {
  assertPhoneCryptoConfigured();

  const payload = decryptCommitToken(input.commitToken, input.hotelId, input.userId);
  if (payload.rows.length === 0) {
    throw new ImportValidationError("There are no valid rows to import.");
  }

  // Idempotent safe retry check BEFORE rate limit or duplicate processing
  const { data: existingJob } = await input.sb
    .from("customer_import_jobs")
    .select(
      "id, status, inserted_count, updated_count, consented_count, skipped_opt_out_count, duplicate_count, error_count"
    )
    .eq("hotel_id", input.hotelId)
    .eq("idempotency_key", payload.jobId)
    .maybeSingle();

  if (existingJob?.status === "completed") {
    return {
      ok: true,
      alreadyCommitted: true,
      jobId: existingJob.id,
      insertedCount: Number(existingJob.inserted_count || 0),
      updatedCount: Number(existingJob.updated_count || 0),
      consentedCount: Number(existingJob.consented_count || 0),
      skippedOptOutCount: Number(existingJob.skipped_opt_out_count || 0),
      duplicateCount: Number(existingJob.duplicate_count || 0),
      errorCount: Number(existingJob.error_count || 0),
    };
  }

  const limiter = input.consumeRateLimitFn ?? consumeRateLimit;
  const limitRes = await limiter(
    `customers:import-commit:${input.hotelId}`,
    10,
    60 * 60 * 1000,
    input.sb
  );
  if (!limitRes.allowed) {
    throw new ImportValidationError(
      "Import limit reached (10 per hour). Please wait before committing another import.",
      429
    );
  }

  const hasAnyConsentedRow = payload.rows.some((r) => Boolean(r[2] && r[3]));
  if (hasAnyConsentedRow && input.declarationAccepted !== true) {
    throw new ImportValidationError(
      "You must accept the customer consent declaration naming this restaurant before importing opted-in contacts."
    );
  }

  const declarationText = buildImportConsentDeclaration(input.hotelName);
  const nowIso = new Date().toISOString();
  const currentMonthStr = nowIso.slice(0, 7);

  if (!existingJob) {
    await input.sb
      .from("customer_import_jobs")
      .insert({
        id: payload.jobId,
        hotel_id: input.hotelId,
        uploaded_by: input.userId,
        idempotency_key: payload.jobId,
        file_format: payload.fileFormat,
        status: "processing",
        total_rows: payload.totalRows,
        duplicate_count: payload.duplicateCount,
        error_count: payload.errorCount,
        declaration_accepted: Boolean(input.declarationAccepted),
        declaration_version: IMPORT_CONSENT_DECLARATION_VERSION,
        declaration_text: hasAnyConsentedRow ? declarationText : null,
      });
  }

  let insertedCount = 0;
  let updatedCount = 0;
  let consentedCount = 0;
  let skippedOptOutCount = Number(payload.skippedOptOutCount || 0);

  const CHUNK_SIZE = 500;
  for (let i = 0; i < payload.rows.length; i += CHUNK_SIZE) {
    const chunk = payload.rows.slice(i, i + CHUNK_SIZE);
    const protectedList = chunk.map((tuple) => {
      const p = protectPhone(tuple[0]);
      if (!p) throw new ImportValidationError("Invalid encrypted row in import token.");
      return {
        ...p,
        name: tuple[1],
        consentDate: tuple[2],
        consentMethod: tuple[3],
      };
    });

    const hashes = protectedList.map((r) => r.phoneHash);
    const phones = protectedList.map((r) => r.normalizedE164);

    // Re-check tombstones & existing DB state at commit time so opt-outs always win
    const { tombstoneHashes, existingByHash, existingByPhone } =
      await fetchExistingStateForHashes(input.sb, input.hotelId, hashes, phones);

    const toInsert: any[] = [];
    const toUpdate: Array<{ id: string; patch: Record<string, any> }> = [];

    for (const item of protectedList) {
      const existing =
        existingByHash.get(item.phoneHash) || existingByPhone.get(item.normalizedE164) || null;
      const isOptedOut =
        tombstoneHashes.has(item.phoneHash) || Boolean(existing?.whatsapp_opt_out);

      if (isOptedOut) {
        skippedOptOutCount++;
        continue;
      }

      const rowConsented =
        Boolean(item.consentDate && item.consentMethod) && input.declarationAccepted === true;

      if (!existing) {
        if (rowConsented) consentedCount++;
        toInsert.push({
          hotel_id: input.hotelId,
          phone: item.normalizedE164,
          phone_enc: item.phoneEnc,
          phone_hash: item.phoneHash,
          phone_last4: item.phoneLast4,
          name: item.name,
          source: "import",
          cycle_visits: 0,
          monthly_visits: 0,
          current_month: currentMonthStr,
          total_visits: 0,
          total_spent: 0,
          whatsapp_opt_in: rowConsented,
          whatsapp_opt_in_at: rowConsented ? `${item.consentDate}T00:00:00+05:30` : null,
          whatsapp_opt_in_source: rowConsented ? `import:${item.consentMethod}` : null,
          whatsapp_opt_out: false,
          import_consent_date: rowConsented ? item.consentDate : null,
          import_consent_method: rowConsented ? item.consentMethod : null,
          import_declaration_accepted_at: rowConsented ? nowIso : null,
          import_declaration_by: rowConsented ? input.userId : null,
          import_job_id: payload.jobId,
        });
        continue;
      }

      // Skip rows already committed under THIS exact import job on retry
      const patch: Record<string, any> = {
        phone: item.normalizedE164,
        phone_enc: item.phoneEnc,
        phone_hash: item.phoneHash,
        phone_last4: item.phoneLast4,
      };
      let changed = !existing.phone_hash;

      if (item.name && (!existing.name || String(existing.name).trim() === "")) {
        patch.name = item.name;
        changed = true;
      }

      if (rowConsented && !existing.whatsapp_opt_in) {
        patch.whatsapp_opt_in = true;
        patch.whatsapp_opt_in_at = `${item.consentDate}T00:00:00+05:30`;
        patch.whatsapp_opt_in_source = `import:${item.consentMethod}`;
        patch.import_consent_date = item.consentDate;
        patch.import_consent_method = item.consentMethod;
        patch.import_declaration_accepted_at = nowIso;
        patch.import_declaration_by = input.userId;
        patch.import_job_id = payload.jobId;
        consentedCount++;
        changed = true;
      }

      if (changed) {
        toUpdate.push({ id: existing.id, patch });
      }
    }

    if (toInsert.length > 0) {
      const { error: insertErr } = await input.sb.from("customers").insert(toInsert);
      if (insertErr) {
        throw new Error(insertErr.message || "Failed inserting imported customer batch.");
      }
      insertedCount += toInsert.length;
    }

    if (toUpdate.length > 0) {
      const UPDATE_CONCURRENCY = 25;
      for (let u = 0; u < toUpdate.length; u += UPDATE_CONCURRENCY) {
        const sub = toUpdate.slice(u, u + UPDATE_CONCURRENCY);
        await Promise.all(
          sub.map(({ id, patch }) =>
            input.sb
              .from("customers")
              .update(patch)
              .eq("id", id)
              .eq("hotel_id", input.hotelId)
          )
        );
      }
      updatedCount += toUpdate.length;
    }
  }

  await input.sb
    .from("customer_import_jobs")
    .update({
      status: "completed",
      inserted_count: insertedCount,
      updated_count: updatedCount,
      consented_count: consentedCount,
      skipped_opt_out_count: skippedOptOutCount,
      completed_at: new Date().toISOString(),
    })
    .eq("id", payload.jobId)
    .eq("hotel_id", input.hotelId);

  // Audit summary counts only — NEVER log file names, raw files, or customer phone numbers
  await input.sb.from("platform_audit_logs").insert([
    {
      hotel_id: input.hotelId,
      user_id: input.userId,
      action: "customers.imported",
      entity_type: "customer_import_jobs",
      entity_id: payload.jobId,
      details: {
        fileFormat: payload.fileFormat,
        totalRows: payload.totalRows,
        insertedCount,
        updatedCount,
        consentedCount,
        skippedOptOutCount,
        duplicateCount: payload.duplicateCount,
        errorCount: payload.errorCount,
        declarationAccepted: Boolean(input.declarationAccepted),
        declarationVersion: IMPORT_CONSENT_DECLARATION_VERSION,
      },
    },
  ]);

  return {
    ok: true,
    jobId: payload.jobId,
    insertedCount,
    updatedCount,
    consentedCount,
    skippedOptOutCount,
    duplicateCount: payload.duplicateCount,
    errorCount: payload.errorCount,
  };
}

export function generateImportTemplateCsv(): string {
  return buildSafeCsv(
    ["name", "phone", "consent_date", "consent_method"],
    [
      ["Asha Sharma", "+919876543210", "2026-12-15", "paper_form"],
      ["Rahul Verma", "9811122233", "2026-12-20", "website_form"],
      ["Contact Only Guest", "9123456789", "", ""],
    ]
  );
}

export async function generateImportTemplateXlsx(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet("Customers");
  sheet.columns = [
    { header: "name", key: "name", width: 24 },
    { header: "phone", key: "phone", width: 20 },
    { header: "consent_date", key: "consent_date", width: 16 },
    { header: "consent_method", key: "consent_method", width: 20 },
  ];
  sheet.addRow(["Asha Sharma", "+919876543210", "2026-12-15", "paper_form"]);
  sheet.addRow(["Rahul Verma", "9811122233", "2026-12-20", "website_form"]);
  sheet.addRow(["Contact Only Guest", "9123456789", "", ""]);

  const notes = wb.addWorksheet("Instructions");
  notes.columns = [{ header: "Customer Import Rules", key: "rule", width: 85 }];
  notes.addRow(["1. Maximum 2 MB file size and 5,000 rows per upload (.xlsx or .csv)."]);
  notes.addRow(["2. Phone column is required (10-digit Indian number or +country code)."]);
  notes.addRow(["3. Leave consent_date and consent_method BLANK to import as Contact Only (no marketing consent)."]);
  notes.addRow(["4. Marketing consent counts ONLY when BOTH consent_date (YYYY-MM-DD) and consent_method are provided."]);
  notes.addRow(["5. Allowed consent_method values: paper_form, website_form, verbal_in_store. Billing receipts alone are not consent."]);

  const arrayBuffer = await wb.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

/**
 * Re-export tombstone check helper so callers can inspect opt-out gating cleanly.
 */
export { hasHotelOptOutOrErasureTombstone };
