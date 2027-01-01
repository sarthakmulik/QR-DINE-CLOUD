import { randomUUID } from "crypto";
import type { Hotel } from "./types";
import { getAppUrl } from "./utils";
import { decryptWhatsappSecret } from "./whatsapp-crypto";
import { WhatsappConnectError } from "./whatsapp-connect";
import { getMetaGraphApiVersion, sanitizeWhatsappError } from "./whatsapp-service";
import { isPlanFeatureEnabled, requirePlanFeature } from "./plan-enforcement";

export const CUSTOM_OFFER_MONTHLY_SUBMISSION_LIMIT = 10;
export const CUSTOM_OFFER_FOOTER_TEXT = "Tap below to opt out of WhatsApp offers";
export const CUSTOM_OFFER_UNSUBSCRIBE_LABEL = "Unsubscribe";

export type CustomOfferMetaStatus =
  | "DRAFT"
  | "PENDING"
  | "APPROVED"
  | "REJECTED"
  | "PAUSED"
  | "DISABLED"
  | "ERROR";

export interface CustomOfferTemplateRow {
  id: string;
  hotel_id: string;
  created_by: string;
  title: string;
  message_text: string;
  discount_text: string;
  coupon_code: string | null;
  valid_until: string;
  compiled_body: string;
  meta_waba_id: string;
  meta_template_name: string;
  meta_template_id: string | null;
  meta_category: string;
  meta_language: string;
  meta_status: CustomOfferMetaStatus;
  meta_rejection_reason: string | null;
  submitted_at: string | null;
  status_checked_at: string | null;
  approved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CustomOfferValidationResult {
  title: string;
  messageText: string;
  discountText: string;
  couponCode: string | null;
  validUntil: string;
  compiledBody: string;
  footerText: string;
  unsubscribeUrlTemplate: string;
  unsubscribeExampleUrl: string;
  bodyExampleValues: string[];
}

export interface CustomOfferDeps {
  fetchImpl?: typeof fetch;
  appUrl?: string;
  nowDate?: () => Date;
  requestTimeoutMs?: number;
}

/**
 * Current YYYY-MM-DD in Asia/Kolkata (UTC+05:30).
 */
export function getTodayIstDateIso(now: Date = new Date()): string {
  const ist = new Date(now.getTime() + 19_800_000);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, "0");
  const d = String(ist.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function getUtcIsoForDateInIst(dateInput: Date): string {
  return getTodayIstDateIso(dateInput);
}

/**
 * Start of current calendar month in Asia/Kolkata converted to UTC ISO timestamp.
 */
export function getIstMonthStartUtcIso(now: Date = new Date()): string {
  const ist = new Date(now.getTime() + 19_800_000);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth();
  const startUtcMs = Date.UTC(year, month, 1, 0, 0, 0, 0) - 19_800_000;
  return new Date(startUtcMs).toISOString();
}

function isValidIsoDate(val: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const d = new Date(`${val}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === val;
}

function formatExpiryForMetaBody(isoDate: string): string {
  if (!isValidIsoDate(isoDate)) return isoDate;
  const d = new Date(`${isoDate}T00:00:00+05:30`);
  return d.toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function resolvePublicHttpsAppUrl(overrideUrl?: string): string {
  const raw = (
    overrideUrl ||
    process.env.META_TEMPLATE_APP_URL ||
    process.env.APP_URL ||
    getAppUrl() ||
    ""
  )
    .trim()
    .replace(/\/+$/, "");

  if (!raw || !raw.startsWith("https://") || /localhost|127\.0\.0\.1/i.test(raw)) {
    throw new WhatsappConnectError(
      "A public HTTPS APP_URL (e.g. https://qr-dine-cloud.vercel.app) is required before submitting button templates to Meta.",
      400
    );
  }
  return raw;
}

/**
 * Validates custom offer wording against Meta's 2026/2027 WhatsApp Business Management API
 * MARKETING template rules BEFORE making any Graph API call.
 */
export function validateCustomOfferTemplateInput(
  input: {
    title: string;
    messageText: string;
    discountText: string;
    couponCode?: string | null;
    validUntil: string;
  },
  hotelName: string,
  opts?: { appUrl?: string; now?: Date }
): CustomOfferValidationResult {
  const now = opts?.now ?? new Date();
  const safeHotel = String(hotelName || "Our Restaurant")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[{}]/g, "")
    .trim()
    .slice(0, 60) || "Our Restaurant";

  const title = String(input.title || "").replace(/\s+/g, " ").trim();
  const messageText = String(input.messageText || "")
    .replace(/\r\n/g, "\n")
    .trim();
  const discountText = String(input.discountText || "").replace(/\s+/g, " ").trim();
  const rawCoupon = String(input.couponCode || "").trim();
  const couponCode = rawCoupon.length > 0 ? rawCoupon : null;
  const validUntil = String(input.validUntil || "").trim();

  // 1. Header (`title`) validation (Meta TEXT header <= 60 chars, 0 vars, no newlines/markdown)
  if (title.length < 3 || title.length > 60) {
    throw new WhatsappConnectError("Offer title must be between 3 and 60 characters.", 400);
  }
  if (/[\r\n]/.test(String(input.title || ""))) {
    throw new WhatsappConnectError("Offer title must be a single line.", 400);
  }
  if (/\{.*?\}/.test(title)) {
    throw new WhatsappConnectError("Offer title cannot contain variable placeholders like {{1}}.", 400);
  }
  if (/[*_~`]/.test(title)) {
    throw new WhatsappConnectError(
      "Offer title (Meta Header) cannot contain formatting characters (*, _, ~, `).",
      400
    );
  }
  if (/(?:https?:\/\/|www\.)/i.test(title)) {
    throw new WhatsappConnectError("Offer title cannot contain links or URLs.", 400);
  }

  // 2. Discount & coupon validation
  if (discountText.length < 2 || discountText.length > 40) {
    throw new WhatsappConnectError("Discount text must be between 2 and 40 characters.", 400);
  }
  if (/\{.*?\}/.test(discountText) || /(?:https?:\/\/|www\.)/i.test(discountText)) {
    throw new WhatsappConnectError("Discount text cannot contain variables or URLs.", 400);
  }

  if (couponCode) {
    if (couponCode.length > 24 || !/^[A-Za-z0-9_-]+$/.test(couponCode)) {
      throw new WhatsappConnectError(
        "Coupon code may only use letters, numbers, hyphens, or underscores (max 24 characters).",
        400
      );
    }
  }

  // 3. Expiry validation (strictly today or future in IST)
  if (!isValidIsoDate(validUntil)) {
    throw new WhatsappConnectError("Expiry date must be a valid YYYY-MM-DD date.", 400);
  }
  if (validUntil < getTodayIstDateIso(now)) {
    throw new WhatsappConnectError("Expiry date cannot be in the past (IST).", 400);
  }

  // 4. Offer message wording & Meta variable placement rules
  if (messageText.length < 20 || messageText.length > 700) {
    throw new WhatsappConnectError("Offer message must be between 20 and 700 characters.", 400);
  }
  if ((messageText.match(/\n/g) || []).length > 6) {
    throw new WhatsappConnectError("Offer message can contain at most 6 line breaks.", 400);
  }
  if (/(?:https?:\/\/|www\.)\S+/i.test(messageText)) {
    throw new WhatsappConnectError(
      "Do not paste links in the offer message text. The Unsubscribe link is added automatically as a button.",
      400
    );
  }

  // Reject single-brace `{1}` / `{name}`, `{{0}}`, or non-numeric `{{name}}`
  if (/\{\{\s*0+\s*\}\}/.test(messageText) || /\{\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}\}/.test(messageText)) {
    throw new WhatsappConnectError(
      "Invalid variable syntax. Only {{1}} (Customer Name) is allowed; do not use {{0}} or named placeholders.",
      400
    );
  }
  const strippedDoubleBraces = messageText.replace(/\{\{\s*\d+\s*\}\}/g, "");
  if (/\{|\}/.test(strippedDoubleBraces)) {
    throw new WhatsappConnectError(
      "Malformed brace syntax detected. Use {{1}} for Customer Name or plain text without curly braces.",
      400
    );
  }

  // Validate variable numbers (sequential 1-based, no leading/trailing, no adjacent, no markdown wrap)
  const varMatches = Array.from(messageText.matchAll(/\{\{(\s*\d+\s*)\}\}/g));
  const indices = varMatches.map((m) => Number(m[1].trim()));

  if (varMatches.some((m) => /\s/.test(m[1]))) {
    throw new WhatsappConnectError("Remove spaces inside variable braces (write {{1}}, not {{ 1 }}).", 400);
  }

  if (indices.length > 0) {
    const uniqueSorted = Array.from(new Set(indices)).sort((a, b) => a - b);
    for (let i = 0; i < uniqueSorted.length; i++) {
      if (uniqueSorted[i] !== i + 1) {
        throw new WhatsappConnectError(
          "Variables must be numbered sequentially starting from {{1}} without gaps.",
          400
        );
      }
    }
    if (uniqueSorted.some((n) => n > 1)) {
      throw new WhatsappConnectError(
        "Only {{1}} (Customer Name) is supported inside offer text. Discount and Expiry are appended automatically.",
        400
      );
    }
    if (/^\{\{\d+\}\}/.test(messageText) || /\{\{\d+\}\}[.!?,:;\s]*$/.test(messageText)) {
      throw new WhatsappConnectError(
        "Meta rejects templates that start or end with a variable ({{1}}). Place words before and after {{1}}.",
        400
      );
    }
    if (/\{\{\d+\}\}[^A-Za-z0-9\n]*\{\{\d+\}\}/.test(messageText)) {
      throw new WhatsappConnectError(
        "Variables cannot sit side-by-side without words between them.",
        400
      );
    }
    if (/[*_~`]\s*\{\{\d+\}\}\s*[*_~`]/.test(messageText)) {
      throw new WhatsappConnectError(
        "Do not wrap {{1}} directly in bold/italic formatting (*{{1}}* or _{{1}}_).",
        400
      );
    }
  }

  // Static word density rule on owner text
  const staticWords = messageText
    .replace(/\{\{\d+\}\}/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => /[A-Za-z0-9]/.test(w));

  if (staticWords.length < 5) {
    throw new WhatsappConnectError(
      "Offer message needs at least 5 real words so Meta does not flag low text-to-variable density.",
      400
    );
  }

  const formattedExpiry = formatExpiryForMetaBody(validUntil);
  const couponSuffix = couponCode ? ` using code ${couponCode}` : "";
  const compiledBody =
    indices.length > 0
      ? `Special offer from ${safeHotel}: ${messageText}\n\nOffer: ${discountText}${couponSuffix}. Valid until ${formattedExpiry}.`
      : `Hi {{1}}, ${safeHotel} has an offer for you: ${messageText}\n\nOffer: ${discountText}${couponSuffix}. Valid until ${formattedExpiry}.`;

  if (compiledBody.length > 1024) {
    throw new WhatsappConnectError(
      "Compiled offer message exceeds Meta's 1,024-character limit. Shorten your wording.",
      400
    );
  }

  const cleanAppUrl = resolvePublicHttpsAppUrl(opts?.appUrl);
  const unsubscribeUrlTemplate = `${cleanAppUrl}/unsubscribe/{{1}}`;
  const unsubscribeExampleUrl = `${cleanAppUrl}/unsubscribe/example-token-123`;

  return {
    title,
    messageText,
    discountText,
    couponCode,
    validUntil,
    compiledBody,
    footerText: CUSTOM_OFFER_FOOTER_TEXT,
    unsubscribeUrlTemplate,
    unsubscribeExampleUrl,
    bodyExampleValues: ["Asha"],
  };
}

function normalizeMetaTemplateStatus(raw: unknown): CustomOfferMetaStatus {
  const up = String(raw || "PENDING").trim().toUpperCase();
  if (
    up === "APPROVED" ||
    up === "REJECTED" ||
    up === "PENDING" ||
    up === "PAUSED" ||
    up === "DISABLED"
  ) {
    return up;
  }
  return "PENDING";
}

function formatMetaRejectionReason(row: any, status: CustomOfferMetaStatus): string | null {
  if (status !== "REJECTED" && status !== "PAUSED" && status !== "DISABLED") {
    return null;
  }
  const raw = String(row?.rejected_reason || row?.quality_score?.reasons?.join(", ") || "").trim();
  if (raw && raw !== "NONE") {
    return sanitizeWhatsappError(`Meta ${status}: ${raw}`);
  }
  return `Template is ${status} in Meta WhatsApp Manager.`;
}

export async function fetchCustomTemplateByNameFromMeta(
  version: string,
  wabaId: string,
  accessToken: string,
  templateName: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 12_000
): Promise<{
  found: boolean;
  id: string | null;
  status: CustomOfferMetaStatus | null;
  rejectionReason: string | null;
  language: string | null;
}> {
  const url = `https://graph.facebook.com/${version}/${encodeURIComponent(
    wabaId
  )}/message_templates?name=${encodeURIComponent(templateName)}&fields=id,name,status,category,language,rejected_reason&limit=10`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: any = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }
    if (!res.ok) {
      throw new WhatsappConnectError(
        sanitizeWhatsappError(parsed?.error?.message || `Meta status lookup failed (${res.status})`),
        res.status >= 400 && res.status < 500 ? 400 : 502
      );
    }

    const row = Array.isArray(parsed?.data)
      ? parsed.data.find((d: any) => String(d?.name || "") === templateName)
      : null;
    if (!row) {
      return { found: false, id: null, status: null, rejectionReason: null, language: null };
    }
    const status = normalizeMetaTemplateStatus(row.status);
    return {
      found: true,
      id: row.id ? String(row.id) : null,
      status,
      rejectionReason: formatMetaRejectionReason(row, status),
      language: row.language ? String(row.language) : null,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function requireModeAHotelForCustomOffers(sb: any, hotelId: string): Promise<{
  hotel: Hotel;
  wabaId: string;
  accessToken: string;
}> {
  const { data: setting } = await sb
    .from("platform_settings")
    .select("whatsapp_promotions_feature_enabled")
    .eq("id", "00000000-0000-0000-0000-000000000001")
    .maybeSingle();

  const featureOn =
    process.env.WHATSAPP_PROMOTIONS_ENABLED === "false"
      ? false
      : typeof setting?.whatsapp_promotions_feature_enabled === "boolean"
        ? setting.whatsapp_promotions_feature_enabled
        : process.env.WHATSAPP_PROMOTIONS_ENABLED === "true";

  if (!featureOn) {
    throw new WhatsappConnectError("Promotions feature is currently turned off.", 403);
  }

  const { data: hotel, error } = await sb
    .from("hotels")
    .select("*")
    .eq("id", hotelId)
    .single();

  if (error || !hotel) {
    throw new WhatsappConnectError("Restaurant not found.", 404);
  }

  await requirePlanFeature(sb, hotelId, "whatsapp_offers", { hotel });

  if (hotel.whatsapp_provider_type !== "custom") {
    throw new WhatsappConnectError(
      "Custom offer templates are only available for restaurants using their own WhatsApp account.",
      403
    );
  }

  if (hotel.whatsapp_connection_status !== "connected" || hotel.whatsapp_paused) {
    throw new WhatsappConnectError(
      "Connect and unpause My Own WhatsApp before managing custom offer templates.",
      400
    );
  }

  if (!hotel.whatsapp_waba_id || !hotel.whatsapp_phone_number_id || !hotel.whatsapp_access_token_enc) {
    throw new WhatsappConnectError(
      "WhatsApp Business Account credentials are incomplete. Reconnect in Settings.",
      400
    );
  }

  let accessToken = "";
  try {
    accessToken = decryptWhatsappSecret(hotel.whatsapp_access_token_enc);
  } catch {
    throw new WhatsappConnectError("Could not decrypt your stored WhatsApp Access Token.", 500);
  }

  return {
    hotel: hotel as Hotel,
    wabaId: String(hotel.whatsapp_waba_id),
    accessToken,
  };
}

function buildMetaCustomOfferPayload(
  templateName: string,
  language: string,
  validated: CustomOfferValidationResult
) {
  return {
    name: templateName,
    language,
    category: "MARKETING",
    components: [
      {
        type: "HEADER",
        format: "TEXT",
        text: validated.title,
      },
      {
        type: "BODY",
        text: validated.compiledBody,
        example: {
          body_text: [validated.bodyExampleValues],
        },
      },
      {
        type: "FOOTER",
        text: validated.footerText,
      },
      {
        type: "BUTTONS",
        buttons: [
          {
            type: "URL",
            text: CUSTOM_OFFER_UNSUBSCRIBE_LABEL,
            url: validated.unsubscribeUrlTemplate,
            example: [validated.unsubscribeExampleUrl],
          },
        ],
      },
    ],
  };
}

async function submitOrAdoptMetaTemplate(
  sb: any,
  row: CustomOfferTemplateRow,
  wabaId: string,
  accessToken: string,
  validated: CustomOfferValidationResult,
  deps?: CustomOfferDeps
): Promise<CustomOfferTemplateRow> {
  const fetchFn = deps?.fetchImpl ?? fetch;
  const version = getMetaGraphApiVersion();
  const nowFn = deps?.nowDate ?? (() => new Date());
  const timeoutMs = deps?.requestTimeoutMs ?? 15_000;

  // Step 1: Always check by name BEFORE calling POST so retries after timeouts never duplicate
  const preCheck = await fetchCustomTemplateByNameFromMeta(
    version,
    wabaId,
    accessToken,
    row.meta_template_name,
    fetchFn
  ).catch(() => null);

  if (preCheck?.found && preCheck.status) {
    const nowIso = nowFn().toISOString();
    const { data: adopted } = await sb
      .from("whatsapp_custom_offer_templates")
      .update({
        meta_template_id: preCheck.id,
        meta_status: preCheck.status,
        meta_rejection_reason: preCheck.rejectionReason,
        meta_language: preCheck.language || row.meta_language,
        submitted_at: row.submitted_at || nowIso,
        status_checked_at: nowIso,
        approved_at: preCheck.status === "APPROVED" ? row.approved_at || nowIso : row.approved_at,
        updated_at: nowIso,
      })
      .eq("id", row.id)
      .eq("hotel_id", row.hotel_id)
      .select("*")
      .single();
    return (adopted || row) as CustomOfferTemplateRow;
  }

  // Step 2: Submit new template to Meta Graph API
  const payload = buildMetaCustomOfferPayload(row.meta_template_name, row.meta_language, validated);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let postRes: Response | null = null;
  let postText = "";
  let timedOutOrNetworkErr = false;
  let networkErrorMsg = "";

  try {
    postRes = await fetchFn(
      `https://graph.facebook.com/${version}/${encodeURIComponent(wabaId)}/message_templates`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      }
    );
    postText = await postRes.text();
  } catch (err) {
    timedOutOrNetworkErr = true;
    networkErrorMsg = sanitizeWhatsappError(err);
  } finally {
    clearTimeout(timer);
  }

  const nowIso = nowFn().toISOString();

  // Step 3: On timeout/network failure, immediately check Meta by name before marking ERROR
  if (timedOutOrNetworkErr || !postRes) {
    const postTimeoutLookup = await fetchCustomTemplateByNameFromMeta(
      version,
      wabaId,
      accessToken,
      row.meta_template_name,
      fetchFn
    ).catch(() => null);

    if (postTimeoutLookup?.found && postTimeoutLookup.status) {
      const { data: recovered } = await sb
        .from("whatsapp_custom_offer_templates")
        .update({
          meta_template_id: postTimeoutLookup.id,
          meta_status: postTimeoutLookup.status,
          meta_rejection_reason: postTimeoutLookup.rejectionReason,
          submitted_at: nowIso,
          status_checked_at: nowIso,
          approved_at: postTimeoutLookup.status === "APPROVED" ? nowIso : null,
          updated_at: nowIso,
        })
        .eq("id", row.id)
        .eq("hotel_id", row.hotel_id)
        .select("*")
        .single();
      return (recovered || row) as CustomOfferTemplateRow;
    }

    const timeoutNote = `Submission timed out or network failed (${networkErrorMsg || "timeout"}). Click Refresh / Retry to check Meta by name before resubmitting.`;
    const { data: errRow } = await sb
      .from("whatsapp_custom_offer_templates")
      .update({
        meta_status: "ERROR",
        meta_rejection_reason: sanitizeWhatsappError(timeoutNote),
        submitted_at: nowIso,
        status_checked_at: nowIso,
        updated_at: nowIso,
      })
      .eq("id", row.id)
      .eq("hotel_id", row.hotel_id)
      .select("*")
      .single();
    return (errRow || row) as CustomOfferTemplateRow;
  }

  let parsed: any = {};
  try {
    parsed = postText ? JSON.parse(postText) : {};
  } catch {
    parsed = {};
  }

  if (postRes.ok && parsed?.id) {
    const status = normalizeMetaTemplateStatus(parsed.status || "PENDING");
    const { data: updated } = await sb
      .from("whatsapp_custom_offer_templates")
      .update({
        meta_template_id: String(parsed.id),
        meta_status: status,
        meta_rejection_reason: formatMetaRejectionReason(parsed, status),
        submitted_at: nowIso,
        status_checked_at: nowIso,
        approved_at: status === "APPROVED" ? nowIso : null,
        updated_at: nowIso,
      })
      .eq("id", row.id)
      .eq("hotel_id", row.hotel_id)
      .select("*")
      .single();
    return (updated || row) as CustomOfferTemplateRow;
  }

  const errMsg = sanitizeWhatsappError(
    parsed?.error?.error_user_msg ||
      parsed?.error?.message ||
      `Meta rejected template submission (${postRes.status}).`
  );
  const { data: failedRow } = await sb
    .from("whatsapp_custom_offer_templates")
    .update({
      meta_status: "ERROR",
      meta_rejection_reason: errMsg,
      submitted_at: nowIso,
      status_checked_at: nowIso,
      updated_at: nowIso,
    })
    .eq("id", row.id)
    .eq("hotel_id", row.hotel_id)
    .select("*")
    .single();
  return (failedRow || row) as CustomOfferTemplateRow;
}

export async function listHotelCustomOfferTemplates(sb: any, hotelId: string) {
  await requirePlanFeature(sb, hotelId, "whatsapp_offers");
  const monthStart = getIstMonthStartUtcIso();
  const [{ data: rows, error }, { count: monthCount }] = await Promise.all([
    sb
      .from("whatsapp_custom_offer_templates")
      .select("*")
      .eq("hotel_id", hotelId)
      .order("created_at", { ascending: false })
      .limit(50),
    sb
      .from("whatsapp_custom_offer_templates")
      .select("id", { count: "exact", head: true })
      .eq("hotel_id", hotelId)
      .gte("created_at", monthStart),
  ]);

  if (error) {
    throw new Error(error.message || "Failed to load custom offer templates");
  }

  return {
    templates: (rows || []) as CustomOfferTemplateRow[],
    monthlyUsed: Number(monthCount || 0),
    monthlyLimit: CUSTOM_OFFER_MONTHLY_SUBMISSION_LIMIT,
  };
}

export async function createAndSubmitCustomOfferTemplate(
  sb: any,
  input: {
    hotelId: string;
    userId: string;
    title: string;
    messageText: string;
    discountText: string;
    couponCode?: string | null;
    validUntil: string;
  },
  deps?: CustomOfferDeps
): Promise<{
  template: CustomOfferTemplateRow;
  monthlyUsed: number;
  monthlyLimit: number;
}> {
  const nowFn = deps?.nowDate ?? (() => new Date());
  const now = nowFn();
  const { hotel, wabaId, accessToken } = await requireModeAHotelForCustomOffers(sb, input.hotelId);

  const validated = validateCustomOfferTemplateInput(
    {
      title: input.title,
      messageText: input.messageText,
      discountText: input.discountText,
      couponCode: input.couponCode,
      validUntil: input.validUntil,
    },
    hotel.name || "Our Restaurant",
    { appUrl: deps?.appUrl, now }
  );

  // Enforce max 10 template submissions per hotel per IST calendar month
  const monthStart = getIstMonthStartUtcIso(now);
  const { count: monthCount, error: countErr } = await sb
    .from("whatsapp_custom_offer_templates")
    .select("id", { count: "exact", head: true })
    .eq("hotel_id", hotel.id)
    .gte("created_at", monthStart);

  if (countErr) {
    throw new Error(countErr.message || "Failed to verify monthly template quota.");
  }

  const used = Number(monthCount || 0);
  if (used >= CUSTOM_OFFER_MONTHLY_SUBMISSION_LIMIT) {
    throw new WhatsappConnectError(
      `Monthly limit of ${CUSTOM_OFFER_MONTHLY_SUBMISSION_LIMIT} custom template submissions reached. Resets next month.`,
      429
    );
  }

  const id = randomUUID();
  const shortSlug = id.replace(/-/g, "").slice(0, 12);
  const metaTemplateName = `qrdine_offer_${shortSlug}_v1`;
  const language = (process.env.WHATSAPP_TEMPLATE_LANGUAGE || "en").trim() || "en";

  const { data: inserted, error: insErr } = await sb
    .from("whatsapp_custom_offer_templates")
    .insert({
      id,
      hotel_id: hotel.id,
      created_by: input.userId,
      title: validated.title,
      message_text: validated.messageText,
      discount_text: validated.discountText,
      coupon_code: validated.couponCode,
      valid_until: validated.validUntil,
      compiled_body: validated.compiledBody,
      meta_waba_id: wabaId,
      meta_template_name: metaTemplateName,
      meta_category: "MARKETING",
      meta_language: language,
      meta_status: "PENDING",
      submitted_at: now.toISOString(),
    })
    .select("*")
    .single();

  if (insErr || !inserted) {
    throw new Error(insErr?.message || "Failed to save custom offer template.");
  }

  const synced = await submitOrAdoptMetaTemplate(
    sb,
    inserted as CustomOfferTemplateRow,
    wabaId,
    accessToken,
    validated,
    deps
  );

  return {
    template: synced,
    monthlyUsed: used + 1,
    monthlyLimit: CUSTOM_OFFER_MONTHLY_SUBMISSION_LIMIT,
  };
}

/**
 * Refreshes a single custom template's Meta status (or checks by name & resubmits an ERROR template).
 * Strictly enforces hotel_id and matching WABA ownership.
 */
export async function refreshCustomOfferTemplateStatus(
  sb: any,
  input: { hotelId: string; templateId: string; retryIfMissing?: boolean },
  deps?: CustomOfferDeps
): Promise<CustomOfferTemplateRow> {
  const fetchFn = deps?.fetchImpl ?? fetch;
  const nowFn = deps?.nowDate ?? (() => new Date());
  const { hotel, wabaId, accessToken } = await requireModeAHotelForCustomOffers(sb, input.hotelId);

  const { data: row } = await sb
    .from("whatsapp_custom_offer_templates")
    .select("*")
    .eq("id", input.templateId)
    .eq("hotel_id", input.hotelId)
    .maybeSingle();

  if (!row) {
    throw new WhatsappConnectError("Custom offer template not found.", 404);
  }

  if (String(row.meta_waba_id) !== wabaId) {
    throw new WhatsappConnectError(
      "This template belongs to a different WhatsApp Business Account (WABA) than your currently connected number.",
      400
    );
  }

  const version = getMetaGraphApiVersion();
  const lookup = await fetchCustomTemplateByNameFromMeta(
    version,
    wabaId,
    accessToken,
    row.meta_template_name,
    fetchFn
  );

  const nowIso = nowFn().toISOString();

  if (lookup.found && lookup.status) {
    const { data: updated } = await sb
      .from("whatsapp_custom_offer_templates")
      .update({
        meta_template_id: lookup.id,
        meta_status: lookup.status,
        meta_rejection_reason: lookup.rejectionReason,
        meta_language: lookup.language || row.meta_language,
        status_checked_at: nowIso,
        approved_at:
          lookup.status === "APPROVED" ? row.approved_at || nowIso : row.approved_at,
        updated_at: nowIso,
      })
      .eq("id", row.id)
      .eq("hotel_id", row.hotel_id)
      .select("*")
      .single();
    return (updated || row) as CustomOfferTemplateRow;
  }

  if (input.retryIfMissing && row.meta_status === "ERROR") {
    const validated = validateCustomOfferTemplateInput(
      {
        title: row.title,
        messageText: row.message_text,
        discountText: row.discount_text,
        couponCode: row.coupon_code,
        validUntil: row.valid_until,
      },
      hotel.name || "Our Restaurant",
      { appUrl: deps?.appUrl, now: nowFn() }
    );
    return submitOrAdoptMetaTemplate(
      sb,
      row as CustomOfferTemplateRow,
      wabaId,
      accessToken,
      validated,
      deps
    );
  }

  // Not found on Meta: preserve existing error message if present
  const missingReason =
    row.meta_rejection_reason ||
    "Template not found in Meta WhatsApp Manager. It may have been deleted or failed submission.";

  const { data: missingUpdated } = await sb
    .from("whatsapp_custom_offer_templates")
    .update({
      meta_status: row.meta_status === "ERROR" ? "ERROR" : "ERROR",
      meta_rejection_reason: missingReason,
      status_checked_at: nowIso,
      updated_at: nowIso,
    })
    .eq("id", row.id)
    .eq("hotel_id", row.hotel_id)
    .select("*")
    .single();

  return (missingUpdated || row) as CustomOfferTemplateRow;
}

/**
 * Worker helper: periodically checks up to 5 PENDING custom offer templates (no webhook required).
 * Failures are isolated per template so worker bill/promotion delivery never stalls.
 */
export async function syncPendingCustomOfferTemplates(
  sb: any,
  deps?: CustomOfferDeps
): Promise<{ checked: number; updated: number }> {
  const fetchFn = deps?.fetchImpl ?? fetch;
  const nowFn = deps?.nowDate ?? (() => new Date());
  const now = nowFn();
  const staleThresholdIso = new Date(now.getTime() - 60_000).toISOString();

  const { data: pendingRows, error } = await sb
    .from("whatsapp_custom_offer_templates")
    .select("*")
    .eq("meta_status", "PENDING")
    .or(`status_checked_at.is.null,status_checked_at.lt.${staleThresholdIso}`)
    .order("status_checked_at", { ascending: true, nullsFirst: true })
    .limit(5);

  if (error || !Array.isArray(pendingRows) || pendingRows.length === 0) {
    return { checked: 0, updated: 0 };
  }

  const version = getMetaGraphApiVersion();
  let checked = 0;
  let updated = 0;

  for (const row of pendingRows as CustomOfferTemplateRow[]) {
    try {
      const { data: hotel } = await sb
        .from("hotels")
        .select(
          "id, plan, whatsapp_provider_type, whatsapp_connection_status, whatsapp_paused, whatsapp_waba_id, whatsapp_access_token_enc"
        )
        .eq("id", row.hotel_id)
        .maybeSingle();

      if (
        !hotel ||
        !isPlanFeatureEnabled(hotel.plan, "whatsapp_offers") ||
        hotel.whatsapp_provider_type !== "custom" ||
        hotel.whatsapp_connection_status !== "connected" ||
        !hotel.whatsapp_waba_id ||
        !hotel.whatsapp_access_token_enc ||
        String(hotel.whatsapp_waba_id) !== String(row.meta_waba_id)
      ) {
        continue;
      }

      const token = decryptWhatsappSecret(hotel.whatsapp_access_token_enc);
      const lookup = await fetchCustomTemplateByNameFromMeta(
        version,
        String(hotel.whatsapp_waba_id),
        token,
        row.meta_template_name,
        fetchFn,
        8000
      );
      checked++;
      const nowIso = nowFn().toISOString();

      if (lookup.found && lookup.status) {
        await sb
          .from("whatsapp_custom_offer_templates")
          .update({
            meta_template_id: lookup.id,
            meta_status: lookup.status,
            meta_rejection_reason: lookup.rejectionReason,
            meta_language: lookup.language || row.meta_language,
            status_checked_at: nowIso,
            approved_at:
              lookup.status === "APPROVED" ? row.approved_at || nowIso : row.approved_at,
            updated_at: nowIso,
          })
          .eq("id", row.id)
          .eq("hotel_id", row.hotel_id);
        updated++;
      } else {
        await sb
          .from("whatsapp_custom_offer_templates")
          .update({
            meta_status: "ERROR",
            meta_rejection_reason:
              row.meta_rejection_reason ||
              "Template not found in Meta WhatsApp Manager during status check.",
            status_checked_at: nowIso,
            updated_at: nowIso,
          })
          .eq("id", row.id)
          .eq("hotel_id", row.hotel_id);
        updated++;
      }
    } catch {
      // Never throw out of background sync
    }
  }

  return { checked, updated };
}
