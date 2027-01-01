import { randomBytes } from "crypto";
import type { Hotel } from "./types";
import { createAdminClient } from "./supabase/admin";
import { decryptWhatsappSecret, encryptWhatsappSecret } from "./whatsapp-crypto";
import { normalizePhone, normalizePhoneE164 } from "./phone";
import { resolveDecryptedPhone, tryProtectPhoneForCheckout } from "./phone-crypto";
import {
  QRDINE_PROMO_TEMPLATE_NAME,
  WhatsappConnectError,
  fetchWabaTemplatesMap,
} from "./whatsapp-connect";
import { getMetaGraphApiVersion, sanitizeWhatsappError } from "./whatsapp-service";
import {
  dispatchMetaTemplateForOutbox,
  triggerWhatsappWorkerAsync,
  type OutboxDispatchOutcome,
  type WhatsappOutboxDeps,
  type WhatsappOutboxRow,
} from "./whatsapp-outbox";

export type PromotionAudience = "all_opted_in" | "repeat_2_plus" | "inactive_30_days";

export function isValidIsoDateString(val: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const d = new Date(`${val}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === val;
}

export function formatPromoDateForTemplate(isoDate: string): string {
  if (!isValidIsoDateString(isoDate)) return isoDate;
  const d = new Date(`${isoDate}T00:00:00+05:30`);
  return d.toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function getIstParts(date: Date) {
  // IST is permanently UTC+05:30 (19_800_000 ms), zero DST transitions.
  const istMs = date.getTime() + 19_800_000;
  const d = new Date(istMs);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(), // 0-indexed
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
  };
}

/**
 * Returns true strictly during 10:00:00 .. 19:59:59 Asia/Kolkata (10:00-20:00 IST).
 */
export function isWithinIstPromoWindow(date: Date = new Date()): boolean {
  const { hour } = getIstParts(date);
  return hour >= 10 && hour < 20;
}

/**
 * If `date` is within 10:00-20:00 IST, returns `date`.
 * Otherwise schedules cleanly at the next 10:00:00 IST (same IST day if < 10:00, next IST day if >= 20:00).
 */
export function clampToNextIstPromoWindow(date: Date = new Date()): Date {
  const { year, month, day, hour } = getIstParts(date);
  if (hour >= 10 && hour < 20) {
    return new Date(date.getTime());
  }
  const dayOffset = hour >= 20 ? 1 : 0;
  // 10:00:00 IST == 04:30:00 UTC on the same IST calendar date
  return new Date(Date.UTC(year, month, day + dayOffset, 4, 30, 0, 0));
}

export async function isPromotionsFeatureEnabled(sb: any): Promise<boolean> {
  if (process.env.WHATSAPP_PROMOTIONS_ENABLED === "false") {
    return false;
  }
  const { data } = await sb
    .from("platform_settings")
    .select("whatsapp_promotions_feature_enabled")
    .eq("id", "00000000-0000-0000-0000-000000000001")
    .maybeSingle();

  if (data && typeof data.whatsapp_promotions_feature_enabled === "boolean") {
    return data.whatsapp_promotions_feature_enabled;
  }
  return process.env.WHATSAPP_PROMOTIONS_ENABLED === "true";
}

export function generateUnsubscribeToken(): string {
  return randomBytes(24).toString("base64url");
}

export async function getOrCreateUnsubscribeLink(
  sb: any,
  input: { hotelId: string; hotelName: string; normalizedPhone: string }
): Promise<{ id: string; token: string }> {
  const protectedPhone = tryProtectPhoneForCheckout(input.normalizedPhone);
  let existing: { id: string; token: string } | null = null;

  if (protectedPhone.ok) {
    const res = await sb
      .from("whatsapp_unsubscribe_links")
      .select("id, token")
      .eq("scope", "hotel")
      .eq("hotel_id", input.hotelId)
      .eq("phone_hash", protectedPhone.phoneHash)
      .maybeSingle();
    existing = res.data;
  }
  if (!existing) {
    const res = await sb
      .from("whatsapp_unsubscribe_links")
      .select("id, token")
      .eq("hotel_id", input.hotelId)
      .eq("normalized_phone", input.normalizedPhone)
      .maybeSingle();
    existing = res.data;
  }

  if (existing) {
    return { id: existing.id, token: existing.token };
  }

  const token = generateUnsubscribeToken();
  const { data: inserted, error } = await sb
    .from("whatsapp_unsubscribe_links")
    .insert({
      token,
      scope: "hotel",
      hotel_id: input.hotelId,
      hotel_name_snapshot: input.hotelName,
      normalized_phone: input.normalizedPhone,
      ...(protectedPhone.ok
        ? {
            phone_enc: protectedPhone.phoneEnc,
            phone_hash: protectedPhone.phoneHash,
            phone_last4: protectedPhone.phoneLast4,
          }
        : {}),
    })
    .select("id, token")
    .maybeSingle();

  if (error || !inserted) {
    // Handle concurrent insert race cleanly
    const { data: retry } = await sb
      .from("whatsapp_unsubscribe_links")
      .select("id, token")
      .eq("hotel_id", input.hotelId)
      .eq("normalized_phone", input.normalizedPhone)
      .single();
    if (!retry) throw new Error(error?.message || "Failed to generate unsubscribe link");
    return { id: retry.id, token: retry.token };
  }

  return { id: inserted.id, token: inserted.token };
}

export async function getPromotionAudienceSnapshot(
  sb: any,
  hotelId: string,
  audience: PromotionAudience,
  now: Date = new Date()
) {
  const { data: customers, error } = await sb
    .from("customers")
    .select("id, phone, phone_enc, phone_hash, name, total_visits, last_visit_date, whatsapp_opt_in, whatsapp_opt_out")
    .eq("hotel_id", hotelId)
    .is("deleted_at", null)
    .eq("whatsapp_opt_in", true)
    .eq("whatsapp_opt_out", false);

  if (error) throw new Error(error.message);

  // Exclude permanently tombstoned hashes (hotel opt-out or global erasure)
  const tombstonedHashes = new Set<string>();
  const { data: tombstones } = await sb
    .from("customer_opt_out_tombstones")
    .select("phone_hash, scope, hotel_id")
    .in("scope", ["hotel", "global_erasure"]);

  for (const t of tombstones || []) {
    if (t.scope === "global_erasure" || (t.scope === "hotel" && t.hotel_id === hotelId)) {
      if (t.phone_hash) tombstonedHashes.add(String(t.phone_hash));
    }
  }

  const thirtyDaysAgoMs = now.getTime() - 30 * 24 * 60 * 60 * 1000;
  const sevenDaysAgoIso = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const resolvedCustomers: Array<{
    id: string;
    normalizedPhone: string;
    phoneHash: string | null;
    name: string | null;
    total_visits: number;
    last_visit_date: string | null;
  }> = [];

  for (const c of customers || []) {
    let e164: string | null = null;
    try {
      e164 = resolveDecryptedPhone(c.phone_enc, c.phone);
    } catch {
      e164 = normalizePhoneE164(c.phone);
    }
    if (!e164) continue;

    const protectedRes = tryProtectPhoneForCheckout(e164);
    const hash = c.phone_hash || (protectedRes.ok ? protectedRes.phoneHash : null);
    if (hash && tombstonedHashes.has(hash)) continue;

    resolvedCustomers.push({
      id: c.id,
      normalizedPhone: e164,
      phoneHash: hash,
      name: c.name ?? null,
      total_visits: Number(c.total_visits || 0),
      last_visit_date: c.last_visit_date ?? null,
    });
  }

  const matching = resolvedCustomers.filter((c) => {
    if (audience === "repeat_2_plus") {
      return c.total_visits >= 2;
    }
    if (audience === "inactive_30_days") {
      if (!c.last_visit_date) return true;
      return new Date(c.last_visit_date).getTime() <= thirtyDaysAgoMs;
    }
    return true;
  });

  // Check rolling 7-day promotion count per phone_hash or normalized phone
  const { data: recentSent } = await sb
    .from("whatsapp_promotion_recipients")
    .select("normalized_phone, phone_hash")
    .eq("hotel_id", hotelId)
    .in("status", ["queued", "accepted"])
    .gte("sent_at", sevenDaysAgoIso);

  const countByKey = new Map<string, number>();
  for (const row of recentSent || []) {
    const k = String(row.phone_hash || row.normalized_phone || "");
    if (k) countByKey.set(k, (countByKey.get(k) || 0) + 1);
  }

  const eligible: Array<{
    id: string;
    normalizedPhone: string;
    phoneHash: string | null;
    name: string | null;
  }> = [];
  let weeklyCappedCount = 0;

  for (const c of matching) {
    const count =
      (c.phoneHash ? countByKey.get(c.phoneHash) : undefined) ??
      countByKey.get(c.normalizedPhone) ??
      0;
    if (count >= 2) {
      weeklyCappedCount++;
      continue;
    }
    eligible.push({
      id: c.id,
      normalizedPhone: c.normalizedPhone,
      phoneHash: c.phoneHash,
      name: c.name,
    });
  }

  return {
    totalOptedIn: resolvedCustomers.length,
    audienceMatched: matching.length,
    weeklyCappedCount,
    eligibleCount: eligible.length,
    eligible,
  };
}

export async function createWhatsappPromotionCampaign(
  sb: any,
  input: {
    hotelId: string;
    title: string;
    couponCode: string;
    validUntil: string;
    audience: PromotionAudience;
    scheduledFor?: string | null;
    createdBy?: string | null;
  },
  deps?: WhatsappOutboxDeps & { nowDate?: () => Date }
) {
  const nowDate = deps?.nowDate ? deps.nowDate() : new Date();
  const featureOn = await isPromotionsFeatureEnabled(sb);
  if (!featureOn) {
    throw new WhatsappConnectError("Promotions feature is currently turned off.", 403);
  }

  const { data: hotel, error: hotelErr } = await sb
    .from("hotels")
    .select("*")
    .eq("id", input.hotelId)
    .single();

  if (hotelErr || !hotel) {
    throw new WhatsappConnectError("Restaurant not found.", 404);
  }

  if (!hotel.whatsapp_promotions_enabled) {
    throw new WhatsappConnectError("Turn on WhatsApp Promotions for this restaurant first.", 403);
  }

  if (hotel.whatsapp_provider_type !== "custom" || hotel.whatsapp_connection_status !== "connected") {
    throw new WhatsappConnectError(
      "Connect My Own WhatsApp before sending promotional campaigns.",
      400
    );
  }

  const validUntil = String(input.validUntil || "").trim();
  if (!isValidIsoDateString(validUntil)) {
    throw new WhatsappConnectError("validUntil must be a valid YYYY-MM-DD date.", 400);
  }

  const title = String(input.title || "").trim();
  const couponCode = String(input.couponCode || "").trim();
  if (!title || !couponCode) {
    throw new WhatsappConnectError("Offer title and coupon code are required.", 400);
  }

  const requestedDate = input.scheduledFor ? new Date(input.scheduledFor) : nowDate;
  if (Number.isNaN(requestedDate.getTime())) {
    throw new WhatsappConnectError("Invalid scheduled time.", 400);
  }
  const scheduledWindow = clampToNextIstPromoWindow(
    requestedDate.getTime() < nowDate.getTime() ? nowDate : requestedDate
  );

  const audienceSnap = await getPromotionAudienceSnapshot(
    sb,
    input.hotelId,
    input.audience,
    nowDate
  );

  const { data: promo, error: promoErr } = await sb
    .from("whatsapp_promotions")
    .insert({
      hotel_id: hotel.id,
      hotel_name_snapshot: hotel.name,
      title,
      coupon_code: couponCode,
      valid_until: validUntil,
      audience: input.audience,
      status: audienceSnap.eligibleCount === 0 ? "completed" : "scheduled",
      scheduled_for: scheduledWindow.toISOString(),
      total_eligible: audienceSnap.eligibleCount,
      total_queued: audienceSnap.eligibleCount,
      created_by: input.createdBy ?? null,
    })
    .select("*")
    .single();

  if (promoErr || !promo) {
    throw new Error(promoErr?.message || "Failed to create promotion campaign");
  }

  let queuedCount = 0;
  for (const recipient of audienceSnap.eligible) {
    const link = await getOrCreateUnsubscribeLink(sb, {
      hotelId: hotel.id,
      hotelName: hotel.name,
      normalizedPhone: recipient.normalizedPhone,
    });

    const { data: recRow, error: recErr } = await sb
      .from("whatsapp_promotion_recipients")
      .insert({
        promotion_id: promo.id,
        hotel_id: hotel.id,
        customer_id: recipient.id,
        normalized_phone: recipient.normalizedPhone,
        phone_hash: recipient.phoneHash,
        customer_name: recipient.name,
        unsubscribe_link_id: link.id,
        status: "pending",
      })
      .select("id")
      .maybeSingle();

    if (recErr || !recRow) continue;

    let encryptedPhone: string | null = null;
    try {
      encryptedPhone = encryptWhatsappSecret(recipient.normalizedPhone);
    } catch {
      encryptedPhone = null;
    }

    const { data: outboxRow } = await sb
      .from("whatsapp_outbox")
      .insert({
        hotel_id: hotel.id,
        hotel_name_snapshot: hotel.name,
        session_id: null,
        idempotency_key: `promo:${recRow.id}`,
        job_type: "promotion",
        status: "pending",
        recipient_phone_enc: encryptedPhone,
        next_run_at: scheduledWindow.toISOString(),
        payload: {
          promotionId: promo.id,
          recipientId: recRow.id,
          customerName: recipient.name || "Guest",
          title,
          couponCode,
          validUntil,
          unsubscribeToken: link.token,
        },
      })
      .select("id")
      .maybeSingle();

    if (outboxRow?.id) {
      await sb
        .from("whatsapp_promotion_recipients")
        .update({ outbox_id: outboxRow.id, updated_at: new Date().toISOString() })
        .eq("id", recRow.id);
      queuedCount++;
    }
  }

  if (queuedCount > 0 && scheduledWindow.getTime() <= nowDate.getTime()) {
    triggerWhatsappWorkerAsync(deps);
  }

  return {
    promotion: promo,
    queuedCount,
    weeklyCappedCount: audienceSnap.weeklyCappedCount,
    scheduledFor: scheduledWindow.toISOString(),
    deferredOutsideIst: scheduledWindow.getTime() > requestedDate.getTime(),
  };
}

/**
 * Worker handler for `job_type === 'promotion'`.
 * Enforces feature flags, atomic weekly cap (<=2/7d), opt-out check, 10:00-20:00 IST rescheduling,
 * Mode A template approval check, and random-ID unsubscribe URL suffix.
 */
export async function processPromotionOutboxJob(
  sb: any,
  job: WhatsappOutboxRow,
  deps?: WhatsappOutboxDeps
): Promise<OutboxDispatchOutcome> {
  const recipientId = String(job.payload?.recipientId || "").trim();
  if (!job.hotel_id || !recipientId) {
    await sb
      .from("whatsapp_outbox")
      .update({
        status: "skipped",
        locked_at: null,
        last_error: "Missing hotel_id or recipientId on promotion job",
        updated_at: new Date().toISOString(),
      })
      .eq("id", job.id);
    return { status: "skipped" };
  }

  const featureOn = await isPromotionsFeatureEnabled(sb);
  if (!featureOn) {
    await sb
      .from("whatsapp_outbox")
      .update({
        status: "skipped",
        locked_at: null,
        last_error: "Promotions feature flag is disabled",
        updated_at: new Date().toISOString(),
      })
      .eq("id", job.id);
    return { status: "skipped" };
  }

  // Atomic DB check: IST 10:00-20:00 (reschedules pending, never skips!), opt-out/opt-in, and max 2/week
  const { data: slotRes, error: slotErr } = await sb.rpc("claim_promotion_weekly_slot", {
    p_recipient_id: recipientId,
  });

  if (slotErr) {
    throw new Error(slotErr.message || "Failed to claim promotion slot");
  }

  const slot = Array.isArray(slotRes) ? slotRes[0] : slotRes;
  if (!slot?.allowed) {
    if (slot?.skip_reason === "rescheduled_quiet_hours") {
      // Recipient stays 'pending' and outbox next_run_at moved to next 10:00 IST
      return { status: "rescheduled", error: "Deferred to 10:00 IST" };
    }
    await sb
      .from("whatsapp_outbox")
      .update({
        status: "skipped",
        locked_at: null,
        last_error: slot?.skip_reason || "Promotion ineligible",
        updated_at: new Date().toISOString(),
      })
      .eq("id", job.id);
    return { status: "skipped", error: slot?.skip_reason };
  }

  const { data: hotel } = await sb
    .from("hotels")
    .select("*")
    .eq("id", job.hotel_id)
    .maybeSingle();

  if (
    !hotel ||
    !hotel.whatsapp_promotions_enabled ||
    hotel.whatsapp_paused ||
    hotel.whatsapp_provider_type !== "custom" ||
    hotel.whatsapp_connection_status !== "connected" ||
    !hotel.whatsapp_waba_id ||
    !hotel.whatsapp_phone_number_id ||
    !hotel.whatsapp_access_token_enc
  ) {
    await sb
      .from("whatsapp_promotion_recipients")
      .update({
        status: "failed",
        skip_reason: "Hotel WhatsApp/Promotions unavailable",
        updated_at: new Date().toISOString(),
      })
      .eq("id", recipientId);
    await sb
      .from("whatsapp_outbox")
      .update({
        status: "skipped",
        locked_at: null,
        last_error: "Hotel WhatsApp or Promotions disabled/disconnected",
        updated_at: new Date().toISOString(),
      })
      .eq("id", job.id);
    return { status: "skipped" };
  }

  let plainToken = "";
  try {
    plainToken = decryptWhatsappSecret(hotel.whatsapp_access_token_enc);
  } catch {
    return { status: "failed", error: "Could not decrypt token" };
  }

  let promoStatus = hotel.whatsapp_templates_status?.promo?.status;
  let promoLang = hotel.whatsapp_templates_status?.promo?.language || "en";

  if (promoStatus !== "APPROVED") {
    try {
      const liveCheck = await fetchWabaTemplatesMap(
        getMetaGraphApiVersion(),
        hotel.whatsapp_waba_id,
        plainToken,
        deps?.fetchImpl ?? fetch,
        hotel.whatsapp_templates_status
      );
      await sb
        .from("hotels")
        .update({ whatsapp_templates_status: liveCheck.templatesStatus })
        .eq("id", hotel.id);
      promoStatus = liveCheck.templatesStatus?.promo?.status;
      promoLang = liveCheck.templatesStatus?.promo?.language || promoLang;
    } catch (err) {
      const msg = sanitizeWhatsappError(err);
      await sb
        .from("whatsapp_promotion_recipients")
        .update({ status: "failed", skip_reason: msg, updated_at: new Date().toISOString() })
        .eq("id", recipientId);
      await sb
        .from("whatsapp_outbox")
        .update({ status: "failed", locked_at: null, last_error: msg, updated_at: new Date().toISOString() })
        .eq("id", job.id);
      return { status: "failed", error: msg };
    }
  }

  if (promoStatus !== "APPROVED") {
    const msg = `Promotional Offer template (${QRDINE_PROMO_TEMPLATE_NAME}) is ${
      promoStatus || "MISSING"
    } in Meta; skipped without fallback.`;
    await sb
      .from("whatsapp_promotion_recipients")
      .update({ status: "failed", skip_reason: msg, updated_at: new Date().toISOString() })
      .eq("id", recipientId);
    await sb
      .from("whatsapp_outbox")
      .update({ status: "skipped", locked_at: null, last_error: msg, updated_at: new Date().toISOString() })
      .eq("id", job.id);
    return { status: "skipped", error: msg };
  }

  let rawPhone = "";
  if (job.recipient_phone_enc) {
    try {
      rawPhone = decryptWhatsappSecret(job.recipient_phone_enc);
    } catch {
      rawPhone = "";
    }
  }
  if (!rawPhone) {
    const { data: rec } = await sb
      .from("whatsapp_promotion_recipients")
      .select("normalized_phone")
      .eq("id", recipientId)
      .maybeSingle();
    rawPhone = rec?.normalized_phone || "";
  }

  const phone = normalizePhone(rawPhone);
  if (!phone.valid) {
    await sb
      .from("whatsapp_outbox")
      .update({ status: "skipped", locked_at: null, last_error: "Invalid recipient phone", updated_at: new Date().toISOString() })
      .eq("id", job.id);
    return { status: "skipped" };
  }

  const formattedDate = formatPromoDateForTemplate(String(job.payload?.validUntil || ""));

  return dispatchMetaTemplateForOutbox(
    sb,
    {
      job,
      hotel: hotel as Hotel,
      accessToken: plainToken,
      phoneNumberId: hotel.whatsapp_phone_number_id,
      metaDigits: phone.metaDigits,
      templateName: QRDINE_PROMO_TEMPLATE_NAME,
      languageCode: promoLang,
      bodyValues: [
        String(job.payload?.customerName || "Guest"),
        hotel.name,
        String(job.payload?.title || "Special Offer"),
        String(job.payload?.couponCode || "SAVE"),
        formattedDate,
      ],
      buttonUrlSuffix: String(job.payload?.unsubscribeToken || ""),
      messageCategory: "promotion",
      providerType: "custom",
      markPromotionState: async (status, err) => {
        await sb
          .from("whatsapp_promotion_recipients")
          .update({
            status,
            ...(err ? { skip_reason: err } : {}),
            updated_at: new Date().toISOString(),
          })
          .eq("id", recipientId);
      },
    },
    deps
  );
}
