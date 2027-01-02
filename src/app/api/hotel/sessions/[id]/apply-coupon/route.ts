import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPlanFeatureError, requirePlanFeature } from "@/lib/plan-enforcement";
import { mapTableSession } from "@/lib/types";
import type { SessionItem, TableSession } from "@/lib/types";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { hotelId } = await requireHotelOwner();
    const { id } = await params;
    const body = await req.json();
    const trimmedCode = body?.code ? String(body.code).trim().toUpperCase() : "";

    const sb = createAdminClient();
    if (trimmedCode) {
      await requirePlanFeature(sb, hotelId, "discount_coupons");
    }

    const { data: rpcRows, error: rpcErr } = await sb.rpc("apply_session_coupon_atomic", {
      p_session_id: id,
      p_hotel_id: hotelId,
      p_coupon_code: trimmedCode || null,
    });

    if (rpcErr) throw rpcErr;

    const row = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
    if (!row) {
      return NextResponse.json({ error: "Failed to apply coupon" }, { status: 500 });
    }

    if (row.outcome !== "ok") {
      return NextResponse.json(
        { error: row.error_message || "Failed to apply coupon" },
        { status: Number(row.http_status || 400) }
      );
    }

    return NextResponse.json(
      mapTableSession(row.session_row as TableSession, (row.items_rows || []) as SessionItem[])
    );
  } catch (e) {
    if (isPlanFeatureError(e)) {
      return NextResponse.json(
        { error: e.message, requiredPlan: e.requiredPlan },
        { status: e.status }
      );
    }
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to apply coupon" },
      { status: getAuthErrorStatus(e, 500) }
    );
  }
}
