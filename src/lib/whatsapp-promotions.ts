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
import {
  fetchCustomTemplateByNameFromMeta,
  getTodayIstDateIso,
  type CustomOfferTemplateRow,
} from "./custom-offer-templates";
import { getMetaGraphApiVersion, sanitizeWhatsappError } from "./whatsapp-service";
import { isPlanFeatureEnabled, requirePlanFeature } from "./plan-enforcement";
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
    title?: string;
    couponCode?: string | null;
    validUntil?: string;
    customTemplateId?: string | null;
    audience: PromotionAudience;
    scheduledFor?: string | null;
    createdBy?: string | null;
    idempotencyKey?: string | null;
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

  await requirePlanFeature(sb, input.hotelId, "whatsapp_offers", { hotel });

  if (!hotel.whatsapp_promotions_enabled) {
    throw new WhatsappConnectError("Turn on WhatsApp Promotions for this restaurant first.", 403);
  }

  if (hotel.whatsapp_provider_type !== "custom" || hotel.whatsapp_connection_status !== "connected") {
    throw new WhatsappConnectError(
      "Connect My Own WhatsApp before sending promotional campaigns.",
      400
    );
  }

  let customTemplate: CustomOfferTemplateRow | null = null;
  const customTemplateId = input.customTemplateId ? String(input.customTemplateId).trim() : "";

  if (customTemplateId) {
    const { data: tplRow } = await sb
      .from("whatsapp_custom_offer_templates")
      .select("*")
      .eq("id", customTemplateId)
      .eq("hotel_id", hotel.id)
      .maybeSingle();

    if (!tplRow) {
      throw new WhatsappConnectError("Custom offer template not found.", 404);
    }
    if (String(tplRow.meta_waba_id) !== String(hotel.whatsapp_waba_id || "")) {
      throw new WhatsappConnectError(
        "Custom offer template belongs to a different WhatsApp Business Account than your connected number.",
        400
      );
    }
    if (tplRow.meta_status !== "APPROVED") {
      throw new WhatsappConnectError(
        `Custom offer template status is ${tplRow.meta_status}. Only APPROVED templates can be sent.`,
        400
      );
    }
    customTemplate = tplRow as CustomOfferTemplateRow;
  }

  const validUntil = customTemplate
    ? String(customTemplate.valid_until || "").trim()
    : String(input.validUntil || "").trim();

  if (!isValidIsoDateString(validUntil)) {
    throw new WhatsappConnectError("validUntil must be a valid YYYY-MM-DD date.", 400);
  }

  const todayIst = getTodayIstDateIso(nowDate);
  if (validUntil < todayIst) {
    throw new WhatsappConnectError(
      "Cannot send an expired offer (expiry date has passed in IST).",
      400
    );
  }

  const title = customTemplate ? customTemplate.title : String(input.title || "").trim();
  const discountText = customTemplate ? customTemplate.discount_text : null;
  const couponCode = customTemplate
    ? customTemplate.coupon_code
    : String(input.couponCode || "").trim();

  if (!title || (!customTemplate && !couponCode)) {
    throw new WhatsappConnectError("Offer title and coupon code are required.", 400);
  }

  const requestedDate = input.scheduledFor ? new Date(input.scheduledFor) : nowDate;
  if (Number.isNaN(requestedDate.getTime())) {
    throw new WhatsappConnectError("Invalid scheduled time.", 400);
  }
  const scheduledWindow = clampToNextIstPromoWindow(
    requestedDate.getTime() < nowDate.getTime() ? nowDate : requestedDate
  );

  const scheduledIstDate = getTodayIstDateIso(scheduledWindow);
  if (scheduledIstDate > validUntil) {
    throw new WhatsappConnectError(
      "This offer expires before the next 10:00 IST delivery window. Extend the expiry date first.",
      400
    );
  }

  const cleanIdempotencyKey =
    typeof input.idempotencyKey === "string" && input.idempotencyKey.trim()
      ? input.idempotencyKey.trim().slice(0, 128)
      : null;

  if (cleanIdempotencyKey) {
    const { data: existingPromo } = await sb
      .from("whatsapp_promotions")
      .select("*")
      .eq("hotel_id", hotel.id)
      .eq("idempotency_key", cleanIdempotencyKey)
      .maybeSingle();

    if (existingPromo) {
      return {
        promotion: existingPromo,
        queuedCount: Number(existingPromo.total_queued || 0),
        weeklyCappedCount: 0,
        scheduledFor: existingPromo.scheduled_for,
        deferredOutsideIst: false,
        deduplicated: true,
      };
    }
  }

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
      coupon_code: couponCode || null,
      discount_text: discountText,
      custom_template_id: customTemplate?.id ?? null,
      meta_template_name: customTemplate?.meta_template_name ?? QRDINE_PROMO_TEMPLATE_NAME,
      valid_until: validUntil,
      audience: input.audience,
      status: audienceSnap.eligibleCount === 0 ? "completed" : "scheduled",
      scheduled_for: scheduledWindow.toISOString(),
      total_eligible: audienceSnap.eligibleCount,
      total_queued: audienceSnap.eligibleCount,
      created_by: input.createdBy ?? null,
      ...(cleanIdempotencyKey ? { idempotency_key: cleanIdempotencyKey } : {}),
    })
    .select("*")
    .single();

  if (promoErr && cleanIdempotencyKey && (promoErr.code === "23505" || String(promoErr.message || "").toLowerCase().includes("duplicate"))) {
    const { data: existingPromo } = await sb
      .from("whatsapp_promotions")
      .select("*")
      .eq("hotel_id", hotel.id)
      .eq("idempotency_key", cleanIdempotencyKey)
      .maybeSingle();

    if (existingPromo) {
      return {
        promotion: existingPromo,
        queuedCount: Number(existingPromo.total_queued || 0),
        weeklyCappedCount: 0,
        scheduledFor: existingPromo.scheduled_for,
        deferredOutsideIst: false,
        deduplicated: true,
      };
    }
  }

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
          customTemplateId: customTemplate?.id ?? null,
          customerName: recipient.name || "Guest",
          title,
          discountText,
          couponCode: couponCode || null,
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
  deps?: WhatsappOutboxDeps & { nowDate?: () => Date }
): Promise<OutboxDispatchOutcome> {
  const recipientId = String(job.payload?.recipientId || "").trim();
  const customTemplateId = job.payload?.customTemplateId
    ? String(job.payload.customTemplateId).trim()
    : null;
  const nowDate = deps?.nowDate ? deps.nowDate() : new Date();
  const todayIst = getTodayIstDateIso(nowDate);

  const skipJobWithRecipientNote = async (
    reason: string,
    recipientStatus: "failed" | "skipped_opt_out" = "failed"
  ): Promise<OutboxDispatchOutcome> => {
    if (recipientId) {
      await sb
        .from("whatsapp_promotion_recipients")
        .update({
          status: recipientStatus,
          skip_reason: reason,
          updated_at: nowDate.toISOString(),
        })
        .eq("id", recipientId);
    }
    await sb
      .from("whatsapp_outbox")
      .update({
        status: "skipped",
        locked_at: null,
        last_error: reason,
        updated_at: nowDate.toISOString(),
      })
      .eq("id", job.id);
    return { status: "skipped", error: reason };
  };

  if (!job.hotel_id || !recipientId) {
    return skipJobWithRecipientNote("Missing hotel_id or recipientId on promotion job");
  }

  const featureOn = await isPromotionsFeatureEnabled(sb);
  if (!featureOn) {
    return skipJobWithRecipientNote("Promotions feature flag is disabled");
  }

  // Never send an expired offer (check IST valid_until BEFORE claiming any weekly quota slot)
  let effectiveValidUntil = String(job.payload?.validUntil || "").trim();
  if (effectiveValidUntil && isValidIsoDateString(effectiveValidUntil) && effectiveValidUntil < todayIst) {
    return skipJobWithRecipientNote("Offer expired (valid_until passed in IST); skipped.");
  }

  const { data: hotel } = await sb
    .from("hotels")
    .select("*")
    .eq("id", job.hotel_id)
    .maybeSingle();

  if (
    !hotel ||
    !isPlanFeatureEnabled(hotel.plan, "whatsapp_offers") ||
    !hotel.whatsapp_promotions_enabled ||
    hotel.whatsapp_paused ||
    hotel.whatsapp_provider_type !== "custom" ||
    hotel.whatsapp_connection_status !== "connected" ||
    !hotel.whatsapp_waba_id ||
    !hotel.whatsapp_phone_number_id ||
    !hotel.whatsapp_access_token_enc
  ) {
    const reason =
      hotel && !isPlanFeatureEnabled(hotel.plan, "whatsapp_offers")
        ? "Cancelled: WhatsApp Offers requires the Elite plan"
        : "Hotel WhatsApp/Promotions unavailable";
    return skipJobWithRecipientNote(reason);
  }

  const campaignId = job.payload?.promotionId ? String(job.payload.promotionId) : "";
  if (campaignId) {
    const { data: promoRow } = await sb
      .from("whatsapp_promotions")
      .select("status")
      .eq("id", campaignId)
      .maybeSingle();
    if (promoRow?.status === "cancelled") {
      return skipJobWithRecipientNote("Cancelled: promotion campaign is cancelled");
    }
  }

  let plainToken = "";
  try {
    plainToken = decryptWhatsappSecret(hotel.whatsapp_access_token_enc);
  } catch {
    return { status: "failed", error: "Could not decrypt token" };
  }

  let templateToSend = QRDINE_PROMO_TEMPLATE_NAME;
  let templateLang = "en";
  let bodyValuesToSend: string[] = [];

  if (customTemplateId) {
    // Custom template path: NEVER fall back to default template
    const { data: customTpl } = await sb
      .from("whatsapp_custom_offer_templates")
      .select("*")
      .eq("id", customTemplateId)
      .eq("hotel_id", hotel.id)
      .maybeSingle();

    if (!customTpl) {
      return skipJobWithRecipientNote(
        "Custom offer template missing or deleted; skipped without fallback."
      );
    }

    if (String(customTpl.meta_waba_id || "") !== String(hotel.whatsapp_waba_id || "")) {
      return skipJobWithRecipientNote(
        "Custom offer template belongs to a different WABA than the hotel's current one; skipped without fallback."
      );
    }

    const tplValidUntil = String(customTpl.valid_until || "").trim();
    if (isValidIsoDateString(tplValidUntil)) {
      if (!effectiveValidUntil || tplValidUntil < effectiveValidUntil) {
        effectiveValidUntil = tplValidUntil;
      }
    }
    if (effectiveValidUntil && isValidIsoDateString(effectiveValidUntil) && effectiveValidUntil < todayIst) {
      return skipJobWithRecipientNote("Custom offer expired (valid_until passed in IST); skipped.");
    }

    let tplStatus = String(customTpl.meta_status || "PENDING").toUpperCase();
    templateLang = String(customTpl.meta_language || "en");

    if (tplStatus !== "APPROVED") {
      try {
        const liveLookup = await fetchCustomTemplateByNameFromMeta(
          getMetaGraphApiVersion(),
          String(hotel.whatsapp_waba_id),
          plainToken,
          String(customTpl.meta_template_name),
          deps?.fetchImpl ?? fetch
        );
        const checkedIso = nowDate.toISOString();
        if (liveLookup.found && liveLookup.status) {
          tplStatus = liveLookup.status;
          templateLang = liveLookup.language || templateLang;
          await sb
            .from("whatsapp_custom_offer_templates")
            .update({
              meta_template_id: liveLookup.id,
              meta_status: liveLookup.status,
              meta_rejection_reason: liveLookup.rejectionReason,
              status_checked_at: checkedIso,
              approved_at:
                liveLookup.status === "APPROVED"
                  ? customTpl.approved_at || checkedIso
                  : customTpl.approved_at,
              updated_at: checkedIso,
            })
            .eq("id", customTpl.id)
            .eq("hotel_id", hotel.id);
        }
      } catch (err) {
        const msg = sanitizeWhatsappError(err);
        await sb
          .from("whatsapp_promotion_recipients")
          .update({ status: "failed", skip_reason: msg, updated_at: nowDate.toISOString() })
          .eq("id", recipientId);
        await sb
          .from("whatsapp_outbox")
          .update({ status: "failed", locked_at: null, last_error: msg, updated_at: nowDate.toISOString() })
          .eq("id", job.id);
        return { status: "failed", error: msg };
      }
    }

    if (tplStatus !== "APPROVED") {
      return skipJobWithRecipientNote(
        `Custom offer template (${customTpl.meta_template_name}) is ${tplStatus} in Meta; skipped without fallback.`
      );
    }

    templateToSend = String(customTpl.meta_template_name);
    bodyValuesToSend = [String(job.payload?.customerName || "Guest")];
  } else {
    let promoStatus = hotel.whatsapp_templates_status?.promo?.status;
    templateLang = hotel.whatsapp_templates_status?.promo?.language || "en";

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
        templateLang = liveCheck.templatesStatus?.promo?.language || templateLang;
      } catch (err) {
        const msg = sanitizeWhatsappError(err);
        await sb
          .from("whatsapp_promotion_recipients")
          .update({ status: "failed", skip_reason: msg, updated_at: nowDate.toISOString() })
          .eq("id", recipientId);
        await sb
          .from("whatsapp_outbox")
          .update({ status: "failed", locked_at: null, last_error: msg, updated_at: nowDate.toISOString() })
          .eq("id", job.id);
        return { status: "failed", error: msg };
      }
    }

    if (promoStatus !== "APPROVED") {
      return skipJobWithRecipientNote(
        `Promotional Offer template (${QRDINE_PROMO_TEMPLATE_NAME}) is ${
          promoStatus || "MISSING"
        } in Meta; skipped without fallback.`
      );
    }

    const formattedDate = formatPromoDateForTemplate(String(job.payload?.validUntil || ""));
    bodyValuesToSend = [
      String(job.payload?.customerName || "Guest"),
      hotel.name,
      String(job.payload?.title || "Special Offer"),
      String(job.payload?.couponCode || "SAVE"),
      formattedDate,
    ];
  }

  // Atomic DB check: IST 10:00-20:00 (reschedules pending, never skips unless expired!), opt-out/opt-in, and max 2/week
  const { data: slotRes, error: slotErr } = await sb.rpc("claim_promotion_weekly_slot", {
    p_recipient_id: recipientId,
  });

  if (slotErr) {
    throw new Error(slotErr.message || "Failed to claim promotion slot");
  }

  const slot = Array.isArray(slotRes) ? slotRes[0] : slotRes;
  if (!slot?.allowed) {
    if (slot?.skip_reason === "rescheduled_quiet_hours") {
      const nextWindowDate = slot.reschedule_at
        ? new Date(slot.reschedule_at)
        : clampToNextIstPromoWindow(nowDate);
      const nextWindowIstDate = getTodayIstDateIso(nextWindowDate);
      if (
        effectiveValidUntil &&
        isValidIsoDateString(effectiveValidUntil) &&
        nextWindowIstDate > effectiveValidUntil
      ) {
        return skipJobWithRecipientNote(
          "Offer expired before the next 10:00 IST delivery window; skipped."
        );
      }
      return { status: "rescheduled", error: "Deferred to 10:00 IST" };
    }
    return skipJobWithRecipientNote(slot?.skip_reason || "Promotion ineligible");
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
    return skipJobWithRecipientNote("Invalid recipient phone");
  }

  return dispatchMetaTemplateForOutbox(
    sb,
    {
      job,
      hotel: hotel as Hotel,
      accessToken: plainToken,
      phoneNumberId: hotel.whatsapp_phone_number_id,
      metaDigits: phone.metaDigits,
      templateName: templateToSend,
      languageCode: templateLang,
      bodyValues: bodyValuesToSend,
      buttonUrlSuffix: String(job.payload?.unsubscribeToken || ""),
      messageCategory: "promotion",
      providerType: "custom",
      markPromotionState: async (status, err) => {
        await sb
          .from("whatsapp_promotion_recipients")
          .update({
            status,
            ...(err ? { skip_reason: err } : {}),
            updated_at: nowDate.toISOString(),
          })
          .eq("id", recipientId);
      },
    },
    deps
  );
}
