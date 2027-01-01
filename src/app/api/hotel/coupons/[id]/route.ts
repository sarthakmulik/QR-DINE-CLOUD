import { NextRequest, NextResponse } from "next/server";
import { requireHotelOwner, getAuthErrorStatus } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPlanFeatureError, requirePlanFeature } from "@/lib/plan-enforcement";

export async function PATCH(
  req: NextRequest,
  props: { params: Promise<{ id: string }> }
) {
  try {
    const { hotelId } = await requireHotelOwner();
    const { id } = await props.params;
    const body = await req.json();

    const sb = createAdminClient();
    await requirePlanFeature(sb, hotelId, "discount_coupons");

    const updates: Record<string, any> = {};
    if (body.code !== undefined) updates.code = String(body.code).trim().toUpperCase();
    if (body.discountPercent !== undefined) updates.discount_percent = parseFloat(body.discountPercent);
    if (body.minBill !== undefined) updates.min_bill = parseFloat(body.minBill);
    if (body.isActive !== undefined) updates.is_active = body.isActive;

    const { data: coupon, error } = await sb
      .from("coupons")
      .update(updates)
      .eq("id", id)
      .eq("hotel_id", hotelId)
      .select("*")
      .single();

    if (error) {
      if (error.code === "23505") {
        return NextResponse.json({ error: "A coupon with this code already exists for this hotel." }, { status: 400 });
      }
      throw error;
    }

    return NextResponse.json(coupon);
  } catch (err: any) {
    if (isPlanFeatureError(err)) {
      return NextResponse.json({ error: err.message, requiredPlan: err.requiredPlan }, { status: err.status });
    }
    return NextResponse.json({ error: err.message || "Server error" }, { status: getAuthErrorStatus(err) });
  }
}

export async function DELETE(
  _req: NextRequest,
  props: { params: Promise<{ id: string }> }
) {
  try {
    const { hotelId } = await requireHotelOwner();
    const { id } = await props.params;

    const sb = createAdminClient();
    await requirePlanFeature(sb, hotelId, "discount_coupons");

    const { error } = await sb
      .from("coupons")
      .delete()
      .eq("id", id)
      .eq("hotel_id", hotelId);

    if (error) throw error;

    return NextResponse.json({ success: true });
  } catch (err: any) {
    if (isPlanFeatureError(err)) {
      return NextResponse.json({ error: err.message, requiredPlan: err.requiredPlan }, { status: err.status });
    }
    return NextResponse.json({ error: err.message || "Server error" }, { status: getAuthErrorStatus(err) });
  }
}
