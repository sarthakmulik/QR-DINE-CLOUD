import { NextRequest, NextResponse } from "next/server";
import { requireHotelAccess } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPlanFeatureError, requirePlanFeature } from "@/lib/plan-enforcement";
import { enforceRateLimitsFailOpen } from "@/lib/rate-limit";
import {
  computeStaffOrderRequestHash,
  normalizeOrderIdempotencyKey,
} from "@/lib/order-idempotency";
import { revalidateTag } from "next/cache";

export async function POST(req: NextRequest) {
  try {
    const { hotelId, user } = await requireHotelAccess();
    const sb = createAdminClient();
    await requirePlanFeature(sb, hotelId, "staff_management");

    const rate = await enforceRateLimitsFailOpen(
      [{ key: `order:staff:${hotelId}:${user.id}`, maxAttempts: 60, windowMs: 60_000 }],
      sb
    );
    if (!rate.allowed) {
      return NextResponse.json(
        {
          error: "Too many order requests. Please wait a moment.",
          retryAfter: rate.retryAfterSeconds,
        },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } }
      );
    }

    const body = await req.json();
    const { sessionId, items, idempotencyKey: bodyIdempotencyKey } = body as {
      sessionId: string;
      items: any[];
      idempotencyKey?: string;
    };

    if (!sessionId || !items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
    }

    const idempotencyKey = normalizeOrderIdempotencyKey(
      bodyIdempotencyKey ?? req.headers.get("x-idempotency-key")
    );

    const { data: session, error: sessionErr } = await sb
      .from("table_sessions")
      .select("id, hotel_id, status, order_type, customer_phone")
      .eq("id", sessionId)
      .eq("hotel_id", hotelId)
      .single();

    if (sessionErr || !session || session.status === "closed" || session.status === "cancelled") {
      return NextResponse.json({ error: "Active session not found" }, { status: 404 });
    }

    const menuItemIds = items.map((i: any) => i.menuItemId);
    const { data: dbItems } = await sb
      .from("menu_items")
      .select("id, name, price")
      .in("id", menuItemIds)
      .eq("hotel_id", hotelId);

    const itemMap = new Map((dbItems || []).map((i) => [i.id, i]));

    const insertData: Array<{
      menu_item_id: string;
      name: string;
      price: number;
      quantity: number;
    }> = [];
    for (const item of items) {
      const dbItem = itemMap.get(item.menuItemId);
      if (!dbItem) continue;

      insertData.push({
        menu_item_id: item.menuItemId,
        name: dbItem.name,
        price: Number(dbItem.price),
        quantity: Math.max(1, parseInt(item.quantity, 10) || 1),
      });
    }

    if (insertData.length === 0) {
      return NextResponse.json({ error: "No valid items found" }, { status: 400 });
    }

    const requestHash = idempotencyKey
      ? computeStaffOrderRequestHash({
          hotelId,
          sessionId,
          orderType: session.order_type || "dine_in",
          customerPhone: session.customer_phone || null,
          items: insertData.map((d) => ({ menuItemId: d.menu_item_id, quantity: d.quantity })),
        })
      : "";

    const { data: rpcRows, error: rpcErr } = await sb.rpc("submit_staff_order_idempotent", {
      p_hotel_id: hotelId,
      p_session_id: sessionId,
      p_items: insertData,
      p_idempotency_key: idempotencyKey,
      p_request_hash: requestHash,
      p_stale_seconds: 60,
    });

    if (rpcErr) {
      throw rpcErr;
    }

    const row = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
    if (!row) {
      throw new Error("Staff order transaction returned no result");
    }

    if (row.outcome === "hash_mismatch" || row.outcome === "in_progress") {
      return NextResponse.json(row.payload || { error: "Conflict placing staff order" }, {
        status: 409,
      });
    }

    if (row.outcome === "session_not_found") {
      return NextResponse.json(row.payload || { error: "Active session not found" }, {
        status: 404,
      });
    }

    if (row.outcome === "created") {
      revalidateTag(`staff-overview-${hotelId}`);
      revalidateTag(`kitchen-orders-${hotelId}`);
    }

    return NextResponse.json(row.payload || { success: true });
  } catch (err: any) {
    if (isPlanFeatureError(err)) {
      return NextResponse.json(
        { error: err.message, requiredPlan: err.requiredPlan },
        { status: err.status }
      );
    }
    console.error("Error adding items to order via staff:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
