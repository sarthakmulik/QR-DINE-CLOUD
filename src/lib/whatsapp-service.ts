import { Hotel, SessionItem, TableSession } from "./types";
import { formatINR, getAppUrl } from "./utils";
import { createAdminClient } from "./supabase/admin";
import { decodeMetaWhatsappConfig } from "./whatsapp-crypto";

export type WhatsappProviderType = "platform" | "custom";
export type WhatsappGateway = "meta" | "twilio";
export type WhatsappLogStatus = "accepted" | "delivered" | "failed" | "skipped";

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

function normalizePhone(rawPhone: string): {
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
    .slice(0, 240);
}

type ResolvedCredentials =
  | { ok: true; gateway: "meta"; phoneNumberId: string; accessToken: string }
  | { ok: true; gateway: "twilio"; accountSid: string; authToken: string }
  | { ok: false; skipped: true; error: string };

async function resolveGatewayCredentials(
  sb: any,
  providerType: WhatsappProviderType,
  gateway: WhatsappGateway
): Promise<ResolvedCredentials> {
  // Custom per-hotel Meta Cloud accounts are hidden until Embedded Signup / multi-tenant app verification is added.
  if (providerType === "custom") {
    return {
      ok: false,
      skipped: true,
      error: "Custom WhatsApp accounts are not enabled; skipped sending.",
    };
  }

  if (gateway === "twilio") {
    // Twilio Sandbox reads ONLY from TWILIO env vars — never from platform_settings or hotel rows.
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

  // Meta Cloud API: env vars first, otherwise encrypted server-side platform_settings.whatsapp_api_key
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
    .select("whatsapp_api_key")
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
    error: "Meta WhatsApp Cloud API is not configured; skipped sending.",
  };
}

/**
 * Inserts a send audit row and reconciles against any early webhook event that may have
 * arrived before `whatsapp_logs` finished committing.
 */
async function insertAndReconcileWhatsappLog(
  sb: any,
  entry: {
    hotel_id: string | null;
    session_id?: string | null;
    provider_type: WhatsappProviderType;
    status: "accepted" | "failed";
    provider_message_id: string | null;
    phone_number_id: string | null;
    template_name: string | null;
    error_message: string | null;
    is_bill: boolean;
  }
): Promise<{ status: "accepted" | "delivered" | "failed"; billable: boolean }> {
  let finalStatus: "accepted" | "delivered" | "failed" = entry.status;
  // Never mark a message billable until the signed Meta delivery webhook confirms `delivered`.
  let finalBillable = false;

  try {
    const { data: inserted } = await sb
      .from("whatsapp_logs")
      .insert({
        hotel_id: entry.hotel_id,
        session_id: entry.session_id ?? null,
        provider_type: entry.provider_type,
        status: entry.status,
        billable: false,
        provider_message_id: entry.provider_message_id,
        phone_number_id: entry.phone_number_id,
        template_name: entry.template_name,
        error_message: entry.error_message,
      })
      .select("id, status, billable")
      .maybeSingle();

    if (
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
  hotel?: Hotel | null;
  hotelId?: string | null;
  sessionId?: string | null;
  isBill?: boolean;
  languageCode?: string;
  twilioContentSid?: string;
  twilioFallbackText?: string;
}

/**
 * Sends an approved WhatsApp template via Meta Cloud API in production
 * (or Twilio Sandbox in non-production when `WHATSAPP_PLATFORM_PROVIDER=twilio`).
 *
 * - If WhatsApp is not configured, skips sending and bills nothing.
 * - Responses without a message ID count as `"failed"`.
 * - Bills become `billable: true` only when the signed Meta delivery webhook confirms `"delivered"`.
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
  const isBill = Boolean(input.isBill);

  // Skip cleanly without failing/billing if WhatsApp credentials are not configured
  const credRes = await resolveGatewayCredentials(sb, providerType, gateway);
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

  const phone = normalizePhone(input.phoneNumber);
  if (!phone.valid) {
    const errMsg = "Invalid or missing recipient phone number.";
    await insertAndReconcileWhatsappLog(sb, {
      hotel_id: hotelId,
      session_id: input.sessionId ?? null,
      provider_type: providerType,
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
      session_id: input.sessionId ?? null,
      provider_type: providerType,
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
      // Meta WhatsApp Cloud API (approved template messages only; never free-form text)
      const version = getMetaGraphApiVersion();
      const languageCode =
        (input.languageCode || process.env.WHATSAPP_TEMPLATE_LANGUAGE || "en").trim() || "en";

      const templateObj: Record<string, any> = {
        name: templateName,
        language: { code: languageCode },
      };

      if (sanitizedValues.length > 0) {
        templateObj.components = [
          {
            type: "body",
            parameters: sanitizedValues.map((text) => ({ type: "text", text })),
          },
        ];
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
    session_id: input.sessionId ?? null,
    provider_type: providerType,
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

  return sendWhatsappTemplateMessage(
    {
      phoneNumber,
      templateName: templates.bill,
      bodyValues: [hotelName, orderRef, totalText, billUrl],
      hotel: hotel ?? null,
      hotelId: hotel?.id ?? session.hotel_id ?? null,
      sessionId: session.id,
      isBill: true,
      twilioContentSid: process.env.TWILIO_BILL_CONTENT_SID,
      twilioFallbackText: `Bill from ${hotelName} | Order ${orderRef} | Total ${totalText} | ${billUrl}`,
    },
    deps
  );
}
