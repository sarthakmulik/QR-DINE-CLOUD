import { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from "crypto";
import { consumeRateLimit } from "./rate-limit";
import {
  assertPhoneCryptoConfigured,
  getPhoneHashKey,
  protectPhone,
} from "./phone-crypto";
import { normalizePhoneE164 } from "./phone";
import { decodeMetaWhatsappConfig } from "./whatsapp-crypto";
import { getMetaGraphApiVersion, sanitizeWhatsappError } from "./whatsapp-service";

export const CUSTOMER_PRIVACY_RETENTION = {
  UNCONSENTED_CONTACT_MONTHS: 12,
  CONSENTED_INACTIVITY_MONTHS: 36,
  TOMBSTONE_POLICY: "permanent" as const,
  SESSION_PHONE_AUTO_PURGE_ENABLED: false,
} as const;

export const PRIVACY_UNIFORM_OTP_MESSAGE =
  "If this WhatsApp number is eligible to receive verification messages from QR Dine, a 6-digit verification code has been sent.";

export const PRIVACY_UNIFORM_OTP_ERROR =
  "Invalid or expired verification code.";

export const PRIVACY_UNIFORM_ERASED_MESSAGE =
  "Your deletion request has been processed across QR Dine. Statutory GST and accounting records remain intact without personal contact details.";

export const PRIVACY_UNIFORM_TICKET_MESSAGE =
  "Your deletion request has been logged. Our privacy team will verify ownership of this number and complete the erasure.";

const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;
const LEADING_CONTROL_OR_SPACE_RE = /^[\s\u0000-\u001F]+/;

/**
 * Neutralizes CSV / Excel formula injection (DDE / CWE-1236).
 * Prefixes values whose trimmed or raw start triggers Excel/Sheets formula execution.
 */
export function sanitizeSpreadsheetCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (!str) return "";
  const stripped = str.replace(LEADING_CONTROL_OR_SPACE_RE, "");
  if (FORMULA_TRIGGER_RE.test(str) || (stripped.length > 0 && FORMULA_TRIGGER_RE.test(stripped))) {
    return `'${str}`;
  }
  return str;
}

export function escapeCsvCell(value: unknown): string {
  const safe = sanitizeSpreadsheetCell(value);
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildSafeCsv(headers: string[], rows: Array<Array<unknown>>): string {
  const lines: string[] = [];
  lines.push(headers.map(escapeCsvCell).join(","));
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(","));
  }
  // UTF-8 BOM improves Excel opening for INR & Unicode restaurant/customer names
  return `\uFEFF${lines.join("\r\n")}`;
}

export function isRetentionCleanupEnabled(): boolean {
  return process.env.RETENTION_CLEANUP_ENABLED === "true";
}

export function extractRequestIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) {
    const first = fwd.split(",")[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 64);
  return "unknown";
}

export async function recordHotelOptOutTombstone(
  sb: any,
  hotelId: string,
  phoneHash: string
): Promise<void> {
  if (!hotelId || !phoneHash) return;
  const { error } = await sb.from("customer_opt_out_tombstones").insert({
    scope: "hotel",
    hotel_id: hotelId,
    phone_hash: phoneHash,
    opted_out_at: new Date().toISOString(),
  });
  // Unique constraint duplicate (23505) is expected when re-recording an opt-out
  if (error && error.code !== "23505" && !String(error.message || "").includes("duplicate")) {
    throw error;
  }
}

export async function hasHotelOptOutOrErasureTombstone(
  sb: any,
  hotelId: string,
  phoneHash: string
): Promise<boolean> {
  if (!phoneHash) return false;
  const { data } = await sb
    .from("customer_opt_out_tombstones")
    .select("id, scope, hotel_id")
    .eq("phone_hash", phoneHash)
    .limit(20);

  if (!Array.isArray(data) || data.length === 0) return false;
  return data.some(
    (row: any) =>
      row.scope === "global_erasure" ||
      (row.scope === "hotel" && row.hotel_id === hotelId)
  );
}

export async function isPlatformWhatsappReadyForOtp(sb: any): Promise<boolean> {
  try {
    const { data } = await sb
      .from("platform_settings")
      .select("whatsapp_connected, whatsapp_api_key")
      .eq("id", "00000000-0000-0000-0000-000000000001")
      .maybeSingle();

    if (!data?.whatsapp_connected) return false;

    const envToken = (process.env.META_WHATSAPP_ACCESS_TOKEN || "").trim();
    const envPhoneId = (process.env.META_WHATSAPP_PHONE_NUMBER_ID || "").trim();
    if (envToken && envPhoneId) return true;

    const decoded = decodeMetaWhatsappConfig(data.whatsapp_api_key);
    return Boolean(decoded?.accessToken && decoded?.phoneNumberId);
  } catch {
    return false;
  }
}

function hashOtpCode(challengeId: string, otpCode: string): string {
  const key = getPhoneHashKey();
  return createHmac("sha256", key)
    .update(`privacy-otp:v1:${challengeId}:${otpCode}`, "utf8")
    .digest("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

async function defaultSendOtpWhatsapp(
  sb: any,
  toE164: string,
  otpCode: string
): Promise<{ sent: boolean; error?: string }> {
  const envToken = (process.env.META_WHATSAPP_ACCESS_TOKEN || "").trim();
  const envPhoneId = (process.env.META_WHATSAPP_PHONE_NUMBER_ID || "").trim();

  let accessToken = envToken;
  let phoneNumberId = envPhoneId;
  if (!accessToken || !phoneNumberId) {
    const { data } = await sb
      .from("platform_settings")
      .select("whatsapp_api_key")
      .eq("id", "00000000-0000-0000-0000-000000000001")
      .maybeSingle();
    const decoded = decodeMetaWhatsappConfig(data?.whatsapp_api_key);
    accessToken = accessToken || decoded?.accessToken || "";
    phoneNumberId = phoneNumberId || decoded?.phoneNumberId || "";
  }

  if (!accessToken || !phoneNumberId) {
    return { sent: false, error: "Platform WhatsApp credentials unavailable" };
  }

  const templateName = (process.env.WHATSAPP_PRIVACY_OTP_TEMPLATE_NAME || "privacy_otp").trim();
  const languageCode = (process.env.WHATSAPP_TEMPLATE_LANGUAGE || "en").trim();
  const version = getMetaGraphApiVersion();
  const url = `https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: toE164.replace(/^\+/, ""),
        type: "template",
        template: {
          name: templateName,
          language: { code: languageCode },
          components: [
            {
              type: "body",
              parameters: [{ type: "text", text: otpCode }],
            },
            {
              type: "button",
              sub_type: "url",
              index: "0",
              parameters: [{ type: "text", text: otpCode }],
            },
          ],
        },
      }),
    });
    if (!res.ok) {
      return { sent: false, error: `Meta HTTP ${res.status}` };
    }
    return { sent: true };
  } catch (err) {
    return { sent: false, error: sanitizeWhatsappError(err) };
  }
}

export interface PrivacyOtpDeps {
  sendOtpFn?: (sb: any, toE164: string, otpCode: string) => Promise<{ sent: boolean; error?: string }>;
  consumeRateLimitFn?: typeof consumeRateLimit;
}

/**
 * Generates a 6-digit single-use erasure OTP when platform WhatsApp is connected.
 * Always rate-limited per IP and per phoneHash, and NEVER reveals whether a phone exists.
 */
export async function requestPrivacyErasureOtp(
  input: { sb: any; ip: string; rawPhone: string },
  deps?: PrivacyOtpDeps
): Promise<{
  status: number;
  body: { ok: boolean; message?: string; error?: string; retryAfterSeconds?: number };
}> {
  assertPhoneCryptoConfigured();

  const rateLimiter = deps?.consumeRateLimitFn ?? consumeRateLimit;
  const ipLimit = await rateLimiter(`privacy:otp:ip:${input.ip}`, 10, 15 * 60 * 1000, input.sb);
  if (!ipLimit.allowed) {
    return {
      status: 429,
      body: {
        ok: false,
        error: "Too many privacy requests from this network. Please wait before trying again.",
        retryAfterSeconds: ipLimit.lockTimeLeft,
      },
    };
  }

  const protectedPhone = protectPhone(input.rawPhone);
  if (!protectedPhone) {
    return {
      status: 400,
      body: {
        ok: false,
        error: "Enter a valid 10-digit Indian mobile number or international number with country code.",
      },
    };
  }

  const phoneLimit = await rateLimiter(
    `privacy:otp:phone:${protectedPhone.phoneHash}`,
    3,
    60 * 60 * 1000,
    input.sb
  );
  if (!phoneLimit.allowed) {
    return {
      status: 429,
      body: {
        ok: false,
        error: "Too many verification attempts for this number. Please try again later.",
        retryAfterSeconds: phoneLimit.lockTimeLeft,
      },
    };
  }

  const connected = await isPlatformWhatsappReadyForOtp(input.sb);
  if (!connected && !deps?.sendOtpFn) {
    return {
      status: 409,
      body: {
        ok: false,
        error: "WhatsApp verification is not enabled yet. Please submit a privacy erasure request ticket below.",
      },
    };
  }

  const challengeId = randomUUID();
  const otpCode = String(randomInt(100000, 1000000));
  const codeHash = hashOtpCode(challengeId, otpCode);
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

  const { error: insertErr } = await input.sb.from("customer_erasure_challenges").insert({
    id: challengeId,
    phone_hash: protectedPhone.phoneHash,
    code_hash: codeHash,
    attempts: 0,
    expires_at: expiresAt,
  });

  if (insertErr) {
    throw insertErr;
  }

  const sender = deps?.sendOtpFn ?? defaultSendOtpWhatsapp;
  const sendRes = await sender(input.sb, protectedPhone.normalizedE164, otpCode);
  if (!sendRes.sent) {
    console.error("[privacy-otp] Failed to dispatch OTP:", sanitizeWhatsappError(sendRes.error));
  }

  // Uniform response regardless of whether any customer rows exist or Meta accepted
  return {
    status: 200,
    body: {
      ok: true,
      message: PRIVACY_UNIFORM_OTP_MESSAGE,
    },
  };
}

/**
 * Verifies 6-digit OTP (max 5 failures locks challenge) and runs atomic global erasure.
 * Public response NEVER returns row counts or whether the number previously existed.
 */
export async function verifyPrivacyErasureOtp(
  input: { sb: any; ip: string; rawPhone: string; otpCode: string },
  deps?: PrivacyOtpDeps
): Promise<{
  status: number;
  body: { ok: boolean; erasureRef?: string; message?: string; error?: string; retryAfterSeconds?: number };
}> {
  assertPhoneCryptoConfigured();

  const rateLimiter = deps?.consumeRateLimitFn ?? consumeRateLimit;
  const ipLimit = await rateLimiter(`privacy:verify:ip:${input.ip}`, 15, 15 * 60 * 1000, input.sb);
  if (!ipLimit.allowed) {
    return {
      status: 429,
      body: {
        ok: false,
        error: "Too many verification attempts. Please wait before trying again.",
        retryAfterSeconds: ipLimit.lockTimeLeft,
      },
    };
  }

  const protectedPhone = protectPhone(input.rawPhone);
  const cleanCode = String(input.otpCode || "").replace(/\D/g, "");
  if (!protectedPhone || cleanCode.length !== 6) {
    return {
      status: 400,
      body: { ok: false, error: PRIVACY_UNIFORM_OTP_ERROR },
    };
  }

  const phoneLimit = await rateLimiter(
    `privacy:verify:phone:${protectedPhone.phoneHash}`,
    10,
    15 * 60 * 1000,
    input.sb
  );
  if (!phoneLimit.allowed) {
    return {
      status: 429,
      body: {
        ok: false,
        error: "Too many verification attempts. Please wait before trying again.",
        retryAfterSeconds: phoneLimit.lockTimeLeft,
      },
    };
  }

  const { data: challenge } = await input.sb
    .from("customer_erasure_challenges")
    .select("id, phone_hash, code_hash, attempts, expires_at, verified_at")
    .eq("phone_hash", protectedPhone.phoneHash)
    .is("verified_at", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (
    !challenge ||
    Number(challenge.attempts || 0) >= 5 ||
    new Date(challenge.expires_at).getTime() <= Date.now()
  ) {
    return {
      status: 400,
      body: { ok: false, error: PRIVACY_UNIFORM_OTP_ERROR },
    };
  }

  const candidateHash = hashOtpCode(challenge.id, cleanCode);
  const matches = constantTimeHexEqual(candidateHash, String(challenge.code_hash || ""));

  if (!matches) {
    await input.sb
      .from("customer_erasure_challenges")
      .update({ attempts: Number(challenge.attempts || 0) + 1 })
      .eq("id", challenge.id)
      .is("verified_at", null);

    return {
      status: 400,
      body: { ok: false, error: PRIVACY_UNIFORM_OTP_ERROR },
    };
  }

  const nowIso = new Date().toISOString();
  const { data: claimed } = await input.sb
    .from("customer_erasure_challenges")
    .update({ verified_at: nowIso })
    .eq("id", challenge.id)
    .is("verified_at", null)
    .lt("attempts", 5)
    .select("id")
    .maybeSingle();

  if (!claimed) {
    return {
      status: 400,
      body: { ok: false, error: PRIVACY_UNIFORM_OTP_ERROR },
    };
  }

  const erasureRef = buildNonPiiErasureRef(protectedPhone.phoneHash);
  const { error: eraseErr } = await input.sb.rpc("erase_customer_everywhere", {
    p_phone_hash: protectedPhone.phoneHash,
    p_normalized_phone: protectedPhone.normalizedE164,
    p_erasure_ref: erasureRef,
    p_channel: "whatsapp_otp",
    p_reason: "Self-service verified WhatsApp OTP erasure",
    p_requested_by: null,
  });

  if (eraseErr) {
    throw eraseErr;
  }

  // Strictly omit all row counts from public API response
  return {
    status: 200,
    body: {
      ok: true,
      erasureRef,
      message: PRIVACY_UNIFORM_ERASED_MESSAGE,
    },
  };
}

/**
 * Fallback support erasure ticket when platform WhatsApp is not connected yet.
 * Rate-limited and NEVER reveals whether the phone exists in QR Dine.
 */
export async function submitPrivacyErasureTicket(
  input: { sb: any; ip: string; rawPhone: string; note?: string | null },
  deps?: PrivacyOtpDeps
): Promise<{
  status: number;
  body: { ok: boolean; ticketRef?: string; message?: string; error?: string; retryAfterSeconds?: number };
}> {
  assertPhoneCryptoConfigured();

  const rateLimiter = deps?.consumeRateLimitFn ?? consumeRateLimit;
  const ipLimit = await rateLimiter(`privacy:ticket:ip:${input.ip}`, 10, 15 * 60 * 1000, input.sb);
  if (!ipLimit.allowed) {
    return {
      status: 429,
      body: {
        ok: false,
        error: "Too many privacy requests from this network. Please wait before trying again.",
        retryAfterSeconds: ipLimit.lockTimeLeft,
      },
    };
  }

  const protectedPhone = protectPhone(input.rawPhone);
  if (!protectedPhone) {
    return {
      status: 400,
      body: {
        ok: false,
        error: "Enter a valid 10-digit Indian mobile number or international number with country code.",
      },
    };
  }

  const phoneLimit = await rateLimiter(
    `privacy:ticket:phone:${protectedPhone.phoneHash}`,
    3,
    60 * 60 * 1000,
    input.sb
  );
  if (!phoneLimit.allowed) {
    return {
      status: 429,
      body: {
        ok: false,
        error: "A deletion request was recently submitted for this number. Please try again later.",
        retryAfterSeconds: phoneLimit.lockTimeLeft,
      },
    };
  }

  const ticketRef = `REQ-${createHash("sha256")
    .update(`${protectedPhone.phoneHash}:${Date.now()}:${randomUUID()}`)
    .digest("hex")
    .slice(0, 10)
    .toUpperCase()}`;

  const cleanNote = String(input.note || "").trim().slice(0, 300) || null;
  const { error } = await input.sb.from("customer_erasure_requests").insert({
    ticket_ref: ticketRef,
    phone_hash: protectedPhone.phoneHash,
    phone_enc: protectedPhone.phoneEnc,
    phone_last4: protectedPhone.phoneLast4,
    requester_note: cleanNote,
    status: "open",
  });

  if (error) {
    throw error;
  }

  // Strictly omit existence status or counts from public response
  return {
    status: 200,
    body: {
      ok: true,
      ticketRef,
      message: PRIVACY_UNIFORM_TICKET_MESSAGE,
    },
  };
}

export function buildNonPiiErasureRef(phoneHash: string): string {
  return `ER-${createHash("sha256")
    .update(`ref:${phoneHash}:${Date.now()}:${randomUUID()}`)
    .digest("hex")
    .slice(0, 12)
    .toUpperCase()}`;
}

export interface RetentionDryRunReport {
  cleanupEnabled: boolean;
  sessionPhoneAutoPurgeEnabled: boolean;
  unconsentedExpiredCount: number;
  consentedInactiveExpiredCount: number;
  permanentTombstoneCount: number;
  cutoffUnconsentedIso: string;
  cutoffConsentedIso: string;
}

/**
 * Read-only retention inspection. Never mutates rows; table_sessions.customer_phone purge remains OFF.
 */
export async function getRetentionDryRunReport(sb: any): Promise<RetentionDryRunReport> {
  const now = new Date();
  const unconsentedCutoff = new Date(now);
  unconsentedCutoff.setMonth(
    unconsentedCutoff.getMonth() - CUSTOMER_PRIVACY_RETENTION.UNCONSENTED_CONTACT_MONTHS
  );
  const consentedCutoff = new Date(now);
  consentedCutoff.setMonth(
    consentedCutoff.getMonth() - CUSTOMER_PRIVACY_RETENTION.CONSENTED_INACTIVITY_MONTHS
  );

  const cutoffUnconsentedIso = unconsentedCutoff.toISOString();
  const cutoffConsentedIso = consentedCutoff.toISOString();

  const [unconsentedRes, consentedRes, tombstoneRes] = await Promise.all([
    sb
      .from("customers")
      .select("id", { count: "exact", head: true })
      .is("deleted_at", null)
      .eq("whatsapp_opt_in", false)
      .eq("whatsapp_opt_out", false)
      .lt("last_visit_date", cutoffUnconsentedIso),
    sb
      .from("customers")
      .select("id", { count: "exact", head: true })
      .is("deleted_at", null)
      .eq("whatsapp_opt_in", true)
      .lt("last_visit_date", cutoffConsentedIso),
    sb.from("customer_opt_out_tombstones").select("id", { count: "exact", head: true }),
  ]);

  return {
    cleanupEnabled: isRetentionCleanupEnabled(),
    sessionPhoneAutoPurgeEnabled: CUSTOMER_PRIVACY_RETENTION.SESSION_PHONE_AUTO_PURGE_ENABLED,
    unconsentedExpiredCount: Number(unconsentedRes?.count || 0),
    consentedInactiveExpiredCount: Number(consentedRes?.count || 0),
    permanentTombstoneCount: Number(tombstoneRes?.count || 0),
    cutoffUnconsentedIso,
    cutoffConsentedIso,
  };
}

export function normalizeE164OrThrow(raw: string): string {
  const n = normalizePhoneE164(raw);
  if (!n) throw new Error("Invalid phone number");
  return n;
}
