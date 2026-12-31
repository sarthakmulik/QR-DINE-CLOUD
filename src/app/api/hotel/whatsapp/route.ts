import { NextRequest, NextResponse } from "next/server";
import { requireHotelOwner, getAuthErrorStatus, isAuthError } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Hotel } from "@/lib/types";
import {
  isModeBPlatformReady,
  sanitizeHotelWhatsappState,
  updateHotelWhatsappSettings,
  WhatsappConnectError,
} from "@/lib/whatsapp-connect";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const { hotelId } = await requireHotelOwner();
    const sb = createAdminClient();

    const [{ data: hotel, error }, modeBAvailable, logsRes] = await Promise.all([
      sb.from("hotels").select("*").eq("id", hotelId).single<Hotel>(),
      isModeBPlatformReady(sb),
      sb
        .from("whatsapp_logs")
        .select("id, status, message_category, template_name, provider_message_id, error_message, created_at")
        .eq("hotel_id", hotelId)
        .order("created_at", { ascending: false })
        .limit(8),
    ]);

    if (error || !hotel) {
      return NextResponse.json({ error: "Restaurant not found" }, { status: 404 });
    }

    return NextResponse.json({
      whatsapp: sanitizeHotelWhatsappState(hotel, modeBAvailable),
      recentLogs: logsRes.data || [],
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: isAuthError(err) ? err.message : "Unauthorized" },
      { status: getAuthErrorStatus(err, 401) }
    );
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const { hotelId } = await requireHotelOwner();
    const body = await req.json();
    const sb = createAdminClient();

    const state = await updateHotelWhatsappSettings(sb, {
      hotelId,
      providerType: body.providerType,
      billEnabled: body.billEnabled,
      paused: body.paused,
    });

    return NextResponse.json({ whatsapp: state });
  } catch (err: any) {
    if (err instanceof WhatsappConnectError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json(
      { error: isAuthError(err) ? err.message : err?.message || "Failed to update WhatsApp settings" },
      { status: isAuthError(err) ? getAuthErrorStatus(err) : 500 }
    );
  }
}
