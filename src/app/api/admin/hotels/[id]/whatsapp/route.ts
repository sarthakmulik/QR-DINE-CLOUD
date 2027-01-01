import { NextRequest, NextResponse } from "next/server";
import { requireSuperAdmin, getAuthErrorStatus, isAuthError } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPlanFeatureError, requirePlanFeature } from "@/lib/plan-enforcement";
import type { Hotel } from "@/lib/types";
import {
  connectHotelWhatsappModeA,
  isModeBPlatformReady,
  refreshHotelWhatsappStatus,
  sanitizeHotelWhatsappState,
  sendHotelWhatsappTestMessage,
  updateHotelWhatsappSettings,
  WhatsappConnectError,
} from "@/lib/whatsapp-connect";

export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireSuperAdmin();
    const { id } = await params;
    const sb = createAdminClient();

    const [{ data: hotel, error }, modeBAvailable, { data: logs }] = await Promise.all([
      sb.from("hotels").select("*").eq("id", id).single<Hotel>(),
      isModeBPlatformReady(sb),
      sb
        .from("whatsapp_logs")
        .select("status")
        .eq("hotel_id", id)
        .gte("created_at", new Date(Date.now() - 30 * 86400_000).toISOString()),
    ]);

    if (error || !hotel) {
      return NextResponse.json({ error: "Hotel not found" }, { status: 404 });
    }

    const counts = { accepted: 0, delivered: 0, failed: 0 };
    for (const row of logs || []) {
      if (row.status === "accepted" || row.status === "sent") counts.accepted++;
      else if (row.status === "delivered") counts.delivered++;
      else if (row.status === "failed") counts.failed++;
    }

    return NextResponse.json({
      whatsapp: sanitizeHotelWhatsappState(hotel, modeBAvailable),
      counts30d: counts,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: isAuthError(err) ? err.message : "Unauthorized" },
      { status: getAuthErrorStatus(err, 401) }
    );
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireSuperAdmin();
    const { id } = await params;
    const body = await req.json();
    const action = String(body?.action || "connect");
    const sb = createAdminClient();

    if (action === "refresh") {
      const whatsapp = await refreshHotelWhatsappStatus(sb, id);
      return NextResponse.json({ ok: true, whatsapp });
    }

    if (action === "test") {
      const result = await sendHotelWhatsappTestMessage(sb, {
        hotelId: id,
        toPhone: String(body?.phoneNumber || ""),
      });
      return NextResponse.json(result, { status: result.ok ? 200 : 400 });
    }

    const result = await connectHotelWhatsappModeA(sb, {
      hotelId: id,
      accessToken: body.accessToken,
      phoneNumberId: body.phoneNumberId,
      wabaId: body.wabaId,
      twoStepPin: body.twoStepPin,
    });

    if (!result.ok && result.requiresPin) {
      return NextResponse.json(result, { status: 422 });
    }

    return NextResponse.json(result);
  } catch (err: any) {
    if (isPlanFeatureError(err)) {
      return NextResponse.json({ error: err.message, requiredPlan: err.requiredPlan }, { status: err.status });
    }
    if (err instanceof WhatsappConnectError) {
      return NextResponse.json(
        { ok: false, error: err.message, requiresPin: Boolean(err.requiresPin) },
        { status: err.status }
      );
    }
    return NextResponse.json(
      { error: isAuthError(err) ? err.message : err?.message || "Admin WhatsApp action failed" },
      { status: isAuthError(err) ? getAuthErrorStatus(err) : 500 }
    );
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireSuperAdmin();
    const { id } = await params;
    const body = await req.json();
    const sb = createAdminClient();

    if (body.promotionsEnabled === true) {
      await requirePlanFeature(sb, id, "whatsapp_offers");
    }

    const whatsapp = await updateHotelWhatsappSettings(sb, {
      hotelId: id,
      providerType: body.providerType,
      billEnabled: body.billEnabled,
      promotionsEnabled:
        typeof body.promotionsEnabled === "boolean" ? body.promotionsEnabled : undefined,
      paused: body.paused,
    });

    const isPromoOnly =
      typeof body.promotionsEnabled === "boolean" &&
      body.providerType === undefined &&
      body.billEnabled === undefined &&
      body.paused === undefined;

    await logAudit({
      hotelId: id,
      userId: user.id,
      action: isPromoOnly
        ? "admin.hotel_promotions_toggled"
        : "admin.hotel_whatsapp_updated",
      entityType: "hotel",
      entityId: id,
      details: {
        ...(typeof body.promotionsEnabled === "boolean"
          ? { promotionsEnabled: body.promotionsEnabled }
          : {}),
        ...(typeof body.paused === "boolean" ? { paused: body.paused } : {}),
        ...(typeof body.billEnabled === "boolean"
          ? { billEnabled: body.billEnabled }
          : {}),
        ...(body.providerType !== undefined
          ? { providerType: body.providerType }
          : {}),
      },
    });

    return NextResponse.json({ ok: true, whatsapp });
  } catch (err: any) {
    if (isPlanFeatureError(err)) {
      return NextResponse.json({ error: err.message, requiredPlan: err.requiredPlan }, { status: err.status });
    }
    if (err instanceof WhatsappConnectError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json(
      { error: isAuthError(err) ? err.message : err?.message || "Failed to update hotel WhatsApp" },
      { status: isAuthError(err) ? getAuthErrorStatus(err) : 500 }
    );
  }
}
