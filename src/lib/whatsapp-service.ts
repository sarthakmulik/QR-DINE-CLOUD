import { Hotel, SessionItem, TableSession } from "./types";
import { formatINR, getAppUrl } from "./utils";
import { createAdminClient } from "./supabase/admin";
import { decodeMetaWhatsappConfig, decryptWhatsappSecret } from "./whatsapp-crypto";

export type WhatsappProviderType = "platform" | "custom";
export type WhatsappGateway = "meta" | "twilio";
export type WhatsappLogStatus = "accepted" | "delivered" | "failed" | "skipped";
export type WhatsappMessageCategory = "bill" | "promotion" | "owner_event" | "test";

// Meta Graph API v26.0 (released July 29, 2026; supported into 2028)
export const DEFAULT_META_GRAPH_API_VERSION = "v26.0";

export interface WhatsappSendResult {
  ok: boolean;
  skipped?: boolean;
  status: WhatsappLogStatus;
  providerType: WhatsappProviderType;
  providerMessageId: string | null;
  phoneNumberId?: string | null;
  templateName: string;
  billable: boolean;
  error?: string;
}

export interface WhatsappServiceDeps {
  sb?: any;
  fetchImpl?: typeof fetch;
  appUrl?: string;
  isProduction?: boolean;
}

export function isWhatsappProductionRuntime(deps?: WhatsappServiceDeps): boolean {
  if (typeof deps?.isProduction === "boolean") {
    return deps.isProduction;
  }
  return process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production";
}

export function getMetaGraphApiVersion(): string {
  const configured = (process.env.META_WHATSAPP_API_VERSION || "").trim();
  if (/^v\d+\.\d+$/.test(configured)) {
    return configured;
  }
  return DEFAULT_META_GRAPH_API_VERSION;
}

/**
 * Selects the outbound WhatsApp gateway explicitly:
 * - Production ALWAYS uses Meta Cloud API.
 * - Custom hotel Mode A ("My own WhatsApp") ALWAYS uses Meta Cloud API.
 * - Outside production, Twilio Sandbox is used ONLY when `WHATSAPP_PLATFORM_PROVIDER=twilio`
 *   is explicitly set for platform messages (reads strictly from TWILIO_* env vars).
 */
export function resolveWhatsappGateway(
  providerType: WhatsappProviderType,
  isProduction: boolean
): WhatsappGateway {
  if (isProduction) {
    return "meta";
  }
  if (providerType === "custom") {
    return "meta";
  }
  const configured = (process.env.WHATSAPP_PLATFORM_PROVIDER || "meta")
    .trim()
    .toLowerCase();
  return configured === "twilio" ? "twilio" : "meta";
}

export function getWhatsappTemplateNames() {
  return {
    bill: (process.env.WHATSAPP_BILL_TEMPLATE_NAME || "bill_receipt").trim(),
    reminder: (process.env.WHATSAPP_REMINDER_TEMPLATE_NAME || "billing_reminder").trim(),
    suspended: (process.env.WHATSAPP_SUSPENDED_TEMPLATE_NAME || "account_suspended").trim(),
    broadcast: (process.env.WHATSAPP_BROADCAST_TEMPLATE_NAME || "admin_broadcast").trim(),
  };
}

export function normalizePhone(rawPhone: string): {
  valid: boolean;
  countryCode: string;
  localNumber: string;
  e164: string;
  metaDigits: string;
} {
  const cleaned = String(rawPhone || "").replace(/[^\d+]/g, "");
  const digitsOnly = cleaned.replace(/\D/g, "");

  if (digitsOnly.length < 10 || digitsOnly.length > 15) {
    return { valid: false, countryCode: "+91", localNumber: "", e164: "", metaDigits: "" };
  }

  if (cleaned.startsWith("+")) {
    if (cleaned.startsWith("+91") && digitsOnly.length === 12) {
      const local = digitsOnly.slice(2);
      return {
        valid: true,
        countryCode: "+91",
        localNumber: local,
        e164: `+91${local}`,
        metaDigits: digitsOnly,
      };
    }
    const ccLen = digitsOnly.length > 10 ? digitsOnly.length - 10 : 2;
    const cc = `+${digitsOnly.slice(0, ccLen)}`;
    const local = digitsOnly.slice(ccLen);
    return {
      valid: true,
      countryCode: cc,
      localNumber: local,
      e164: `+${digitsOnly}`,
      metaDigits: digitsOnly,
    };
  }

  if (digitsOnly.length === 12 && digitsOnly.startsWith("91")) {
    const local = digitsOnly.slice(2);
    return {
      valid: true,
      countryCode: "+91",
      localNumber: local,
      e164: `+91${local}`,
      metaDigits: digitsOnly,
    };
  }

  if (digitsOnly.length === 10) {
    return {
      valid: true,
      countryCode: "+91",
      localNumber: digitsOnly,
      e164: `+91${digitsOnly}`,
      metaDigits: `91${digitsOnly}`,
    };
  }

  return {
    valid: true,
    countryCode: "+91",
    localNumber: digitsOnly,
    e164: `+${digitsOnly}`,
    metaDigits: digitsOnly,
  };
}

function sanitizeTemplateValue(val: string): string {
  return String(val ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
}

export function sanitizeWhatsappError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err || "Unknown WhatsApp error");
  return msg
    .replace(/\+?\d[\d\s-]{6,}\d/g, "[redacted]")
    .replace(/EAA[A-Za-z0-9_-]{10,}/g, "[redacted_token]")
    .slice(0, 240);
}

type ResolvedCredentials =
  | { ok: true; gateway: "meta"; phoneNumberId: string; accessToken: string }
  | { ok: true; gateway: "twilio"; accountSid: string; authToken: string }
  | { ok: false; skipped: true; error: string };

async function resolveGatewayCredentials(
  sb: any,
  providerType: WhatsappProviderType,
  gateway: WhatsappGateway,
  hotel?: Hotel | null
): Promise<ResolvedCredentials> {
  if (hotel?.whatsapp_paused) {
    return {
      ok: false,
      skipped: true,
      error: "WhatsApp is paused for this restaurant; skipped sending.",
    };
  }

  // Mode A ("My own WhatsApp"): strictly uses ONLY this hotel's encrypted Meta credentials (never falls back!)
  if (providerType === "custom") {
    const phoneNumberId = hotel?.whatsapp_phone_number_id?.trim() || "";
    const encToken = hotel?.whatsapp_access_token_enc?.trim() || "";
    const connStatus = hotel?.whatsapp_connection_status || "disconnected";

    if (!phoneNumberId || !encToken || connStatus !== "connected") {
      return {
        ok: false,
        skipped: true,
        error: "Hotel WhatsApp (My own WhatsApp) is not connected; skipped sending.",
      };
    }

    try {
      const accessToken = decryptWhatsappSecret(encToken);
      return {
        ok: true,
        gateway: "meta",
        phoneNumberId,
        accessToken,
      };
    } catch (err) {
      console.error("[WhatsApp Service] Custom token decrypt failed:", sanitizeWhatsappError(err));
      return {
        ok: false,
        skipped: true,
        error: "Could not decrypt hotel WhatsApp token; skipped sending.",
      };
    }
  }

  // Dev-only Twilio Sandbox (platform sends outside production when WHATSAPP_PLATFORM_PROVIDER=twilio)
  if (gateway === "twilio") {
    const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim() || "";
    const authToken = process.env.TWILIO_AUTH_TOKEN?.trim() || "";
    if (!accountSid || !authToken) {
      return {
        ok: false,
        skipped: true,
        error: "Twilio Sandbox credentials are not configured; skipped sending.",
      };
    }
    return { ok: true, gateway: "twilio", accountSid, authToken };
  }

  // Mode B ("QR Dine WhatsApp" platform sends): env vars OR encrypted platform_settings.whatsapp_api_key
  const envToken = process.env.META_WHATSAPP_ACCESS_TOKEN?.trim() || "";
  const envPhoneId = process.env.META_WHATSAPP_PHONE_NUMBER_ID?.trim() || "";
  if (envToken && envPhoneId) {
    return {
      ok: true,
      gateway: "meta",
      phoneNumberId: envPhoneId,
      accessToken: envToken,
    };
  }

  const { data: settings } = await sb
    .from("platform_settings")
    .select("whatsapp_api_key, whatsapp_connected")
    .eq("id", "00000000-0000-0000-0000-000000000001")
    .maybeSingle();

  if (settings?.whatsapp_api_key) {
    try {
      const decoded = decodeMetaWhatsappConfig(settings.whatsapp_api_key);
      if (decoded?.accessToken && decoded?.phoneNumberId) {
        return {
          ok: true,
          gateway: "meta",
          phoneNumberId: decoded.phoneNumberId,
          accessToken: decoded.accessToken,
        };
      }
    } catch (err) {
      console.error("[WhatsApp Service] Stored Meta config decryption failed:", sanitizeWhatsappError(err));
    }
  }

  return {
    ok: false,
    skipped: true,
    error: "QR Dine WhatsApp is not configured yet; skipped sending.",
  };
}

async function resolveHotelNameSnapshot(
  sb: any,
  hotelId: string | null,
  providedName?: string | null
): Promise<string | null> {
  if (providedName && providedName.trim()) {
    return providedName.trim();
  }
  if (!hotelId) return null;
  try {
    const { data } = await sb.from("hotels").select("name").eq("id", hotelId).maybeSingle();
    return data?.name ? String(data.name).trim() : null;
  } catch {
    return null;
  }
}

/**
 * Inserts a send audit row and reconciles against any early webhook event that may have
 * arrived before `whatsapp_logs` finished committing.
 */
async function insertAndReconcileWhatsappLog(
  sb: any,
  entry: {
    hotel_id: string | null;
    hotel_name_snapshot: string | null;
    session_id?: string | null;
    provider_type: WhatsappProviderType;
    message_category: WhatsappMessageCategory;
    status: "accepted" | "failed";
    provider_message_id: string | null;
    phone_number_id: string | null;
    template_name: string | null;
    error_message: string | null;
    is_bill: boolean;
  }
): Promise<{ status: "accepted" | "delivered" | "failed"; billable: boolean }> {
  let finalStatus: "accepted" | "delivered" | "failed" = entry.status;
  // Never mark a message billable until the signed platform webhook confirms `delivered` for a platform bill.
  let finalBillable = false;

  try {
    const { data: inserted } = await sb
      .from("whatsapp_logs")
      .insert({
        hotel_id: entry.hotel_id,
        hotel_name_snapshot: entry.hotel_name_snapshot,
        session_id: entry.session_id ?? null,
        provider_type: entry.provider_type,
        message_category: entry.message_category,
        status: entry.status,
        billable: false,
        provider_message_id: entry.provider_message_id,
        phone_number_id: entry.phone_number_id,
        template_name: entry.template_name,
        error_message: entry.error_message,
      })
      .select("id, status, billable")
      .maybeSingle();

    // Only Mode B ("platform") receives Meta webhooks. Mode A ("custom") stays at "accepted".
    if (
      entry.provider_type === "platform" &&
      entry.status === "accepted" &&
      entry.provider_message_id &&
      entry.phone_number_id
    ) {
      const { data: earlyEvent } = await sb
        .from("whatsapp_webhook_events")
        .select("status, error_message, event_timestamp")
        .eq("provider_message_id", entry.provider_message_id)
        .eq("phone_number_id", entry.phone_number_id)
        .maybeSingle();

      if (earlyEvent?.status === "delivered") {
        const shouldBill =
          entry.provider_type === "platform" &&
          Boolean(entry.session_id) &&
          entry.is_bill;
        const statusUpdatedAt = earlyEvent.event_timestamp
          ? new Date(Number(earlyEvent.event_timestamp) * 1000).toISOString()
          : new Date().toISOString();

        const updateQuery = sb
          .from("whatsapp_logs")
          .update({
            status: "delivered",
            billable: shouldBill,
            error_message: null,
            status_updated_at: statusUpdatedAt,
          })
          .eq("provider_message_id", entry.provider_message_id)
          .eq("phone_number_id", entry.phone_number_id)
          .in("status", ["accepted", "sent", "failed"]);

        if (inserted?.id) {
          await updateQuery.eq("id", inserted.id);
        } else {
          await updateQuery;
        }

        finalStatus = "delivered";
        finalBillable = shouldBill;
      } else if (earlyEvent?.status === "failed") {
        const statusUpdatedAt = earlyEvent.event_timestamp
          ? new Date(Number(earlyEvent.event_timestamp) * 1000).toISOString()
          : new Date().toISOString();

        const updateQuery = sb
          .from("whatsapp_logs")
          .update({
            status: "failed",
            billable: false,
            error_message: earlyEvent.error_message || "Delivery failed (webhook)",
            status_updated_at: statusUpdatedAt,
          })
          .eq("provider_message_id", entry.provider_message_id)
          .eq("phone_number_id", entry.phone_number_id)
          .in("status", ["accepted", "sent"]);

        if (inserted?.id) {
          await updateQuery.eq("id", inserted.id);
        } else {
          await updateQuery;
        }

        finalStatus = "failed";
        finalBillable = false;
      }
    }
  } catch (dbError) {
    console.error("[WhatsApp Service] Failed to log usage:", sanitizeWhatsappError(dbError));
  }

  return { status: finalStatus, billable: finalBillable };
}

export interface SendTemplateInput {
  phoneNumber: string;
  templateName: string;
  bodyValues: string[];
  buttonUrlSuffix?: string;
  hotel?: Hotel | null;
  hotelId?: string | null;
  hotelNameSnapshot?: string | null;
  sessionId?: string | null;
  isBill?: boolean;
  messageCategory?: WhatsappMessageCategory;
  languageCode?: string;
  twilioContentSid?: string;
  twilioFallbackText?: string;
}

/**
 * Sends an approved WhatsApp template via Meta Cloud API (Mode A hotel credentials or Mode B platform credentials),
 * or Twilio Sandbox in non-production when `WHATSAPP_PLATFORM_PROVIDER=twilio`.
 *
 * - Never falls back across modes or hotels.
 * - If WhatsApp is unconfigured or paused, skips sending and bills nothing.
 * - Mode A stops at `"accepted"` (`billable = false`); Mode B bills bills only on webhook `"delivered"`.
 */
export async function sendWhatsappTemplateMessage(
  input: SendTemplateInput,
  deps?: WhatsappServiceDeps
): Promise<WhatsappSendResult> {
  const sb = deps?.sb ?? createAdminClient();
  const fetchFn = deps?.fetchImpl ?? fetch;
  const isProduction = isWhatsappProductionRuntime(deps);

  const hotelId = input.hotel?.id ?? input.hotelId ?? null;
  const providerType: WhatsappProviderType =
    input.hotel?.whatsapp_provider_type === "custom" ? "custom" : "platform";
  const gateway = resolveWhatsappGateway(providerType, isProduction);
  const templateName = (input.templateName || "").trim();
  const messageCategory: WhatsappMessageCategory =
    input.messageCategory ?? (input.isBill ? "bill" : "owner_event");
  const isBill = Boolean(input.isBill) && messageCategory === "bill";

  const credRes = await resolveGatewayCredentials(sb, providerType, gateway, input.hotel);
  if (!credRes.ok) {
    return {
      ok: false,
      skipped: true,
      status: "skipped",
      providerType,
      providerMessageId: null,
      phoneNumberId: null,
      templateName,
      billable: false,
      error: credRes.error,
    };
  }

  const hotelNameSnapshot = await resolveHotelNameSnapshot(
    sb,
    hotelId,
    input.hotel?.name ?? input.hotelNameSnapshot
  );

  const phone = normalizePhone(input.phoneNumber);
  if (!phone.valid) {
    const errMsg = "Invalid or missing recipient phone number.";
    await insertAndReconcileWhatsappLog(sb, {
      hotel_id: hotelId,
      hotel_name_snapshot: hotelNameSnapshot,
      session_id: input.sessionId ?? null,
      provider_type: providerType,
      message_category: messageCategory,
      status: "failed",
      provider_message_id: null,
      phone_number_id: credRes.gateway === "meta" ? credRes.phoneNumberId : null,
      template_name: templateName || null,
      error_message: errMsg,
      is_bill: isBill,
    });
    return {
      ok: false,
      status: "failed",
      providerType,
      providerMessageId: null,
      phoneNumberId: credRes.gateway === "meta" ? credRes.phoneNumberId : null,
      templateName,
      billable: false,
      error: errMsg,
    };
  }

  if (!templateName) {
    const errMsg = "Missing WhatsApp template name.";
    await insertAndReconcileWhatsappLog(sb, {
      hotel_id: hotelId,
      hotel_name_snapshot: hotelNameSnapshot,
      session_id: input.sessionId ?? null,
      provider_type: providerType,
      message_category: messageCategory,
      status: "failed",
      provider_message_id: null,
      phone_number_id: credRes.gateway === "meta" ? credRes.phoneNumberId : null,
      template_name: null,
      error_message: errMsg,
      is_bill: isBill,
    });
    return {
      ok: false,
      status: "failed",
      providerType,
      providerMessageId: null,
      phoneNumberId: credRes.gateway === "meta" ? credRes.phoneNumberId : null,
      templateName: "",
      billable: false,
      error: errMsg,
    };
  }

  const sanitizedValues = input.bodyValues.map(sanitizeTemplateValue);
  const phoneNumberId = credRes.gateway === "meta" ? credRes.phoneNumberId : null;

  let status: "accepted" | "failed" = "failed";
  let providerMessageId: string | null = null;
  let errorMessage: string | null = null;

  try {
    if (credRes.gateway === "twilio") {
      if (isProduction) {
        throw new Error("Twilio Sandbox is disabled in production.");
      }

      const twilioNumber = process.env.TWILIO_WHATSAPP_NUMBER || "+14155238886";
      const params = new URLSearchParams();
      params.append("To", `whatsapp:${phone.e164}`);
      params.append("From", `whatsapp:${twilioNumber}`);

      if (input.twilioContentSid) {
        const contentVars: Record<string, string> = {};
        sanitizedValues.forEach((v, idx) => {
          contentVars[String(idx + 1)] = v;
        });
        params.append("ContentSid", input.twilioContentSid);
        params.append("ContentVariables", JSON.stringify(contentVars));
      } else {
        params.append(
          "Body",
          sanitizeTemplateValue(input.twilioFallbackText || sanitizedValues.join(" | "))
        );
      }

      const response = await fetchFn(
        `https://api.twilio.com/2010-04-01/Accounts/${credRes.accountSid}/Messages.json`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${Buffer.from(`${credRes.accountSid}:${credRes.authToken}`).toString("base64")}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: params,
        }
      );

      const rawText = await response.text();
      let parsed: any = {};
      try {
        parsed = rawText ? JSON.parse(rawText) : {};
      } catch {
        parsed = {};
      }

      const sid = parsed?.sid ? String(parsed.sid).trim() : "";
      if (!response.ok || parsed?.error_code || !sid) {
        throw new Error(parsed?.message || `Twilio API Error (${response.status})`);
      }

      providerMessageId = sid;
      status = "accepted";
    } else {
      const version = getMetaGraphApiVersion();
      const languageCode =
        (input.languageCode || process.env.WHATSAPP_TEMPLATE_LANGUAGE || "en").trim() || "en";

      const templateObj: Record<string, any> = {
        name: templateName,
        language: { code: languageCode },
      };

      const components: any[] = [];
      if (sanitizedValues.length > 0) {
        components.push({
          type: "body",
          parameters: sanitizedValues.map((text) => ({ type: "text", text })),
        });
      }
      if (input.buttonUrlSuffix && input.buttonUrlSuffix.trim()) {
        components.push({
          type: "button",
          sub_type: "url",
          index: "0",
          parameters: [{ type: "text", text: input.buttonUrlSuffix.trim() }],
        });
      }
      if (components.length > 0) {
        templateObj.components = components;
      }

      const response = await fetchFn(
        `https://graph.facebook.com/${version}/${encodeURIComponent(credRes.phoneNumberId)}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${credRes.accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: phone.metaDigits,
            type: "template",
            template: templateObj,
          }),
        }
      );

      const rawText = await response.text();
      let parsed: any = {};
      try {
        parsed = rawText ? JSON.parse(rawText) : {};
      } catch {
        parsed = {};
      }

      const messageId =
        Array.isArray(parsed?.messages) && typeof parsed.messages[0]?.id === "string"
          ? parsed.messages[0].id.trim()
          : "";

      if (!response.ok || parsed?.error || !messageId) {
        const metaErr =
          parsed?.error?.error_user_msg ||
          parsed?.error?.message ||
          `Meta Cloud API error or missing message ID (${response.status})`;
        throw new Error(metaErr);
      }

      providerMessageId = messageId;
      status = "accepted";
    }
  } catch (err) {
    status = "failed";
    errorMessage = sanitizeWhatsappError(err);
    console.error("[WhatsApp Service] Send failed:", errorMessage);
  }

  const reconciled = await insertAndReconcileWhatsappLog(sb, {
    hotel_id: hotelId,
    hotel_name_snapshot: hotelNameSnapshot,
    session_id: input.sessionId ?? null,
    provider_type: providerType,
    message_category: messageCategory,
    status,
    provider_message_id: providerMessageId,
    phone_number_id: phoneNumberId,
    template_name: templateName,
    error_message: errorMessage,
    is_bill: isBill,
  });

  return {
    ok: reconciled.status === "accepted" || reconciled.status === "delivered",
    status: reconciled.status,
    providerType,
    providerMessageId,
    phoneNumberId,
    templateName,
    billable: reconciled.billable,
    ...(errorMessage ? { error: errorMessage } : {}),
  };
}

/**
 * Sends a concise bill receipt notification via an approved WhatsApp template.
 * Template parameters: [hotelName, orderNumber, totalAmount, billLink] (no item list).
 */
export async function sendWhatsappBill(
  phoneNumber: string,
  session: TableSession,
  _items: SessionItem[],
  hotel?: Hotel,
  deps?: WhatsappServiceDeps
): Promise<WhatsappSendResult | null> {
  if (!phoneNumber) {
    return null;
  }

  const templates = getWhatsappTemplateNames();
  const hotelName = hotel?.name || "Our Restaurant";
  const orderRef = session.order_number
    ? `#${session.order_number}`
    : session.id.slice(0, 8).toUpperCase();
  const totalText = formatINR(Number(session.total || 0));
  const baseUrl = (deps?.appUrl ?? getAppUrl()).replace(/\/+$/, "");
  const billUrl = `${baseUrl}/bill/${session.id}`;

  const useModeABillTemplate =
    hotel?.whatsapp_provider_type === "custom" &&
    hotel?.whatsapp_templates_status?.bill?.status === "APPROVED";

  if (useModeABillTemplate) {
    return sendWhatsappTemplateMessage(
      {
        phoneNumber,
        templateName: "qrdine_bill_receipt_v1",
        languageCode: hotel?.whatsapp_templates_status?.bill?.language || "en",
        bodyValues: [hotelName, orderRef, totalText],
        buttonUrlSuffix: session.id,
        hotel: hotel ?? null,
        hotelId: hotel?.id ?? session.hotel_id ?? null,
        hotelNameSnapshot: hotel?.name ?? null,
        sessionId: session.id,
        isBill: true,
        messageCategory: "bill",
      },
      deps
    );
  }

  return sendWhatsappTemplateMessage(
    {
      phoneNumber,
      templateName: templates.bill,
      bodyValues: [hotelName, orderRef, totalText, billUrl],
      hotel: hotel ?? null,
      hotelId: hotel?.id ?? session.hotel_id ?? null,
      hotelNameSnapshot: hotel?.name ?? null,
      sessionId: session.id,
      isBill: true,
      messageCategory: "bill",
      twilioContentSid: process.env.TWILIO_BILL_CONTENT_SID,
      twilioFallbackText: `Bill from ${hotelName} | Order ${orderRef} | Total ${totalText} | ${billUrl}`,
    },
    deps
  );
}
