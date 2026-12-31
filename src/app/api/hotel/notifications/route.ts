import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";

export async function GET() {
  try {
    const { hotelId } = await requireHotelOwner();
    const sb = createAdminClient();

    const { data, error } = await sb
      .from("owner_notifications")
      .select(
        "id, event_type, title, body, metadata, dashboard_read_at, email_status, whatsapp_status, created_at"
      )
      .eq("hotel_id", hotelId)
      .order("created_at", { ascending: false })
      .limit(50);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const notifications = data || [];
    const unreadCount = notifications.filter((n: any) => !n.dashboard_read_at).length;

    return NextResponse.json({ notifications, unreadCount });
  } catch (err: any) {
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json({ error: "Failed to load notifications" }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const { hotelId } = await requireHotelOwner();
    const body = await req.json().catch(() => ({}));
    const sb = createAdminClient();
    const nowIso = new Date().toISOString();

    if (body?.markAll === true) {
      const { error } = await sb
        .from("owner_notifications")
        .update({ dashboard_read_at: nowIso, updated_at: nowIso })
        .eq("hotel_id", hotelId)
        .is("dashboard_read_at", null);

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      return NextResponse.json({ ok: true });
    }

    const id = String(body?.id || "").trim();
    if (!id) {
      return NextResponse.json({ error: "Notification id or markAll is required" }, { status: 400 });
    }

    const { data: updated, error } = await sb
      .from("owner_notifications")
      .update({ dashboard_read_at: nowIso, updated_at: nowIso })
      .eq("id", id)
      .eq("hotel_id", hotelId)
      .select("id, dashboard_read_at")
      .maybeSingle();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!updated) {
      return NextResponse.json({ error: "Notification not found" }, { status: 404 });
    }

    return NextResponse.json({ ok: true, notification: updated });
  } catch (err: any) {
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json({ error: "Failed to update notification" }, { status: 500 });
  }
}
