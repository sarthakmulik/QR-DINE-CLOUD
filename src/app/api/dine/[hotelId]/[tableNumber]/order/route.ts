import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  calculateLoyaltyDiscount,
  recordCustomerWhatsappOptIn,
} from "@/lib/session-service";
import { normalizePhoneE164 } from "@/lib/phone";
import { tryProtectPhoneForCheckout } from "@/lib/phone-crypto";
import { isPromotionsFeatureEnabled } from "@/lib/whatsapp-promotions";
import { isPlanFeatureEnabled } from "@/lib/plan-enforcement";
import type { Hotel, SessionItem, TableSession } from "@/lib/types";
import {
  getCustomerPhoneRequirement,
  mapPublicHotel,
  mapTableSession,
  sanitizePublicTableSession,
} from "@/lib/types";
import { verifyTableSignature } from "@/lib/crypto";
import { sendStaffPushSequential } from "@/lib/push";
import { enforceRateLimitsFailOpen, getClientIp } from "@/lib/rate-limit";
import {
  computeDineOrderRequestHash,
  normalizeOrderIdempotencyKey,
} from "@/lib/order-idempotency";
import { revalidateTag } from "next/cache";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ hotelId: string; tableNumber: string }> }
) {
  try {
    const { hotelId, tableNumber: tableNumStr } = await params;
    const tableNumber = parseInt(tableNumStr, 10);

    if (isNaN(tableNumber) || tableNumber < 1) {
      return NextResponse.json({ error: "Invalid table number" }, { status: 400 });
    }

    const sb = createAdminClient();
    const ip = getClientIp(req);
    const rate = await enforceRateLimitsFailOpen(
      [
        { key: `order:dine:table:${hotelId}:${tableNumber}`, maxAttempts: 12, windowMs: 60_000 },
        { key: `order:dine:ip:${hotelId}:${ip}`, maxAttempts: 120, windowMs: 60_000 },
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

    const body = await req.json();
    const {
      items,
      sessionId: expectedSessionId,
      customerName,
      customerPhone,
      whatsappOptIn,
      idempotencyKey: bodyIdempotencyKey,
    } = body as {
      items: { menuItemId: string; quantity: number }[];
      sessionId?: string;
      customerName?: string;
      customerPhone?: string;
      whatsappOptIn?: boolean;
      idempotencyKey?: string;
    };

    const idempotencyKey = normalizeOrderIdempotencyKey(
      bodyIdempotencyKey ?? req.headers.get("x-idempotency-key")
    );
    const cleanCustomerName =
      typeof customerName === "string" ? customerName.trim().slice(0, 80) : "";
    const normalizedCustomerPhone = normalizePhoneE164(customerPhone) || undefined;
    if (customerPhone && String(customerPhone).trim().length > 0 && !normalizedCustomerPhone) {
      return NextResponse.json(
        {
          error: "invalid_phone",
          message:
            "Please enter a valid 10-digit Indian phone number or international number with +country code.",
        },
        { status: 400 }
      );
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: "No items provided" }, { status: 400 });
    }

    if (items.length > 50) {
      return NextResponse.json(
        { error: "Too many distinct items in a single order (max 50)" },
        { status: 400 }
      );
    }

    const menuItemIds: string[] = [];
    for (const item of items) {
      if (!item.menuItemId || typeof item.menuItemId !== "string") {
        return NextResponse.json({ error: "Invalid item ID" }, { status: 400 });
      }
      if (item.menuItemId.length > 50) {
        return NextResponse.json({ error: "Invalid item ID format" }, { status: 400 });
      }
      const qty = parseInt(String(item.quantity), 10);
      if (isNaN(qty) || qty < 1 || qty > 99) {
        return NextResponse.json({ error: "Quantity must be between 1 and 99" }, { status: 400 });
      }
      menuItemIds.push(item.menuItemId);
    }

    // Batch-fetch all menu items + hotel status in parallel
    const [menuItemsRes, hotelRes] = await Promise.all([
      sb
        .from("menu_items")
        .select("id, name, price, is_available, parent_item_id, menu_categories(name)")
        .in("id", menuItemIds)
        .eq("hotel_id", hotelId)
        .eq("is_available", true),
      sb
        .from("hotels")
        .select(
          "id, name, logo_url, tax_rate, status, plan, secure_qr, whatsapp_promotions_enabled, whatsapp_bill_enabled, whatsapp_provider_type, whatsapp_connection_status, whatsapp_paused, is_repeating_customer_discount_enabled"
        )
        .eq("id", hotelId)
        .maybeSingle(),
    ]);

    const { searchParams } = new URL(req.url);
    const signature = searchParams.get("sign");

    const hotel = hotelRes.data;
    if (!hotel) {
      return NextResponse.json({ error: "Restaurant not found" }, { status: 404 });
    }

    if (hotel.secure_qr && !verifyTableSignature(hotelId, tableNumber, signature)) {
      return NextResponse.json({ error: "invalid_qr" }, { status: 403 });
    }

    if (hotel.status === "paused" || hotel.status === "suspended") {
      return NextResponse.json(
        { error: "This restaurant is currently not accepting orders." },
        { status: 403 }
      );
    }

    const { phoneRequired, phoneReasonText } = getCustomerPhoneRequirement(hotel as unknown as Hotel);
    if (phoneRequired && !normalizedCustomerPhone) {
      const existingQuery = sb
        .from("table_sessions")
        .select("id, customer_phone")
        .eq("hotel_id", hotelId);

      const { data: activeSession } = expectedSessionId
        ? await existingQuery.eq("id", expectedSessionId).maybeSingle()
        : await existingQuery
            .eq("table_number", tableNumber)
            .in("status", ["open", "checkout_initiated", "bill_printed"])
            .order("start_time", { ascending: false })
            .limit(1)
            .maybeSingle();

      const existingSessionHasPhone = Boolean(normalizePhoneE164(activeSession?.customer_phone));
      if (!existingSessionHasPhone) {
        return NextResponse.json(
          {
            error: "phone_required",
            message: phoneReasonText
              ? `Phone number is required. ${phoneReasonText}`
              : "Please enter a valid phone number before ordering.",
          },
          { status: 400 }
        );
      }
    }

    const menuItemMap = new Map<
      string,
      { id: string; name: string; price: number; category_name?: string; parent_item_id?: string | null }
    >(
      (menuItemsRes.data || []).map((m: any) => [
        m.id,
        { ...m, category_name: m.menu_categories?.name },
      ])
    );

    const validatedItems: Array<{
      menu_item_id: string;
      name: string;
      price: number;
      quantity: number;
    }> = [];
    let hasDrinks = false;
    const orderedDrinks: string[] = [];
    let refillItems: Array<{ name: string; parent_item_id: string }> = [];

    for (const cartItem of items) {
      const menuItem = menuItemMap.get(cartItem.menuItemId);
      if (!menuItem) continue;

      if (menuItem.parent_item_id) {
        refillItems.push({ name: menuItem.name, parent_item_id: menuItem.parent_item_id });
      }

      const qty = Math.max(1, Math.min(99, parseInt(String(cartItem.quantity), 10) || 1));

      if (menuItem.category_name) {
        const cat = menuItem.category_name.toLowerCase();
        if (cat.includes("drink") || cat.includes("beverage")) {
          hasDrinks = true;
          orderedDrinks.push(`${qty}x ${menuItem.name}`);
        }
      }

      validatedItems.push({
        menu_item_id: menuItem.id,
        name: menuItem.name,
        price: Number(menuItem.price),
        quantity: qty,
      });
    }

    if (validatedItems.length === 0) {
      return NextResponse.json(
        { error: "All selected items are currently unavailable." },
        { status: 400 }
      );
    }

    // Validate refill parent presence only when refill items are in cart
    if (refillItems.length > 0) {
      let existingMenuIds = new Set<string>();
      const { data: activeSess } = expectedSessionId
        ? await sb
            .from("table_sessions")
            .select("id")
            .eq("id", expectedSessionId)
            .eq("hotel_id", hotelId)
            .maybeSingle()
        : await sb
            .from("table_sessions")
            .select("id")
            .eq("hotel_id", hotelId)
            .eq("table_number", tableNumber)
            .not("status", "in", "(closed,cancelled)")
            .order("start_time", { ascending: false })
            .limit(1)
            .maybeSingle();

      if (activeSess?.id) {
        const { data: existingRows } = await sb
          .from("session_items")
          .select("menu_item_id")
          .eq("session_id", activeSess.id);
        existingMenuIds = new Set(
          (existingRows || []).map((r: any) => r.menu_item_id).filter(Boolean)
        );
      }

      for (const refill of refillItems) {
        const isParentInSession = existingMenuIds.has(refill.parent_item_id);
        const isParentInCart = items.some((i) => i.menuItemId === refill.parent_item_id);
        if (!isParentInSession && !isParentInCart) {
          return NextResponse.json(
            { error: `Cannot order ${refill.name} without first ordering its parent item.` },
            { status: 400 }
          );
        }
      }
    }

    const loyaltyDiscountPercent = normalizedCustomerPhone
      ? await calculateLoyaltyDiscount(hotelId, normalizedCustomerPhone, sb)
      : 0;
    const protectedPhone = normalizedCustomerPhone
      ? tryProtectPhoneForCheckout(normalizedCustomerPhone)
      : null;

    const orderType: "dine_in" | "takeaway" = tableNumber >= 900000 ? "takeaway" : "dine_in";
    const requestHash = idempotencyKey
      ? computeDineOrderRequestHash({
          hotelId,
          tableNumber,
          orderType,
          expectedSessionId: expectedSessionId || null,
          customerPhone: normalizedCustomerPhone || null,
          customerName: cleanCustomerName || null,
          whatsappOptIn: Boolean(whatsappOptIn),
          items: validatedItems.map((v) => ({ menuItemId: v.menu_item_id, quantity: v.quantity })),
        })
      : "";

    const { data: rpcRows, error: rpcErr } = await sb.rpc("submit_dine_order_idempotent", {
      p_hotel_id: hotelId,
      p_table_number: tableNumber,
      p_expected_session_id: expectedSessionId || null,
      p_customer_name: cleanCustomerName || null,
      p_customer_phone: normalizedCustomerPhone || null,
      p_customer_phone_hash: protectedPhone?.ok ? protectedPhone.phoneHash : null,
      p_loyalty_discount_percent: loyaltyDiscountPercent,
      p_items: validatedItems,
      p_idempotency_key: idempotencyKey,
      p_request_hash: requestHash,
      p_stale_seconds: 60,
    });

    if (rpcErr) {
      throw rpcErr;
    }

    const row = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
    if (!row) {
      throw new Error("Order transaction returned no result");
    }

    if (row.outcome === "hash_mismatch" || row.outcome === "in_progress" || row.outcome === "retry_conflict") {
      return NextResponse.json(row.payload || { error: "Conflict placing order" }, { status: 409 });
    }

    if (row.outcome === "session_closed" || row.outcome === "paused" || row.outcome === "hotel_not_found" || row.outcome === "replayed_missing") {
      return NextResponse.json(row.payload || { error: "Unable to place order" }, {
        status: Number(row.http_status || 403),
      });
    }

    if (row.outcome === "checkout_locked" || row.outcome === "session_not_open") {
      if (row.session_row) {
        const mappedLocked = mapTableSession(
          row.session_row as TableSession,
          (row.items_rows || []) as SessionItem[]
        );
        return NextResponse.json(
          {
            ...(row.payload || { error: "Your bill is being prepared. No new items can be added." }),
            session: sanitizePublicTableSession(mappedLocked),
            hotel: mapPublicHotel(hotel as unknown as Hotel),
          },
          { status: 423 }
        );
      }
      return NextResponse.json(row.payload || { error: "Checkout is already in progress." }, {
        status: 423,
      });
    }

    const mappedSession = mapTableSession(
      row.session_row as TableSession,
      (row.items_rows || []) as SessionItem[]
    );

    if (row.outcome === "created") {
      if (
        whatsappOptIn === true &&
        normalizedCustomerPhone &&
        hotel.whatsapp_promotions_enabled &&
        isPlanFeatureEnabled(hotel.plan, "whatsapp_offers")
      ) {
        isPromotionsFeatureEnabled(sb)
          .then((flagOn) => {
            if (flagOn) {
              return recordCustomerWhatsappOptIn(
                {
                  hotelId,
                  phoneNumber: normalizedCustomerPhone,
                  customerName: cleanCustomerName || undefined,
                  source: "dine_in",
                },
                sb
              );
            }
          })
          .catch(() => {});
      }

      if (hasDrinks) {
        const drinkListString = orderedDrinks.join(", ");
        sendStaffPushSequential(hotelId, {
          title: "New Drink Order 🥤 ",
          body: `Table ${tableNumber} ordered: ${drinkListString}`,
          tag: `drink-${mappedSession.id}`,
          url: `/staff/${hotelId}?tab=orders`,
        }).catch((err) => console.error("Background push failed:", err));
      }

      revalidateTag(`staff-overview-${hotelId}`);
      revalidateTag(`kitchen-orders-${hotelId}`);
    }

    return NextResponse.json(sanitizePublicTableSession(mappedSession));
  } catch (e) {
    console.error("[Order API] Error:", e);
    return NextResponse.json({ error: "Failed to place order. Please try again." }, { status: 500 });
  }
}
