import { NextResponse } from "next/server";
import { requireSuperAdmin, isAuthError, getAuthErrorStatus } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { getBillableWhatsappUsage } from "@/lib/whatsapp-billing";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await requireSuperAdmin();
    const sb = createAdminClient();

    const { data: hotels, error: hotelsErr } = await sb
      .from("hotels")
      .select("id, last_payment_date");

    if (hotelsErr) throw hotelsErr;

    const usage = await getBillableWhatsappUsage(sb, hotels || []);

    const since30d = new Date(Date.now() - 30 * 86400_000).toISOString();
    const { data: activityRows } = await sb
      .from("whatsapp_logs")
      .select("hotel_id, status")
      .gte("created_at", since30d);

    const merged: Record<
      string,
      {
        platform: number;
        custom: number;
        accepted: number;
        delivered: number;
        failed: number;
      }
    > = {};

    for (const h of hotels || []) {
      const billable = usage[h.id] || { platform: 0, custom: 0 };
      merged[h.id] = {
        platform: billable.platform,
        custom: billable.custom,
        accepted: 0,
        delivered: 0,
        failed: 0,
      };
    }

    for (const row of activityRows || []) {
      if (!row.hotel_id || !merged[row.hotel_id]) continue;
      if (row.status === "accepted" || row.status === "sent") merged[row.hotel_id].accepted += 1;
      else if (row.status === "delivered") merged[row.hotel_id].delivered += 1;
      else if (row.status === "failed") merged[row.hotel_id].failed += 1;
    }

    return NextResponse.json(merged);
  } catch (err: any) {
    console.error("Failed to fetch WhatsApp usage:", err);
    return NextResponse.json(
      { error: err?.message || "Database Error" },
      { status: isAuthError(err) ? getAuthErrorStatus(err) : 500 }
    );
  }
}
