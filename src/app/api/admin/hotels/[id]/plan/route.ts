import { NextRequest, NextResponse } from "next/server";
import { requireSuperAdmin } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { mapHotel } from "@/lib/types";
import type { Hotel } from "@/lib/types";
import { createOwnerNotification } from "@/lib/owner-notifications";

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireSuperAdmin();
    const { id } = await params;
    const body = await req.json();
    const { plan } = body;

    if (!plan || !["basic", "pro", "elite"].includes(plan.toLowerCase())) {
      return NextResponse.json({ error: "Invalid plan type" }, { status: 400 });
    }

    const { data: hotel, error } = await createAdminClient()
      .from("hotels")
      .update({ plan: plan.toLowerCase() })
      .eq("id", id)
      .select("*")
      .single<Hotel>();

    if (error) throw error;

    createOwnerNotification({
      hotelId: hotel.id,
      hotelNameSnapshot: hotel.name,
      ownerName: hotel.owner_name,
      ownerEmail: hotel.owner_email,
      eventType: "plan_change",
      title: `Plan Updated to ${hotel.plan.toUpperCase()}`,
      body: `Your QR Dine Cloud subscription plan has been updated to ${hotel.plan.toUpperCase()}. Refresh your dashboard if changes do not appear immediately.`,
      idempotencyKey: `plan_change:${hotel.id}:${hotel.plan}:${new Date().toISOString().slice(0, 16)}`,
      metadata: { plan: hotel.plan },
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
