import { NextRequest, NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { mapHotel } from "@/lib/types";
import type { Hotel } from "@/lib/types";
import { createOwnerNotification } from "@/lib/owner-notifications";
import { normalizeHotelPlan, updateHotelPlanWithDowngrade } from "@/lib/plan-enforcement";
import { logAudit } from "@/lib/audit";

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const adminUser = await requireSuperAdmin();
    const { id } = await params;
    const body = await req.json();
    const normalizedPlan = normalizeHotelPlan(body?.plan);

    if (normalizedPlan === "unknown") {
      return NextResponse.json({ error: "Invalid plan type" }, { status: 400 });
    }

    const sb = createAdminClient();
    const { hotel: rawHotel, cancelledCampaigns } = await updateHotelPlanWithDowngrade({
      sb,
      hotelId: id,
      newPlan: normalizedPlan,
    });
    const hotel = rawHotel as Hotel;

    await logAudit({
      hotelId: id,
      userId: adminUser.id,
      action: "admin.hotel_plan_updated",
      entityType: "hotel",
      entityId: id,
      details: { plan: hotel.plan, cancelledCampaigns },
    });

    createOwnerNotification({
      hotelId: hotel.id,
      hotelNameSnapshot: hotel.name,
      ownerName: hotel.owner_name,
      ownerEmail: hotel.owner_email,
      eventType: "plan_change",
      title: `Plan Updated to ${hotel.plan.toUpperCase()}`,
      body:
        cancelledCampaigns > 0
          ? `Your QR Dine Cloud subscription plan has been updated to ${hotel.plan.toUpperCase()}. ${cancelledCampaigns} scheduled WhatsApp Offer campaign(s) were cancelled; your customer list and consent records remain intact.`
          : `Your QR Dine Cloud subscription plan has been updated to ${hotel.plan.toUpperCase()}. Refresh your dashboard if changes do not appear immediately.`,
      idempotencyKey: `plan_change:${hotel.id}:${hotel.plan}:${new Date().toISOString().slice(0, 16)}`,
      metadata: { plan: hotel.plan, cancelledCampaigns },
    }).catch((err) => console.error("Plan change owner notification failed:", err));

    return NextResponse.json(mapHotel(hotel));
  } catch (err: any) {
    console.error("Super Admin plan update error:", err);
    const isAuthError = err.message === "Unauthorized";
    return NextResponse.json(
      { error: err.message || "Server Error" },
      { status: isAuthError ? 401 : 500 }
    );
  }
}
