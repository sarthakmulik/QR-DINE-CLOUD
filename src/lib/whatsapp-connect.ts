import { randomInt } from "crypto";
import type { Hotel, WhatsappConnectionStatus, WhatsappTemplateStatusInfo } from "./types";
import { getAppUrl } from "./utils";
import { decryptWhatsappSecret, encryptWhatsappSecret } from "./whatsapp-crypto";
import {
  getMetaGraphApiVersion,
  sanitizeWhatsappError,
  sendWhatsappTemplateMessage,
} from "./whatsapp-service";
import { decodeMetaWhatsappConfig } from "./whatsapp-crypto";

export const QRDINE_BILL_TEMPLATE_NAME = "qrdine_bill_receipt_v1";
export const QRDINE_PROMO_TEMPLATE_NAME = "qrdine_promo_offer_v1";

export interface WhatsappConnectDeps {
  fetchImpl?: typeof fetch;
  appUrl?: string;
}

export class WhatsappConnectError extends Error {
  status: number;
  requiresPin?: boolean;
  connectionStatus?: WhatsappConnectionStatus;

  constructor(
    message: string,
    status = 400,
    opts?: { requiresPin?: boolean; connectionStatus?: WhatsappConnectionStatus }
  ) {
    super(message);
    this.name = "WhatsappConnectError";
    this.status = status;
    this.requiresPin = opts?.requiresPin;
    this.connectionStatus = opts?.connectionStatus;
  }
}

export interface SanitizedHotelWhatsappState {
  hotelId: string;
  providerType: "platform" | "custom";
  billEnabled: boolean;
  promotionsEnabled: boolean;
  paused: boolean;
  modeBAvailable: boolean;
  wabaId: string | null;
  phoneNumberId: string | null;
  accessTokenSet: boolean;
  connectionStatus: WhatsappConnectionStatus;
  connectionError: string | null;
  displayPhone: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
  templatesStatus: Record<string, WhatsappTemplateStatusInfo>;
  connectedAt: string | null;
}

/**
 * Strict allow-list view returned to browsers and admin panels.
 * NEVER includes encrypted or plaintext access tokens or two-step verification PINs.
 */
export function sanitizeHotelWhatsappState(
  hotel: Hotel,
  modeBAvailable: boolean
): SanitizedHotelWhatsappState {
  return {
    hotelId: hotel.id,
    providerType: hotel.whatsapp_provider_type === "custom" ? "custom" : "platform",
    billEnabled: Boolean(hotel.whatsapp_bill_enabled),
    promotionsEnabled: Boolean(hotel.whatsapp_promotions_enabled),
    paused: Boolean(hotel.whatsapp_paused),
    modeBAvailable,
    wabaId: hotel.whatsapp_waba_id ?? null,
    phoneNumberId: hotel.whatsapp_phone_number_id ?? null,
    accessTokenSet: Boolean(
      hotel.whatsapp_access_token_enc && hotel.whatsapp_access_token_enc.trim().length > 0
    ),
    connectionStatus: (hotel.whatsapp_connection_status || "disconnected") as WhatsappConnectionStatus,
    connectionError: hotel.whatsapp_connection_error ?? null,
    displayPhone: hotel.whatsapp_display_phone ?? null,
    verifiedName: hotel.whatsapp_verified_name ?? null,
    qualityRating: hotel.whatsapp_quality_rating ?? null,
    templatesStatus: hotel.whatsapp_templates_status ?? {},
    connectedAt: hotel.whatsapp_connected_at ?? null,
  };
}

export async function isModeBPlatformReady(sb: any): Promise<boolean> {
  try {
    const { data } = await sb
      .from("platform_settings")
      .select("whatsapp_connected, whatsapp_api_key, whatsapp_rate, whatsapp_promo_rate")
      .eq("id", "00000000-0000-0000-0000-000000000001")
      .maybeSingle();

    if (!data?.whatsapp_connected) return false;

    const utilityRate = Number(data.whatsapp_rate ?? 0);
    const promoRate = Number(data.whatsapp_promo_rate ?? 0);
    if (!Number.isFinite(utilityRate) || utilityRate <= 0) return false;
    if (!Number.isFinite(promoRate) || promoRate <= 0) return false;

    const hasEnvMeta = Boolean(
      process.env.META_WHATSAPP_ACCESS_TOKEN?.trim() &&
        process.env.META_WHATSAPP_PHONE_NUMBER_ID?.trim()
    );
    if (hasEnvMeta) return true;

    const decoded = decodeMetaWhatsappConfig(data.whatsapp_api_key);
    return Boolean(decoded?.accessToken && decoded?.phoneNumberId);
  } catch {
    return false;
  }
}

export function translateMetaGraphError(graphError: any, httpStatus = 400): string {
  const code = Number(graphError?.code || 0);
  const subcode = Number(graphError?.error_subcode || 0);
  const rawMessage = String(graphError?.error_user_msg || graphError?.message || "");

  if (code === 190) {
    return "Your Meta Access Token is invalid or expired. Generate a new permanent System User token and try again.";
  }
  if (code === 200 || code === 10) {
    return "Your Access Token does not have permission. Make sure you granted whatsapp_business_messaging and whatsapp_business_management.";
  }
  if (code === 100 && subcode === 33) {
    return "Could not find that Phone Number ID or WhatsApp Business Account ID, or your token does not have access to it.";
  }
  if (code === 133005) {
    return "This WhatsApp number already has a 6-digit Two-Step Verification PIN set in Meta. Enter that existing 6-digit PIN below and click Connect again (or reset it in WhatsApp Manager).";
  }
  if (code === 133008) {
    return "Too many incorrect Two-Step Verification PIN attempts in Meta. Reset the PIN in WhatsApp Manager or wait before trying again.";
  }
  if (code === 133016) {
    return "Meta allows at most 10 phone registration attempts in 72 hours. Please wait before trying to register again.";
  }
  if (code === 131031) {
    return "This WhatsApp Business Account is currently locked or restricted by Meta. Check Account Quality in Meta Business Manager.";
  }
  if (rawMessage) {
    return sanitizeWhatsappError(rawMessage);
  }
  return `Meta returned an error (${httpStatus}). Please verify your credentials and try again.`;
}

function getTemplateBaseHttpsUrl(deps?: WhatsappConnectDeps): string | null {
  const candidate = (
    process.env.META_TEMPLATE_APP_URL ||
    deps?.appUrl ||
    getAppUrl()
  )
    .trim()
    .replace(/\/+$/, "");

  if (!candidate.startsWith("https://") || candidate.includes("localhost") || candidate.includes("127.0.0.1")) {
    return null;
  }
  return candidate;
}

function buildRequiredTemplateDefinitions(baseHttpsUrl: string) {
  return [
    {
      key: "bill",
      name: QRDINE_BILL_TEMPLATE_NAME,
      category: "UTILITY",
      language: "en",
      components: [
        {
          type: "BODY",
          text: "Thank you for dining at {{1}}! Your bill for order {{2}} comes to {{3}}. Tap the button below to view your full bill. We hope to see you again soon.",
          example: {
            body_text: [["Spice Garden", "#104", "Rs. 420.00"]],
          },
        },
        {
          type: "BUTTONS",
          buttons: [
            {
              type: "URL",
              text: "View bill",
              url: `${baseHttpsUrl}/bill/{{1}}`,
              example: [`${baseHttpsUrl}/bill/00000000-0000-0000-0000-000000000001`],
            },
          ],
        },
      ],
    },
    {
      key: "promo",
      name: QRDINE_PROMO_TEMPLATE_NAME,
      category: "MARKETING",
      language: "en",
      components: [
        {
          type: "BODY",
          text: "Hi {{1}}, here is a special offer for you from {{2}}: {{3}}. Please mention or enter the code {{4}} when you place your order to use this offer. The offer is valid until {{5}}, so do visit us before it ends. We look forward to serving you again.",
          example: {
            body_text: [["Guest", "Spice Garden", "20% Off Family Dinner", "DINE20", "31 Jan 2027"]],
          },
        },
        {
          type: "BUTTONS",
          buttons: [
            {
              type: "URL",
              text: "Unsubscribe",
              url: `${baseHttpsUrl}/unsubscribe/{{1}}`,
              example: [`${baseHttpsUrl}/unsubscribe/sample-random-id`],
            },
          ],
        },
      ],
    },
  ];
}

export async function fetchWabaTemplatesMap(
  version: string,
  wabaId: string,
  accessToken: string,
  fetchFn: typeof fetch,
  existingTemplatesStatus?: Record<string, WhatsappTemplateStatusInfo> | null
): Promise<{
  templatesStatus: Record<string, WhatsappTemplateStatusInfo>;
  metaIdsByKey: Record<string, string>;
}> {
  const res = await fetchFn(
    `https://graph.facebook.com/${version}/${encodeURIComponent(wabaId)}/message_templates?fields=id,name,status,category,language,rejected_reason&limit=100`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );
  const raw = await res.text();
  let parsed: any = {};
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    parsed = {};
  }

  if (!res.ok || parsed?.error) {
    throw new WhatsappConnectError(
      translateMetaGraphError(parsed?.error, res.status),
      400
    );
  }

  const byName = new Map<string, any>();
  for (const row of parsed?.data || []) {
    if (row?.name) {
      byName.set(String(row.name), row);
    }
  }

  const templatesStatus: Record<string, WhatsappTemplateStatusInfo> = {};
  const metaIdsByKey: Record<string, string> = {};

  for (const [key, tplName, cat] of [
    ["bill", QRDINE_BILL_TEMPLATE_NAME, "UTILITY"],
    ["promo", QRDINE_PROMO_TEMPLATE_NAME, "MARKETING"],
  ] as const) {
    const found = byName.get(tplName);
    if (found) {
      if (found.id) {
        metaIdsByKey[key] = String(found.id);
      }
      const status = String(found.status || "PENDING").toUpperCase();
      const rejectedReason = found.rejected_reason ? String(found.rejected_reason).trim() : "";
      templatesStatus[key] = {
        name: tplName,
        status,
        category: String(found.category || cat),
        language: String(found.language || "en"),
        error:
          status === "REJECTED"
            ? rejectedReason
              ? `Rejected by Meta (${rejectedReason})`
              : "Rejected by Meta. Check WhatsApp Manager or reconnect to resubmit."
            : null,
      };
    } else {
      const prev = existingTemplatesStatus?.[key];
      templatesStatus[key] = {
        name: tplName,
        status: prev?.error ? (prev.status === "ERROR" ? "ERROR" : "MISSING") : "MISSING",
        category: cat,
        language: "en",
        error: prev?.error ?? null,
      };
    }
  }

  return { templatesStatus, metaIdsByKey };
}

/**
 * Mode A One-Click Connect pipeline:
 * 1. Validate inputs + ensure Phone Number ID isn't owned by another hotel
 * 2. Validate Meta credentials & verify Phone Number ID belongs to WABA ID
 * 3. Encrypt token (never stored plaintext, never returned)
 * 4. Register number only if not already CONNECTED; if PIN already set (133005), ask owner cleanly
 * 5. Create Bill & Promo templates via Graph API if missing and record approval status
 */
export async function connectHotelWhatsappModeA(
  sb: any,
  input: {
    hotelId: string;
    accessToken?: string;
    phoneNumberId: string;
    wabaId: string;
    twoStepPin?: string;
  },
  deps?: WhatsappConnectDeps
) {
  const fetchFn = deps?.fetchImpl ?? fetch;
  const version = getMetaGraphApiVersion();

  const hotelId = String(input.hotelId || "").trim();
  const phoneNumberId = String(input.phoneNumberId || "").trim();
  const wabaId = String(input.wabaId || "").trim();
  const providedToken = String(input.accessToken || "").trim();
  const providedPin = input.twoStepPin ? String(input.twoStepPin).trim() : "";

  if (!/^\d{5,30}$/.test(phoneNumberId)) {
    throw new WhatsappConnectError("Please enter a valid numeric Meta Phone Number ID.", 400);
  }
  if (!/^\d{5,30}$/.test(wabaId)) {
    throw new WhatsappConnectError("Please enter a valid numeric WhatsApp Business Account ID.", 400);
  }
  if (providedPin && !/^\d{6}$/.test(providedPin)) {
    throw new WhatsappConnectError("Your Two-Step Verification PIN must be exactly 6 digits.", 400);
  }

  const { data: hotel, error: hotelErr } = await sb
    .from("hotels")
    .select("*")
    .eq("id", hotelId)
    .single();

  if (hotelErr || !hotel) {
    throw new WhatsappConnectError("Restaurant not found.", 404);
  }

  // Enforce one hotel per Phone Number ID before calling Meta
  const { data: duplicateOwner } = await sb
    .from("hotels")
    .select("id")
    .eq("whatsapp_phone_number_id", phoneNumberId)
    .neq("id", hotelId)
    .maybeSingle();

  if (duplicateOwner) {
    throw new WhatsappConnectError(
      "This WhatsApp Phone Number ID is already connected to another restaurant on QR Dine Cloud.",
      409
    );
  }

  // Resolve plaintext token (new token entered OR existing encrypted token when retrying with PIN)
  let plainToken = providedToken;
  let encryptedToken = hotel.whatsapp_access_token_enc || "";

  if (plainToken) {
    try {
      encryptedToken = encryptWhatsappSecret(plainToken);
    } catch (encErr) {
      throw new WhatsappConnectError(
        "Server encryption secret (WHATSAPP_KEY_ENCRYPTION_SECRET) is not configured.",
        500
      );
    }
  } else if (encryptedToken) {
    try {
      plainToken = decryptWhatsappSecret(encryptedToken);
    } catch {
      throw new WhatsappConnectError(
        "Please paste your Meta Access Token to reconnect.",
        400
      );
    }
  } else {
    throw new WhatsappConnectError("Please enter your Meta Access Token.", 400);
  }

  // Step 1: Verify Phone Number ID & WABA Phone Numbers ownership in parallel
  const [phoneRes, wabaPhonesRes] = await Promise.all([
    fetchFn(
      `https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}?fields=id,verified_name,display_phone_number,code_verification_status,quality_rating,name_status,status`,
      { method: "GET", headers: { Authorization: `Bearer ${plainToken}` } }
    ),
    fetchFn(
      `https://graph.facebook.com/${version}/${encodeURIComponent(wabaId)}/phone_numbers?fields=id,display_phone_number,verified_name`,
      { method: "GET", headers: { Authorization: `Bearer ${plainToken}` } }
    ),
  ]);

  const phoneRaw = await phoneRes.text();
  const wabaRaw = await wabaPhonesRes.text();
  let phoneData: any = {};
  let wabaData: any = {};
  try {
    phoneData = phoneRaw ? JSON.parse(phoneRaw) : {};
  } catch {
    phoneData = {};
  }
  try {
    wabaData = wabaRaw ? JSON.parse(wabaRaw) : {};
  } catch {
    wabaData = {};
  }

  if (!phoneRes.ok || phoneData?.error) {
    throw new WhatsappConnectError(translateMetaGraphError(phoneData?.error, phoneRes.status), 400);
  }
  if (!wabaPhonesRes.ok || wabaData?.error) {
    throw new WhatsappConnectError(translateMetaGraphError(wabaData?.error, wabaPhonesRes.status), 400);
  }

  const ownedPhones: any[] = Array.isArray(wabaData?.data) ? wabaData.data : [];
  const matchesWaba = ownedPhones.some((p) => String(p?.id || "") === phoneNumberId);
  if (!matchesWaba) {
    throw new WhatsappConnectError(
      "That Phone Number ID does not belong to this WhatsApp Business Account ID. Please double-check both IDs from Meta API Setup.",
      400
    );
  }

  if (String(phoneData?.name_status || "").toUpperCase() === "DECLINED") {
    throw new WhatsappConnectError(
      "Your WhatsApp display name was declined in Meta WhatsApp Manager. Update it in Meta before connecting.",
      400
    );
  }

  const displayPhone = phoneData?.display_phone_number
    ? String(phoneData.display_phone_number)
    : null;
  const verifiedName = phoneData?.verified_name ? String(phoneData.verified_name) : null;
  const qualityRating = phoneData?.quality_rating ? String(phoneData.quality_rating) : null;

  // Step 2: Register phone number ONLY if Meta does not report it CONNECTED already
  const isAlreadyConnected = String(phoneData?.status || "").toUpperCase() === "CONNECTED";
  let encryptedPinToSave: string | null = hotel.whatsapp_registration_pin_enc ?? null;
  let lastRegisteredAt: string | null = hotel.whatsapp_last_registered_at ?? null;

  if (!isAlreadyConnected) {
    let pinForRegister = providedPin;
    let isGeneratedPin = false;

    if (!pinForRegister && hotel.whatsapp_registration_pin_enc) {
      try {
        pinForRegister = decryptWhatsappSecret(hotel.whatsapp_registration_pin_enc);
      } catch {
        pinForRegister = "";
      }
    }

    if (!pinForRegister) {
      pinForRegister = String(randomInt(100000, 999999));
      isGeneratedPin = true;
    }

    const regRes = await fetchFn(
      `https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/register`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${plainToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          pin: pinForRegister,
        }),
      }
    );

    const regRaw = await regRes.text();
    let regData: any = {};
    try {
      regData = regRaw ? JSON.parse(regRaw) : {};
    } catch {
      regData = {};
    }

    lastRegisteredAt = new Date().toISOString();

    if (!regRes.ok || regData?.error) {
      const errCode = Number(regData?.error?.code || 0);
      const translated = translateMetaGraphError(regData?.error, regRes.status);

      if (errCode === 133005) {
        // Existing two-step PIN is already set in Meta! Save credentials cleanly as needs_pin,
        // DO NOT store the failed random PIN, and ask the owner for their existing 6-digit PIN.
        const { data: savedPinNeeded, error: pinSaveErr } = await sb
          .from("hotels")
          .update({
            whatsapp_provider_type: "custom",
            whatsapp_waba_id: wabaId,
            whatsapp_phone_number_id: phoneNumberId,
            whatsapp_access_token_enc: encryptedToken,
            whatsapp_registration_pin_enc: null,
            whatsapp_connection_status: "needs_pin",
            whatsapp_connection_error: translated,
            whatsapp_display_phone: displayPhone,
            whatsapp_verified_name: verifiedName,
            whatsapp_quality_rating: qualityRating,
            whatsapp_last_registered_at: lastRegisteredAt,
          })
          .eq("id", hotelId)
          .select("*")
          .single();

        if (pinSaveErr) {
          if (pinSaveErr.code === "23505") {
            throw new WhatsappConnectError(
              "This WhatsApp Phone Number ID is already connected to another restaurant.",
              409
            );
          }
          throw new WhatsappConnectError(pinSaveErr.message, 500);
        }

        const modeBAvailable = await isModeBPlatformReady(sb);
        return {
          ok: false,
          requiresPin: true,
          error: translated,
          whatsapp: sanitizeHotelWhatsappState(savedPinNeeded, modeBAvailable),
        };
      }

      // Other registration error (e.g., 133008 lockout or 133016 limit)
      await sb
        .from("hotels")
        .update({
          whatsapp_provider_type: "custom",
          whatsapp_waba_id: wabaId,
          whatsapp_phone_number_id: phoneNumberId,
          whatsapp_access_token_enc: encryptedToken,
          whatsapp_connection_status: "error",
          whatsapp_connection_error: translated,
          whatsapp_display_phone: displayPhone,
          whatsapp_verified_name: verifiedName,
          whatsapp_quality_rating: qualityRating,
          whatsapp_last_registered_at: lastRegisteredAt,
        })
        .eq("id", hotelId);

      throw new WhatsappConnectError(translated, 400, { connectionStatus: "error" });
    }

    // Registration succeeded -> encrypt & store PIN safely (whether owner-supplied or newly generated)
    encryptedPinToSave = encryptWhatsappSecret(pinForRegister);
    void isGeneratedPin;
  }

  // Step 3: Check & auto-create required templates in Meta WABA
  const initialTplRes = await fetchWabaTemplatesMap(
    version,
    wabaId,
    plainToken,
    fetchFn
  );
  let templatesStatus = initialTplRes.templatesStatus;
  const metaIdsByKey = initialTplRes.metaIdsByKey;
  const httpsBaseUrl = getTemplateBaseHttpsUrl(deps);

  if (!httpsBaseUrl) {
    for (const key of ["bill", "promo"] as const) {
      if (
        templatesStatus[key]?.status === "MISSING" ||
        templatesStatus[key]?.status === "REJECTED"
      ) {
        templatesStatus[key] = {
          ...templatesStatus[key],
          status: templatesStatus[key]?.status === "REJECTED" ? "REJECTED" : "ERROR",
          error:
            "Set a public HTTPS APP_URL (e.g. https://qr-dine-cloud.vercel.app) before creating button templates.",
        };
      }
    }
  } else {
    const definitions = buildRequiredTemplateDefinitions(httpsBaseUrl);
    let createdAny = false;
    const creationErrors: Record<string, string> = {};

    for (const def of definitions) {
      const existing = templatesStatus[def.key];
      if (existing && existing.status !== "MISSING" && existing.status !== "REJECTED") {
        continue;
      }

      const existingMetaId = metaIdsByKey[def.key];
      const endpoint =
        existing?.status === "REJECTED" && existingMetaId
          ? `https://graph.facebook.com/${version}/${encodeURIComponent(existingMetaId)}`
          : `https://graph.facebook.com/${version}/${encodeURIComponent(wabaId)}/message_templates`;
      const payload =
        existing?.status === "REJECTED" && existingMetaId
          ? { category: def.category, components: def.components }
          : {
              name: def.name,
              category: def.category,
              language: def.language,
              components: def.components,
            };

      const tplRes = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${plainToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      const tplRaw = await tplRes.text();
      let tplData: any = {};
      try {
        tplData = tplRaw ? JSON.parse(tplRaw) : {};
      } catch {
        tplData = {};
      }

      if (!tplRes.ok || tplData?.error) {
        creationErrors[def.key] = translateMetaGraphError(tplData?.error, tplRes.status);
      } else {
        createdAny = true;
      }
    }

    if (createdAny) {
      templatesStatus = (
        await fetchWabaTemplatesMap(version, wabaId, plainToken, fetchFn)
      ).templatesStatus;
    }
    for (const [k, msg] of Object.entries(creationErrors)) {
      if (!templatesStatus[k] || templatesStatus[k].status === "MISSING") {
        templatesStatus[k] = {
          name: k === "bill" ? QRDINE_BILL_TEMPLATE_NAME : QRDINE_PROMO_TEMPLATE_NAME,
          status: "ERROR",
          error: msg,
        };
      } else if (templatesStatus[k].status === "REJECTED") {
        templatesStatus[k] = {
          ...templatesStatus[k],
          error: msg,
        };
      }
    }
  }

  const hasTemplateErrors = Object.values(templatesStatus).some(
    (t) => !t || t.status === "ERROR" || t.status === "REJECTED" || t.status === "MISSING"
  );

  // Step 4: Persist verified Mode A connection cleanly
  const { data: updatedHotel, error: saveErr } = await sb
    .from("hotels")
    .update({
      whatsapp_provider_type: "custom",
      whatsapp_waba_id: wabaId,
      whatsapp_phone_number_id: phoneNumberId,
      whatsapp_access_token_enc: encryptedToken,
      whatsapp_registration_pin_enc: encryptedPinToSave,
      whatsapp_connection_status: "connected",
      whatsapp_connection_error: null,
      whatsapp_display_phone: displayPhone,
      whatsapp_verified_name: verifiedName,
      whatsapp_quality_rating: qualityRating,
      whatsapp_templates_status: templatesStatus,
      whatsapp_last_registered_at: lastRegisteredAt,
      whatsapp_connected_at: hotel.whatsapp_connected_at || new Date().toISOString(),
    })
    .eq("id", hotelId)
    .select("*")
    .single();

  if (saveErr || !updatedHotel) {
    if (saveErr?.code === "23505") {
      throw new WhatsappConnectError(
        "This WhatsApp Phone Number ID is already connected to another restaurant on QR Dine Cloud.",
        409
      );
    }
    throw new WhatsappConnectError(saveErr?.message || "Failed to save WhatsApp settings.", 500);
  }

  const modeBAvailable = await isModeBPlatformReady(sb);
  return {
    ok: true,
    requiresPin: false,
    hasTemplateErrors,
    whatsapp: sanitizeHotelWhatsappState(updatedHotel, modeBAvailable),
  };
}

/**
 * Syncs phone verification & template approval statuses from Meta for an existing connected hotel.
 */
export async function refreshHotelWhatsappStatus(
  sb: any,
  hotelId: string,
  deps?: WhatsappConnectDeps
) {
  const fetchFn = deps?.fetchImpl ?? fetch;
  const version = getMetaGraphApiVersion();

  const { data: hotel, error } = await sb
    .from("hotels")
    .select("*")
    .eq("id", hotelId)
    .single();

  if (error || !hotel) {
    throw new WhatsappConnectError("Restaurant not found.", 404);
  }

  if (!hotel.whatsapp_access_token_enc || !hotel.whatsapp_phone_number_id || !hotel.whatsapp_waba_id) {
    throw new WhatsappConnectError("WhatsApp is not configured yet for this restaurant.", 400);
  }

  let plainToken = "";
  try {
    plainToken = decryptWhatsappSecret(hotel.whatsapp_access_token_enc);
  } catch {
    throw new WhatsappConnectError("Could not decrypt stored WhatsApp token.", 500);
  }

  const phoneRes = await fetchFn(
    `https://graph.facebook.com/${version}/${encodeURIComponent(hotel.whatsapp_phone_number_id)}?fields=id,verified_name,display_phone_number,quality_rating,name_status,status`,
    { method: "GET", headers: { Authorization: `Bearer ${plainToken}` } }
  );
  const phoneRaw = await phoneRes.text();
  let phoneData: any = {};
  try {
    phoneData = phoneRaw ? JSON.parse(phoneRaw) : {};
  } catch {
    phoneData = {};
  }

  if (!phoneRes.ok || phoneData?.error) {
    const errMsg = translateMetaGraphError(phoneData?.error, phoneRes.status);
    await sb
      .from("hotels")
      .update({
        whatsapp_connection_status: "error",
        whatsapp_connection_error: errMsg,
      })
      .eq("id", hotelId);
    throw new WhatsappConnectError(errMsg, 400);
  }

  const { templatesStatus } = await fetchWabaTemplatesMap(
    version,
    hotel.whatsapp_waba_id,
    plainToken,
    fetchFn,
    hotel.whatsapp_templates_status
  );

  const { data: updated, error: upErr } = await sb
    .from("hotels")
    .update({
      whatsapp_display_phone: phoneData?.display_phone_number ?? hotel.whatsapp_display_phone,
      whatsapp_verified_name: phoneData?.verified_name ?? hotel.whatsapp_verified_name,
      whatsapp_quality_rating: phoneData?.quality_rating ?? hotel.whatsapp_quality_rating,
      whatsapp_templates_status: templatesStatus,
      whatsapp_connection_error: null,
    })
    .eq("id", hotelId)
    .select("*")
    .single();

  if (upErr || !updated) {
    throw new WhatsappConnectError(upErr?.message || "Failed to refresh WhatsApp status.", 500);
  }

  const modeBAvailable = await isModeBPlatformReady(sb);
  return sanitizeHotelWhatsappState(updated, modeBAvailable);
}

/**
 * Sends a test message through this hotel's Mode A WhatsApp account.
 * Uses `qrdine_bill_receipt_v1` if APPROVED, otherwise Meta's pre-approved `hello_world` (`en_US`).
 * Mode A has no webhooks — returns `"accepted"` (never `"delivered"`).
 */
export async function sendHotelWhatsappTestMessage(
  sb: any,
  input: { hotelId: string; toPhone: string },
  deps?: WhatsappConnectDeps
) {
  const { data: hotel, error } = await sb
    .from("hotels")
    .select("*")
    .eq("id", input.hotelId)
    .single();

  if (error || !hotel) {
    throw new WhatsappConnectError("Restaurant not found.", 404);
  }

  if (hotel.whatsapp_paused) {
    throw new WhatsappConnectError("Resume WhatsApp before sending a test message.", 400);
  }

  if (hotel.whatsapp_provider_type !== "custom" || hotel.whatsapp_connection_status !== "connected") {
    throw new WhatsappConnectError(
      "Connect My Own WhatsApp before sending a test message.",
      400
    );
  }

  let billTplStatus = hotel.whatsapp_templates_status?.bill?.status;

  // If the cached bill template is not yet APPROVED, check Meta live right now
  // so newly approved templates work immediately without clicking Refresh Status first.
  if (billTplStatus !== "APPROVED" && hotel.whatsapp_waba_id && hotel.whatsapp_access_token_enc) {
    let plainToken = "";
    try {
      plainToken = decryptWhatsappSecret(hotel.whatsapp_access_token_enc);
    } catch {
      plainToken = "";
    }

    if (plainToken) {
      try {
        const refreshed = await fetchWabaTemplatesMap(
          getMetaGraphApiVersion(),
          hotel.whatsapp_waba_id,
          plainToken,
          deps?.fetchImpl ?? fetch,
          hotel.whatsapp_templates_status
        );
        billTplStatus = refreshed.templatesStatus?.bill?.status;
        await sb
          .from("hotels")
          .update({
            whatsapp_templates_status: refreshed.templatesStatus,
            whatsapp_connection_error: null,
          })
          .eq("id", hotel.id);
      } catch (refreshErr) {
        if (refreshErr instanceof WhatsappConnectError) {
          await sb
            .from("hotels")
            .update({
              whatsapp_connection_status: "error",
              whatsapp_connection_error: refreshErr.message,
            })
            .eq("id", hotel.id);
          throw refreshErr;
        }
      }
    }
  }

  const useBillTemplate = billTplStatus === "APPROVED";

  const sendRes = await sendWhatsappTemplateMessage(
    useBillTemplate
      ? {
          phoneNumber: input.toPhone,
          templateName: QRDINE_BILL_TEMPLATE_NAME,
          languageCode: hotel.whatsapp_templates_status?.bill?.language || "en",
          bodyValues: [hotel.name, "#TEST-101", "Rs. 420.00"],
          buttonUrlSuffix: "00000000-0000-0000-0000-000000000001",
          hotel,
          hotelId: hotel.id,
          hotelNameSnapshot: hotel.name,
          isBill: false,
          messageCategory: "test",
        }
      : {
          phoneNumber: input.toPhone,
          templateName: "hello_world",
          languageCode: "en_US",
          bodyValues: [],
          hotel,
          hotelId: hotel.id,
          hotelNameSnapshot: hotel.name,
          isBill: false,
          messageCategory: "test",
        },
    { sb, fetchImpl: deps?.fetchImpl, appUrl: deps?.appUrl, isProduction: true }
  );

  let note = sendRes.error || "Failed to send test message.";
  if (sendRes.ok) {
    if (useBillTemplate) {
      note =
        "Sent your Bill Receipt template (qrdine_bill_receipt_v1) — accepted by Meta (My Own WhatsApp shows Meta acceptance, not delivery receipts).";
    } else if (billTplStatus === "REJECTED") {
      note =
        "Sent Meta's hello_world sample because Bill Receipt was REJECTED by Meta — check the template error above and click Reconnect & Sync Templates.";
    } else {
      note = `Sent Meta's hello_world sample because Bill Receipt (qrdine_bill_receipt_v1) is ${
        billTplStatus || "PENDING"
      } approval in Meta (review can take up to 24h). It will switch to Bill Receipt automatically once Meta approves it.`;
    }
  }

  return {
    ...sendRes,
    billTemplateStatus: billTplStatus || "MISSING",
    usedTemplate: useBillTemplate ? QRDINE_BILL_TEMPLATE_NAME : "hello_world",
    note,
  };
}

export async function updateHotelWhatsappSettings(
  sb: any,
  input: {
    hotelId: string;
    providerType?: "platform" | "custom";
    billEnabled?: boolean;
    promotionsEnabled?: boolean;
    paused?: boolean;
  }
) {
  const { data: hotel, error } = await sb
    .from("hotels")
    .select("*")
    .eq("id", input.hotelId)
    .single();

  if (error || !hotel) {
    throw new WhatsappConnectError("Restaurant not found.", 404);
  }

  const modeBAvailable = await isModeBPlatformReady(sb);
  const updates: Record<string, any> = {};

  if (input.providerType !== undefined) {
    if (input.providerType === "platform" && !modeBAvailable) {
      throw new WhatsappConnectError(
        "QR Dine WhatsApp is coming soon. Please use My own WhatsApp for now.",
        400
      );
    }
    if (input.providerType === "custom" || input.providerType === "platform") {
      updates.whatsapp_provider_type = input.providerType;
    }
  }

  if (input.billEnabled !== undefined) {
    updates.whatsapp_bill_enabled = Boolean(input.billEnabled);
  }

  if (input.promotionsEnabled !== undefined) {
    updates.whatsapp_promotions_enabled = Boolean(input.promotionsEnabled);
  }

  if (input.paused !== undefined) {
    updates.whatsapp_paused = Boolean(input.paused);
  }

  if (Object.keys(updates).length === 0) {
    return sanitizeHotelWhatsappState(hotel, modeBAvailable);
  }

  const { data: updated, error: upErr } = await sb
    .from("hotels")
    .update(updates)
    .eq("id", input.hotelId)
    .select("*")
    .single();

  if (upErr || !updated) {
    throw new WhatsappConnectError(upErr?.message || "Failed to update WhatsApp settings.", 500);
  }

  return sanitizeHotelWhatsappState(updated, modeBAvailable);
}
