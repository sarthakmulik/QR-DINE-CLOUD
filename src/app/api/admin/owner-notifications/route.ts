import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireSuperAdmin } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  buildWhatsappMeUrl,
  createOwnerNotification,
  formatOwnerNotificationWhatsappText,
} from "@/lib/owner-notifications";

export async function GET() {
  try {
    await requireSuperAdmin();
    const sb = createAdminClient();

    const [{ data: rows, error }, { data: hotels }, { data: settings }] = await Promise.all([
      sb
        .from("owner_notifications")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(100),
      sb.from("hotels").select("id, name, owner_phone, owner_email"),
      sb
        .from("platform_settings")
        .select("auto_suspend_enabled")
        .eq("id", "00000000-0000-0000-0000-000000000001")
        .maybeSingle(),
    ]);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const hotelMap = new Map<string, any>();
    for (const h of hotels || []) {
      hotelMap.set(h.id, h);
    }

    const notifications = (rows || []).map((row: any) => {
      const hotel = row.hotel_id ? hotelMap.get(row.hotel_id) : null;
      const waText = formatOwnerNotificationWhatsappText(row);
      return {
        ...row,
        waMeUrl: hotel?.owner_phone ? buildWhatsappMeUrl(hotel.owner_phone, waText) : null,
      };
    });

    return NextResponse.json({
      notifications,
      autoSuspendEnabled:
        process.env.AUTO_SUSPEND_ENABLED === "true" && Boolean(settings?.auto_suspend_enabled),
    });
  } catch (err: any) {
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json({ error: "Failed to load owner notifications" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await requireSuperAdmin();
    const body = await req.json();
    const hotelId = String(body?.hotelId || "").trim();
    const title = String(body?.title || "").trim();
    const message = String(body?.body || "").trim();

    if (!title || !message) {
      return NextResponse.json({ error: "Title and message body are required" }, { status: 400 });
    }

    const sb = createAdminClient();
    const query = sb
      .from("hotels")
      .select("id, name, owner_name, owner_email")
      .in("status", ["active", "paused"]);

    const { data: targets, error } = hotelId ? await query.eq("id", hotelId) : await query;
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const batchStamp = new Date().toISOString().slice(0, 16);
    let createdCount = 0;

    for (const h of targets || []) {
      const res = await createOwnerNotification(
        {
          hotelId: h.id,
          hotelNameSnapshot: h.name,
          ownerName: h.owner_name,
          ownerEmail: h.owner_email,
          eventType: "announcement",
          title,
          body: message,
          idempotencyKey: `announcement:${h.id}:${batchStamp}:${title.slice(0, 32)}`,
        },
        { sb }
      );
      if (res.created) createdCount++;
    }

    return NextResponse.json({ ok: true, createdCount });
  } catch (err: any) {
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json({ error: "Failed to create owner announcement" }, { status: 500 });
  }
}
