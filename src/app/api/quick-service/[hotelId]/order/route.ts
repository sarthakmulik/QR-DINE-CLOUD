import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { recordCustomerWhatsappOptIn } from "@/lib/session-service";
import { revalidateTag } from "next/cache";
import { getCustomerPhoneRequirement, mapPublicQuickServiceSession } from "@/lib/types";
import type { Hotel, TableSession } from "@/lib/types";
import { attachQuickServiceOrderCookie } from "@/lib/order-cookie";
import { normalizePhoneE164 } from "@/lib/phone";
import { tryProtectPhoneForCheckout } from "@/lib/phone-crypto";
import { isPromotionsFeatureEnabled } from "@/lib/whatsapp-promotions";
import { isPlanFeatureEnabled } from "@/lib/plan-enforcement";
import { enforceRateLimitsFailOpen, getClientIp } from "@/lib/rate-limit";
import {
  computeQuickServiceOrderRequestHash,
  normalizeOrderIdempotencyKey,
} from "@/lib/order-idempotency";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ hotelId: string }> }
) {
  try {
    const { hotelId } = await params;
    const sb = createAdminClient();
    const ip = getClientIp(req);

    // DB-backed rate limit (shared restaurant Wi-Fi NAT friendly; fails open on DB check error)
    const rate = await enforceRateLimitsFailOpen(
      [
        { key: `order:qs:ip:${hotelId}:${ip}`, maxAttempts: 80, windowMs: 60_000 },
        { key: `order:qs:hotel:${hotelId}`, maxAttempts: 200, windowMs: 60_000 },
      ],
      sb
    );
    if (!rate.allowed) {
      return NextResponse.json(
        {
          error: "Too many orders. Please wait a moment before trying again.",
          retryAfter: rate.retryAfterSeconds,
        },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } }
      );
    }

    // Fail closed if ORDER_COOKIE_SECRET is missing before creating any session
    if (!process.env.ORDER_COOKIE_SECRET || process.env.ORDER_COOKIE_SECRET.trim().length === 0) {
      return NextResponse.json({ error: "Order session signing is not configured" }, { status: 500 });
    }

    const body = await req.json();
    const {
      items,
      paymentMethod,
      orderType,
      customerName,
      customerPhone,
      whatsappOptIn,
      idempotencyKey: bodyIdempotencyKey,
    } = body;

    const idempotencyKey = normalizeOrderIdempotencyKey(
      bodyIdempotencyKey ?? req.headers.get("x-idempotency-key")
    );
    const cleanCustomerName =
      typeof customerName === "string" ? customerName.trim().slice(0, 80) : "";
    const rawPhoneStr = typeof customerPhone === "string" ? customerPhone.trim() : "";
    const normalizedCustomerPhone = normalizePhoneE164(customerPhone);
    if (rawPhoneStr.length > 0 && !normalizedCustomerPhone) {
      return NextResponse.json(
        {
          error:
            "Please enter a valid 10-digit Indian phone number or international number with +country code.",
        },
        { status: 400 }
      );
    }

    if (!Array.isArray(items) || items.length === 0 || !paymentMethod) {
      return NextResponse.json({ error: "Invalid order data" }, { status: 400 });
    }

    if (!["Cash", "UPI", "Card"].includes(paymentMethod)) {
      return NextResponse.json({ error: "Invalid payment method" }, { status: 400 });
    }

    for (const item of items) {
      if (!item.menuItemId || typeof item.menuItemId !== "string") {
        return NextResponse.json(
          { error: "Each item must have a valid menuItemId" },
          { status: 400 }
        );
      }
      const qty = Number(item.quantity);
      if (!Number.isInteger(qty) || qty < 1 || qty > 20) {
        return NextResponse.json(
          { error: "Item quantity must be a whole number between 1 and 20" },
          { status: 400 }
        );
      }
    }

    const { data: hotelMeta } = await sb
      .from("hotels")
      .select(
        "id, plan, status, tax_rate, whatsapp_promotions_enabled, whatsapp_bill_enabled, whatsapp_provider_type, whatsapp_connection_status, whatsapp_paused, is_repeating_customer_discount_enabled"
      )
      .eq("id", hotelId)
      .maybeSingle();

    if (!hotelMeta) {
      return NextResponse.json({ error: "Restaurant not found" }, { status: 404 });
    }

    if (hotelMeta.status === "paused" || hotelMeta.status === "suspended") {
      return NextResponse.json(
        { error: "Restaurant is currently not accepting orders" },
        { status: 400 }
      );
    }

    const { phoneRequired, phoneReasonText } = getCustomerPhoneRequirement(hotelMeta as unknown as Hotel);
    if (phoneRequired && !normalizedCustomerPhone) {
      return NextResponse.json(
        {
          error: phoneReasonText
            ? `Phone number is required. ${phoneReasonText}`
            : "Please enter a valid phone number before ordering.",
        },
        { status: 400 }
      );
    }

    // Fetch authoritative prices from DB
    const menuItemIds: string[] = items.map((i: any) => i.menuItemId);
    const { data: dbItems, error: dbErr } = await sb
      .from("menu_items")
      .select("id, name, price, is_available")
      .in("id", menuItemIds)
      .eq("hotel_id", hotelId)
      .eq("is_available", true);

    if (dbErr || !dbItems) {
      return NextResponse.json({ error: "Failed to validate menu items" }, { status: 500 });
    }

    const dbItemMap = new Map(dbItems.map((i) => [i.id, i]));
    for (const item of items) {
      if (!dbItemMap.has(item.menuItemId)) {
        return NextResponse.json(
          { error: `Item "${item.name || item.menuItemId}" is not available` },
          { status: 400 }
        );
      }
    }

    const finalOrderType: "direct" | "takeaway" = orderType === "takeaway" ? "takeaway" : "direct";
    const protectedPhone = normalizedCustomerPhone
      ? tryProtectPhoneForCheckout(normalizedCustomerPhone)
      : null;

    const sessionItems = items.map((item: any) => {
      const dbItem = dbItemMap.get(item.menuItemId)!;
      return {
        menu_item_id: item.menuItemId,
        name: dbItem.name,
        price: Number(dbItem.price),
        quantity: Number(item.quantity),
      };
    });

    const requestHash = idempotencyKey
      ? computeQuickServiceOrderRequestHash({
          hotelId,
          orderType: finalOrderType,
          paymentMethod,
          customerPhone: normalizedCustomerPhone || null,
          customerName: cleanCustomerName || null,
          whatsappOptIn: Boolean(whatsappOptIn),
          items: sessionItems.map((i) => ({ menuItemId: i.menu_item_id, quantity: i.quantity })),
        })
      : "";

    const { data: rpcRows, error: rpcErr } = await sb.rpc(
      "submit_quick_service_order_idempotent",
      {
        p_hotel_id: hotelId,
        p_order_type: finalOrderType,
        p_payment_method: paymentMethod,
        p_customer_name: cleanCustomerName || null,
        p_customer_phone: normalizedCustomerPhone || null,
        p_customer_phone_hash: protectedPhone?.ok ? protectedPhone.phoneHash : null,
        p_items: sessionItems,
        p_idempotency_key: idempotencyKey,
        p_request_hash: requestHash,
        p_stale_seconds: 60,
      }
    );

    if (rpcErr) {
      throw rpcErr;
    }

    const row = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
    if (!row) {
      throw new Error("Order transaction returned no result");
    }

    if (row.outcome === "hash_mismatch" || row.outcome === "in_progress") {
      return NextResponse.json(row.payload || { error: "Conflict placing order" }, { status: 409 });
    }

    if (
      row.outcome === "paused" ||
      row.outcome === "hotel_not_found" ||
      row.outcome === "replayed_missing"
    ) {
      return NextResponse.json(row.payload || { error: "Unable to place order" }, {
        status: Number(row.http_status || 400),
      });
    }

    const sessionRow = row.session_row as TableSession;

    if (row.outcome === "created") {
      if (
        normalizedCustomerPhone &&
        whatsappOptIn === true &&
        hotelMeta.whatsapp_promotions_enabled &&
        isPlanFeatureEnabled(hotelMeta.plan, "whatsapp_offers")
      ) {
        isPromotionsFeatureEnabled(sb)
          .then((flagOn) => {
            if (flagOn) {
              return recordCustomerWhatsappOptIn(
                {
                  hotelId,
                  phoneNumber: normalizedCustomerPhone,
                  customerName: cleanCustomerName || undefined,
                  source: "quick_service",
                },
                sb
              );
            }
          })
          .catch(() => {});
      }

      revalidateTag(`kitchen-orders-${hotelId}`);
      revalidateTag(`staff-overview-${hotelId}`);
    }

    const publicSession = mapPublicQuickServiceSession({
      id: sessionRow.id,
      status: sessionRow.status,
      order_number: sessionRow.order_number ?? null,
      total: Number(sessionRow.total || 0),
      payment_method: sessionRow.payment_method ?? null,
      start_time: sessionRow.start_time,
    });

    const response = NextResponse.json({ session: publicSession });
    attachQuickServiceOrderCookie(req, response, hotelId, sessionRow.id);
    return response;
  } catch (err: any) {
    console.error("Quick service order error:", err);
    return NextResponse.json({ error: err.message || "Failed to process order" }, { status: 500 });
  }
}
