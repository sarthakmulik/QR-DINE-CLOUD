import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  createWhatsappPromotionCampaign,
  getPromotionAudienceSnapshot,
  isPromotionsFeatureEnabled,
  isWithinIstPromoWindow,
  type PromotionAudience,
} from "@/lib/whatsapp-promotions";
import { WhatsappConnectError } from "@/lib/whatsapp-connect";
import { isPlanFeatureError, requirePlanFeature } from "@/lib/plan-enforcement";

export async function GET(req: NextRequest) {
  try {
    const { hotelId } = await requireHotelOwner();
    const sb = createAdminClient();
    await requirePlanFeature(sb, hotelId, "whatsapp_offers");

    const featureEnabled = await isPromotionsFeatureEnabled(sb);
    const { data: hotel } = await sb
      .from("hotels")
      .select(
        "id, name, whatsapp_promotions_enabled, whatsapp_provider_type, whatsapp_connection_status, whatsapp_paused, whatsapp_templates_status"
      )
      .eq("id", hotelId)
      .single();

    if (!featureEnabled) {
      return NextResponse.json({
        featureEnabled: false,
        envDisabled: process.env.WHATSAPP_PROMOTIONS_ENABLED === "false",
        hotelName: hotel?.name || "Restaurant",
        hotelPromotionsEnabled: Boolean(hotel?.whatsapp_promotions_enabled),
        providerType: hotel?.whatsapp_provider_type || "platform",
        connectionStatus: hotel?.whatsapp_connection_status || "disconnected",
        whatsappPaused: Boolean(hotel?.whatsapp_paused),
        campaigns: [],
      });
    }

    const audience = (new URL(req.url).searchParams.get("audience") ||
      "all_opted_in") as PromotionAudience;
    const validAudience: PromotionAudience = [
      "all_opted_in",
      "repeat_2_plus",
      "inactive_30_days",
    ].includes(audience)
      ? audience
      : "all_opted_in";

    const [{ data: campaigns }, audienceSnapshot] = await Promise.all([
      sb
        .from("whatsapp_promotions")
        .select("*")
        .eq("hotel_id", hotelId)
        .order("created_at", { ascending: false })
        .limit(25),
      getPromotionAudienceSnapshot(sb, hotelId, validAudience),
    ]);

    return NextResponse.json({
      featureEnabled: true,
      envDisabled: false,
      hotelName: hotel?.name || "Restaurant",
      hotelPromotionsEnabled: Boolean(hotel?.whatsapp_promotions_enabled),
      providerType: hotel?.whatsapp_provider_type || "platform",
      connectionStatus: hotel?.whatsapp_connection_status || "disconnected",
      whatsappPaused: Boolean(hotel?.whatsapp_paused),
      promoTemplateStatus: hotel?.whatsapp_templates_status?.promo || null,
      withinIstWindow: isWithinIstPromoWindow(),
      audience: {
        type: validAudience,
        totalOptedIn: audienceSnapshot.totalOptedIn,
        audienceMatched: audienceSnapshot.audienceMatched,
        weeklyCappedCount: audienceSnapshot.weeklyCappedCount,
        eligibleCount: audienceSnapshot.eligibleCount,
      },
      campaigns: campaigns || [],
    });
  } catch (err: any) {
    if (isPlanFeatureError(err)) {
      return NextResponse.json({ error: err.message, requiredPlan: err.requiredPlan }, { status: err.status });
    }
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json({ error: err?.message || "Failed to load promotions" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const { hotelId, user } = await requireHotelOwner();
    const sb = createAdminClient();
    await requirePlanFeature(sb, hotelId, "whatsapp_offers");
    const featureEnabled = await isPromotionsFeatureEnabled(sb);

    if (!featureEnabled) {
      return NextResponse.json(
        { error: "WhatsApp Promotions is disabled by platform feature flag." },
        { status: 403 }
      );
    }

    const body = await req.json();

    if (body?.action === "toggle") {
      const enabled = Boolean(body?.enabled);
      const { error } = await sb
        .from("hotels")
        .update({ whatsapp_promotions_enabled: enabled })
        .eq("id", hotelId);

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      return NextResponse.json({ ok: true, hotelPromotionsEnabled: enabled });
    }

    const audience: PromotionAudience = [
      "all_opted_in",
      "repeat_2_plus",
      "inactive_30_days",
    ].includes(body?.audience)
      ? body.audience
      : "all_opted_in";

    const result = await createWhatsappPromotionCampaign(sb, {
      hotelId,
      customTemplateId: body?.customTemplateId ? String(body.customTemplateId) : null,
      title: String(body?.title || ""),
      couponCode: body?.couponCode ? String(body.couponCode) : null,
      validUntil: String(body?.validUntil || ""),
      audience,
      scheduledFor: body?.scheduledFor ? String(body.scheduledFor) : null,
      createdBy: user.id,
      idempotencyKey: body?.idempotencyKey ? String(body.idempotencyKey) : null,
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (err: any) {
    if (isPlanFeatureError(err)) {
      return NextResponse.json({ error: err.message, requiredPlan: err.requiredPlan }, { status: err.status });
    }
    if (err instanceof WhatsappConnectError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json({ error: err?.message || "Failed to send promotion" }, { status: 500 });
  }
}
