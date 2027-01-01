export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { requireHotelAccess } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPlanFeatureError, requirePlanFeature } from "@/lib/plan-enforcement";
import { revalidateTag } from "next/cache";

export async function PATCH(
  req: NextRequest,
  props: { params: Promise<{ id: string }> }
) {
  try {
    const { hotelId, user } = await requireHotelAccess();
    const { id } = await props.params;
    const body = await req.json();
    const { status } = body as { status: "pending" | "completed" };

    if (!status || !["pending", "completed"].includes(status)) {
      return NextResponse.json({ error: "Invalid status" }, { status: 400 });
    }

    const sb = createAdminClient();
    await requirePlanFeature(sb, hotelId, "staff_management");

    // Verify request belongs to hotel
    const { data: request, error: fetchErr } = await sb
      .from("waiter_requests")
      .select("hotel_id")
      .eq("id", id)
      .single();

    if (fetchErr || !request || request.hotel_id !== hotelId) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const updatePayload: any = { status };
    if (status === "completed" && user.role === "staff") {
      updatePayload.resolved_by = user.id;
    }

    const { data: updated, error: updateErr } = await sb
      .from("waiter_requests")
      .update(updatePayload)
      .eq("id", id)
      .select("*")
      .single();

    if (updateErr) throw updateErr;

    revalidateTag(`staff-overview-${hotelId}`);
    revalidateTag(`kitchen-orders-${hotelId}`);

    return NextResponse.json(updated);
  } catch (err: any) {
    if (isPlanFeatureError(err)) {
      return NextResponse.json({ error: err.message, requiredPlan: err.requiredPlan }, { status: err.status });
    }
    return NextResponse.json({ error: err.message || "Server error" }, { status: 500 });
  }
}

