import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { WhatsappConnectError } from "@/lib/whatsapp-connect";
import { isPlanFeatureError } from "@/lib/plan-enforcement";
import { refreshCustomOfferTemplateStatus } from "@/lib/custom-offer-templates";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { hotelId } = await requireHotelOwner();
    const { id } = await params;

    if (!id || typeof id !== "string") {
      return NextResponse.json({ error: "Invalid template ID" }, { status: 400 });
    }

    const body = await req.json().catch(() => ({}));
    const sb = createAdminClient();
    const template = await refreshCustomOfferTemplateStatus(sb, {
      hotelId,
      templateId: id,
      retryIfMissing: Boolean(body?.retryIfMissing),
    });

    return NextResponse.json({ ok: true, template });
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
      { error: err?.message || "Failed to refresh template status" },
      { status: 500 }
    );
  }
}
