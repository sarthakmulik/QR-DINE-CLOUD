import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPromotionsFeatureEnabled } from "@/lib/whatsapp-promotions";
import { WhatsappConnectError } from "@/lib/whatsapp-connect";
import {
  createAndSubmitCustomOfferTemplate,
  listHotelCustomOfferTemplates,
} from "@/lib/custom-offer-templates";
import { isPlanFeatureError, requirePlanFeature } from "@/lib/plan-enforcement";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const { hotelId } = await requireHotelOwner();
    const sb = createAdminClient();
    await requirePlanFeature(sb, hotelId, "whatsapp_offers");
    const featureEnabled = await isPromotionsFeatureEnabled(sb);

    if (!featureEnabled) {
      return NextResponse.json({
        featureEnabled: false,
        templates: [],
        monthlyUsed: 0,
        monthlyLimit: 10,
      });
    }

    const result = await listHotelCustomOfferTemplates(sb, hotelId);
    return NextResponse.json({ featureEnabled: true, ...result });
  } catch (err: any) {
    if (isPlanFeatureError(err)) {
      return NextResponse.json({ error: err.message, requiredPlan: err.requiredPlan }, { status: err.status });
    }
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json(
      { error: err?.message || "Failed to load custom offer templates" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const { hotelId, user } = await requireHotelOwner();
    const sb = createAdminClient();
    const body = await req.json().catch(() => ({}));

    const result = await createAndSubmitCustomOfferTemplate(sb, {
      hotelId,
      userId: user.id,
      title: String(body?.title || ""),
      messageText: String(body?.messageText || ""),
      discountText: String(body?.discountText || ""),
      couponCode: body?.couponCode ? String(body.couponCode) : null,
      validUntil: String(body?.validUntil || ""),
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
    return NextResponse.json(
      { error: err?.message || "Failed to submit custom offer template" },
      { status: 500 }
    );
  }
}
