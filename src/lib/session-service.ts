import { createAdminClient } from "@/lib/supabase/admin";
import type {
  Hotel,
  RestaurantTable,
  SessionItem,
  SessionStatus,
  TableSession,
} from "@/lib/types";
import { mapTableSession } from "@/lib/types";
import { normalizePhoneE164 } from "@/lib/phone";
import { tryProtectPhoneForCheckout } from "@/lib/phone-crypto";
import { hasHotelOptOutOrErasureTombstone } from "@/lib/customer-privacy";
import { enqueueAndKickWhatsappBill } from "./whatsapp-outbox";
import { deductInventoryForSession } from "./inventory-service";

function admin() {
  return createAdminClient();
}

async function getSessionItems(sessionId: string) {
  const { data } = await admin()
    .from("session_items")
    .select("id, session_id, menu_item_id, name, price, quantity, added_at")
    .eq("session_id", sessionId)
    .order("added_at", { ascending: true });
  return (data || []) as SessionItem[];
}

export async function recalculateSessionTotals(
  sessionId: string,
  hotelData?: Hotel | null
) {
  const sb = admin();
  let hotel: Hotel | null = hotelData ?? null;

  let retries = 0;
  while (retries < 5) {
    const { data: sessionData, error } = await sb
      .from("table_sessions")
      .select("*, session_items(*)")
      .eq("id", sessionId)
      .single();

    if (error || !sessionData) throw new Error("Session not found");
    const items = (sessionData.session_items || []) as SessionItem[];

    if (!hotel) {
      const { data: fetchedHotel } = await sb
        .from("hotels")
        .select("*")
        .eq("id", sessionData.hotel_id)
        .single<Hotel>();
      hotel = fetchedHotel;
    }

    const subtotal = items.reduce((sum, item) => sum + Number(item.price) * item.quantity, 0);
    let discountPercent = Number(sessionData.discount_percent || 0);
    let couponCode = sessionData.coupon_code;

    if (couponCode) {
      const { data: coupon } = await sb
        .from("coupons")
        .select("min_bill, is_active")
        .eq("hotel_id", sessionData.hotel_id)
        .eq("code", couponCode)
        .maybeSingle();

      if (!coupon || !coupon.is_active || subtotal < Number(coupon.min_bill)) {
        // Coupon invalid or min_bill no longer met (e.g. item removed)
        discountPercent = 0;
        couponCode = null;
      }
    }

    const discountAmount = Math.round(subtotal * (discountPercent / 100) * 100) / 100;
    const taxableAmount = Math.max(0, subtotal - discountAmount);
    const taxRate = hotel ? Number(hotel.tax_rate) ?? 5 : 5;
    const taxAmount = Math.round(taxableAmount * (taxRate / 100) * 100) / 100;
    const total = Math.round((taxableAmount + taxAmount) * 100) / 100;

    let query = sb
      .from("table_sessions")
      .update({
        subtotal,
        discount_percent: discountPercent,
        coupon_code: couponCode,
        discount_amount: discountAmount,
        tax_amount: taxAmount,
        total,
      })
      .eq("id", sessionId);

    if (typeof (sessionData as any).version === "number") {
      query = query.eq("version", (sessionData as any).version);
    } else if (sessionData.subtotal === null) {
      query = query.is("subtotal", null);
    } else {
      query = query.eq("subtotal", sessionData.subtotal);
    }

    const { data: updated, error: updateErr } = await query.select("*").maybeSingle();

    if (updated) {
      return mapTableSession(updated as TableSession, items);
    }
    
    // Concurrency collision detected, retry...
    retries++;
    await new Promise(r => setTimeout(r, 50 + Math.random() * 100));
  }

  throw new Error("Failed to recalculate session totals due to high concurrency. Please try again.");
}

async function loadTableWithSession(hotelId: string, tableNumber: number) {
  const sb = admin();
  let { data: table } = await sb
    .from("restaurant_tables")
    .select("id, hotel_id, table_number, label, qr_code_url, current_session_id")
    .eq("hotel_id", hotelId)
    .eq("table_number", tableNumber)
    .maybeSingle<RestaurantTable>();

  const isVirtualTakeaway = tableNumber >= 900000;
  
  if (!table) {
    if (isVirtualTakeaway) {
      table = { id: `virtual-${tableNumber}`, hotel_id: hotelId, table_number: tableNumber, label: `Takeaway #${tableNumber - 900000}` } as RestaurantTable;
    } else {
      const { data: created, error } = await sb
        .from("restaurant_tables")
        .insert({ hotel_id: hotelId, table_number: tableNumber, label: `Table ${tableNumber}` })
        .select("*")
        .single<RestaurantTable>();
      if (error || !created) throw new Error("Failed to create table");
      table = created;
    }
  }

  let currentSession: (TableSession & { items: SessionItem[] }) | null = null;
  if (isVirtualTakeaway) {
    const { data: session } = await sb
      .from("table_sessions")
      .select("*")
      .eq("hotel_id", hotelId)
      .eq("table_number", tableNumber)
      .not("status", "in", "(closed,cancelled)")
      .order("start_time", { ascending: false }).limit(1).maybeSingle<TableSession>();
    if (session) {
      const items = await getSessionItems(session.id);
      currentSession = { ...session, items };
    }
  } else if (table.current_session_id) {
    const { data: session } = await sb
      .from("table_sessions")
      .select("*")
      .eq("id", table.current_session_id)
      .maybeSingle<TableSession>();
    if (session) {
      const items = await getSessionItems(session.id);
      currentSession = { ...session, items };
    }
  }
  return { table, currentSession };
}

export async function getOrCreateOpenSession(hotelId: string, tableNumber: number, expectedSessionId?: string | null, customerName?: string | null, customerPhone?: string | null, offlineId?: string) {
  const sb = admin();
  const normalizedPhone = normalizePhoneE164(customerPhone);
  const [hotelRes, tableData] = await Promise.all([
    sb.from("hotels").select("*").eq("id", hotelId).single<Hotel>(),
    loadTableWithSession(hotelId, tableNumber),
  ]);

  const hotel = hotelRes.data;
  if (!hotel) throw new Error("Hotel not found");
  const { table, currentSession } = tableData;

  if (expectedSessionId && (!currentSession || currentSession.id !== expectedSessionId)) {
    return { error: "session_closed" as const, hotel, table };
  }

  if (currentSession && currentSession.status !== "closed") {
    if (currentSession.status === "checkout_initiated" || currentSession.status === "bill_printed") {
      return { error: "checkout" as const, session: mapTableSession(currentSession, currentSession.items), hotel, table };
    }
    // Count each session strictly once (do not increment customer_count on repeat calls).
    // Apply metadata/loyalty updates with optimistic CAS on version & open status.
    const updates: any = {};
    if (customerName && !currentSession.customer_name) updates.customer_name = customerName;
    if (normalizedPhone && !currentSession.customer_phone) {
      updates.customer_phone = normalizedPhone;
      const protectedPhone = tryProtectPhoneForCheckout(normalizedPhone);
      if (protectedPhone.ok) {
        updates.customer_phone_hash = protectedPhone.phoneHash;
      }
    }
    
    // Apply loyalty discount if not already set and normalizedPhone exists
    if (normalizedPhone && (!currentSession.discount_percent || Number(currentSession.discount_percent) === 0)) {
      const discount = await calculateLoyaltyDiscount(hotelId, normalizedPhone);
      if (discount > 0) {
        updates.discount_percent = discount;
      }
    }

    if (Object.keys(updates).length > 0) {
      let updQuery = sb
        .from("table_sessions")
        .update(updates)
        .eq("id", currentSession.id)
        .eq("status", "open");
      if (typeof currentSession.version === "number") {
        updQuery = updQuery.eq("version", currentSession.version);
      }
      const { data: updatedSess } = await updQuery.select("*").maybeSingle<TableSession>();
      if (updatedSess) {
        Object.assign(currentSession, updatedSess);
      } else {
        const { data: latestSess } = await sb
          .from("table_sessions")
          .select("*")
          .eq("id", currentSession.id)
          .maybeSingle<TableSession>();
        if (latestSess) Object.assign(currentSession, latestSess);
      }
    }
    
    return { session: mapTableSession(currentSession, currentSession.items), hotel, table, created: false };
  }

  if (hotel.status === "paused" || hotel.status === "suspended") {
    return { error: "paused" as const, hotel };
  }

  let retries = 0;
  while (retries < 3) {
    const { data: existingOpen } = await sb
      .from("table_sessions")
      .select("id, status")
      .eq("hotel_id", hotelId)
      .eq("table_number", tableNumber)
      .eq("status", "open")
      .maybeSingle();

    if (existingOpen) {
      const [itemsArr, fullSessionRes] = await Promise.all([
        getSessionItems(existingOpen.id),
        sb.from("table_sessions").select("*").eq("id", existingOpen.id).single<TableSession>(),
      ]);
      if (fullSessionRes.data) {
        return { session: mapTableSession(fullSessionRes.data, itemsArr), hotel, table, created: false };
      }
    }

    let discountPercent = 0;
    if (normalizedPhone) {
      discountPercent = await calculateLoyaltyDiscount(hotelId, normalizedPhone);
    }

    const isVirtualTakeaway = tableNumber >= 900000;

    const protectedNewSessionPhone = normalizedPhone
      ? tryProtectPhoneForCheckout(normalizedPhone)
      : null;

    const { data: newSession, error: sessionError } = await sb
      .from("table_sessions")
      .insert({ 
        ...(offlineId ? { id: offlineId } : {}),
        hotel_id: hotelId, 
        table_id: isVirtualTakeaway ? null : table.id, 
        table_number: tableNumber, 
        status: "open", 
        order_type: isVirtualTakeaway ? "takeaway" : "dine_in",
        order_number: null,
        customer_count: 1,
        subtotal: 0,
        tax_amount: 0,
        total: 0,
        discount_amount: 0,
        customer_name: customerName || null,
        customer_phone: normalizedPhone || null,
        customer_phone_hash: protectedNewSessionPhone?.ok ? protectedNewSessionPhone.phoneHash : null,
        discount_percent: discountPercent
      })
      .select("*")
      .single<TableSession>();

    if (newSession) {
      if (isVirtualTakeaway) {
        newSession.order_number = await assignOrderNumber(newSession.id);
      } else {
        await sb
          .from("restaurant_tables")
          .update({ current_session_id: newSession.id })
          .eq("id", table.id)
          .is("current_session_id", null);
      }
      return { session: mapTableSession(newSession, []), hotel, table, created: true };
    }

    if (sessionError?.code === "23505") {
      retries++;
      await new Promise((r) => setTimeout(r, 100 * retries));
      continue;
    }
    throw new Error("Failed to create session");
  }
  throw new Error("Failed to create session after retries");
}

export async function addItemToSession(
  sessionId: string,
  item: { menuItemId?: string; name: string; price: number; quantity: number },
  preVerifiedSession?: TableSession | null,
  skipRecalculate: boolean = false
) {
  const sb = admin();
  let session: TableSession;
  let hotel: Hotel | null = null;

  if (preVerifiedSession) {
    session = preVerifiedSession;
    const { data: hotelData } = await sb.from("hotels").select("*").eq("id", session.hotel_id).single<Hotel>();
    hotel = hotelData;
  } else {
    const { data: sessionData } = await sb.from("table_sessions").select("*, hotels(*)").eq("id", sessionId).single();
    if (!sessionData) throw new Error("Session not found");
    session = sessionData as TableSession;
    hotel = (sessionData as any).hotels as Hotel | null;
  }

  if (session.status !== "open" && session.status !== "draft") throw new Error("SESSION_NOT_OPEN");

  // Smart Kitchen Batching (Debounce Engine)
  // Check if the exact same item was added to this session within the last 60 seconds
  // and is still in a mutable state ("pending" or "preparing").
  let merged = false;
  if (item.menuItemId) {
    const { data: existingItems } = await sb
      .from("session_items")
      .select("id, quantity, added_at, status")
      .eq("session_id", sessionId)
      .eq("menu_item_id", item.menuItemId)
      .in("status", ["pending", "preparing"])
      .order("added_at", { ascending: false })
      .limit(1);

    if (existingItems && existingItems.length > 0) {
      const existing = existingItems[0];
      const addedTime = new Date(existing.added_at).getTime();
      const now = Date.now();
      
      // 60-second merge window
      if (now - addedTime <= 60000) {
        const newQuantity = Math.min(999, existing.quantity + item.quantity);
        const { error: updateErr } = await sb
          .from("session_items")
          .update({ 
            quantity: newQuantity,
            added_at: new Date().toISOString() // Refresh timestamp so the debounce window rolls forward
          })
          .eq("id", existing.id);
          
        if (updateErr) throw new Error(updateErr.message);
        merged = true;
      }
    }
  }

  // Fallback: If not merged, create a new row
  if (!merged) {
    const { error } = await sb.from("session_items").insert({
      session_id: sessionId,
      menu_item_id: item.menuItemId || null,
      name: item.name,
      price: item.price,
      quantity: item.quantity,
    });
    if (error) throw new Error(error.message);
  }
  
  if (skipRecalculate) return null;
  return recalculateSessionTotals(sessionId, hotel);
}

export async function removeItemFromSession(sessionId: string, itemId: string, hotelId: string) {
  const sb = admin();
  const { data: sessionData, error: sessionErr } = await sb
    .from("table_sessions")
    .select("*, hotels(*)")
    .eq("id", sessionId)
    .eq("hotel_id", hotelId)
    .single();

  if (sessionErr || !sessionData) throw new Error("Session not found");
  
  const session = sessionData as TableSession;
  if (session.status === "closed") throw new Error("Cannot modify closed session");
  if (session.verified_payment_id || (session.paid_amount_paise ?? 0) > 0) {
    throw new Error("Cannot modify session after online payment has been recorded");
  }
  
  const { error } = await sb.from("session_items").delete().eq("id", itemId).eq("session_id", sessionId);
  if (error) throw new Error(error.message);
  
  return recalculateSessionTotals(sessionId, (sessionData as any).hotels as Hotel);
}

export async function initiateCheckout(sessionId: string, preVerifiedSession?: TableSession | null, customerPhone?: string | null) {
  const sb = admin();
  let session: TableSession;
  let hotel: Hotel | null = null;
  let table: RestaurantTable | null = null;
  let items: SessionItem[] = [];

  if (preVerifiedSession) {
    session = preVerifiedSession;
    const [hotelRes, tableRes, itemsArr] = await Promise.all([
      sb.from("hotels").select("*").eq("id", session.hotel_id).single<Hotel>(),
      sb.from("restaurant_tables").select("*").eq("id", session.table_id).single<RestaurantTable>(),
      getSessionItems(sessionId),
    ]);
    hotel = hotelRes.data;
    table = tableRes.data;
    items = itemsArr;
  } else {
    const { data: sessionData, error } = await sb
      .from("table_sessions")
      .select(`*, hotels (*), restaurant_tables!table_sessions_table_id_fkey (*), session_items (*)`)
      .eq("id", sessionId).single();
    if (error || !sessionData) throw new Error("Session not found");
    session = sessionData as TableSession;
    items = (sessionData.session_items || []) as SessionItem[];
    hotel = (sessionData as any).hotels as Hotel | null;
    table = (sessionData as any).restaurant_tables as RestaurantTable | null;
  }

  // IDEMPOTENCY: If the session was already moved to checkout (e.g. offline replay fired
  // the checkout action twice, or the queue retried after a transient error), return it
  // gracefully instead of throwing. This is safe — the state only moves forward.
  if (session.status === "checkout_initiated" || session.status === "bill_printed") {
    return mapTableSession(session, items, hotel || undefined, table || undefined);
  }

  if (session.status !== "open") throw new Error("Session is not open for checkout");

  const normalizedPhoneParam =
    customerPhone === undefined ? undefined : normalizePhoneE164(customerPhone);
  const protectedCheckoutPhone = normalizedPhoneParam
    ? tryProtectPhoneForCheckout(normalizedPhoneParam)
    : null;

  const { data: updated, error: updateErr } = await sb
    .from("table_sessions")
    .update({ 
      status: "checkout_initiated",
      checkout_initiated_at: new Date().toISOString(),
      ...(normalizedPhoneParam
        ? {
            customer_phone: normalizedPhoneParam,
            ...(protectedCheckoutPhone?.ok ? { customer_phone_hash: protectedCheckoutPhone.phoneHash } : {}),
          }
        : {})
    })
    .eq("id", sessionId)
    .eq("status", "open")
    .select("*").single<TableSession>();

  if (updateErr || !updated) {
    // Race condition: another process already moved it to checkout_initiated — re-fetch and return gracefully
    const { data: refetched } = await sb.from("table_sessions").select("*").eq("id", sessionId).single<TableSession>();
    if (refetched && (refetched.status === "checkout_initiated" || refetched.status === "bill_printed")) {
      return mapTableSession(refetched, items, hotel || undefined, table || undefined);
    }
    throw new Error(updateErr?.message || "Failed to update session");
  }
  return mapTableSession(updated, items, hotel || undefined, table || undefined);
}


export async function printBill(sessionId: string) {
  const { data: sessionData, error } = await admin()
    .from("table_sessions")
    .select(`*, hotels (*), restaurant_tables!table_sessions_table_id_fkey (*), session_items (*)`)
    .eq("id", sessionId).single();

  if (error || !sessionData) throw new Error("Session not found");
  // Allow printing from open, checkout_initiated, or bill_printed — only block closed sessions
  if (sessionData.status === "closed") {
    throw new Error("Cannot print bill for a closed session.");
  }

  const items = (sessionData.session_items || []) as SessionItem[];
  const hotel = (sessionData as any).hotels as Hotel | null;
  const table = (sessionData as any).restaurant_tables as RestaurantTable | null;

  const { data: updated, error: updateErr } = await admin()
    .from("table_sessions")
    .update({ status: "bill_printed" })
    .eq("id", sessionId)
    // [L-1 FIX] Only update if currently in checkout_initiated state.
    // Avoids a redundant DB write if the waiter presses "Print Bill" twice.
    .eq("status", "checkout_initiated")
    .select("*")
    .maybeSingle<TableSession>();
    
  if (updateErr || !updated) {
    // If already bill_printed, just return the existing session data gracefully
    if (sessionData.status === "bill_printed") return mapTableSession(sessionData as TableSession, items, hotel || undefined, table || undefined);
    throw new Error(updateErr?.message || "Failed to update session");
  }
  return mapTableSession(updated, items, hotel || undefined, table || undefined);
}

export async function markAsPaid(
  sessionId: string,
  paymentMethod: "Cash" | "UPI" | "Card",
  preVerifiedSession?: TableSession | null,
  customerPhone?: string | null,
  onlinePayment?: {
    verifiedPaymentId: string;
    paidAmountPaise: number;
    paymentReference: string;
    expectedStatuses?: SessionStatus[];
  }
) {
  const sb = admin();
  let session: TableSession;
  let hotel: Hotel | null = null;
  let table: RestaurantTable | null = null;
  let items: SessionItem[] = [];

  if (preVerifiedSession) {
    session = preVerifiedSession;
    const [hotelRes, tableRes, itemsArr] = await Promise.all([
      sb.from("hotels").select("*").eq("id", session.hotel_id).single<Hotel>(),
      sb.from("restaurant_tables").select("*").eq("id", session.table_id).single<RestaurantTable>(),
      getSessionItems(sessionId),
    ]);
    hotel = hotelRes.data;
    table = tableRes.data;
    items = itemsArr;
  } else {
    const { data: sessionData, error } = await sb
      .from("table_sessions")
      .select(`*, hotels (*), restaurant_tables!table_sessions_table_id_fkey (*), session_items (*)`)
      .eq("id", sessionId).single();
    if (error || !sessionData) throw new Error("Session not found");
    session = sessionData as TableSession;
    items = (sessionData.session_items || []) as SessionItem[];
    hotel = (sessionData as any).hotels as Hotel | null;
    table = (sessionData as any).restaurant_tables as RestaurantTable | null;
  }

  // IDEMPOTENCY: If the session is already closed, return a special error that the
  // API route maps to a 409 Conflict. The offline sync queue discards 4xx responses,
  // so this prevents a double-close from crashing the replay.
  if (session.status === "closed") {
    throw new Error("ALREADY_CLOSED");
  }

  const now = new Date().toISOString();
  
  const shouldEraseOnClose = Boolean(session.erase_phone_on_close);
  const updatePayload: any = { status: "closed", payment_method: paymentMethod, closed_at: now, end_time: now };
  if (!shouldEraseOnClose && customerPhone !== undefined) {
    const normalizedPaidPhone = normalizePhoneE164(customerPhone);
    if (normalizedPaidPhone) {
      updatePayload.customer_phone = normalizedPaidPhone;
      const protectedPaidPhone = tryProtectPhoneForCheckout(normalizedPaidPhone);
      if (protectedPaidPhone.ok) {
        updatePayload.customer_phone_hash = protectedPaidPhone.phoneHash;
      }
    }
  }
  if (onlinePayment) {
    updatePayload.verified_payment_id = onlinePayment.verifiedPaymentId;
    updatePayload.paid_amount_paise = onlinePayment.paidAmountPaise;
    updatePayload.payment_reference = onlinePayment.paymentReference;
  }

  let updateQuery = sb
    .from("table_sessions")
    .update(updatePayload)
    .eq("id", sessionId)
    .eq("hotel_id", session.hotel_id)
    .neq("status", "closed");

  if (onlinePayment) {
    updateQuery = updateQuery.is("verified_payment_id", null);
    if (onlinePayment.expectedStatuses && onlinePayment.expectedStatuses.length > 0) {
      updateQuery = updateQuery.in("status", onlinePayment.expectedStatuses);
    }
  }

  // Win the conditional session update BEFORE clearing table pointer or running side effects.
  const updateSessionRes = await updateQuery.select("*").maybeSingle();

  const closed = updateSessionRes.data as TableSession | null;
  if (updateSessionRes.error) throw new Error(updateSessionRes.error?.message || "Failed to close session");
  if (!closed) {
    throw new Error("ALREADY_CLOSED");
  }

  if (session.table_id) {
    const { error: tableClearErr } = await sb
      .from("restaurant_tables")
      .update({ current_session_id: null })
      .eq("id", session.table_id)
      .eq("current_session_id", sessionId);
    if (tableClearErr) {
      throw new Error(tableClearErr.message || "Failed to release table");
    }
  }

  // Deduct Inventory asynchronously (don't block the checkout)
  if (hotel?.id) {
    deductInventoryForSession(hotel.id, items).catch(e => console.error("Inventory deduction failed:", e));
  }

  // Process Loyalty Points & WhatsApp bill (skipped if session was flagged erase_phone_on_close)
  const finalPhone = shouldEraseOnClose ? null : (closed.customer_phone || session.customer_phone);
  if (finalPhone) {
    await processLoyaltyOnCheckout(
      session.hotel_id,
      finalPhone,
      Number(session.discount_percent || 0),
      Number(closed.total || 0),
      sb,
      closed.id
    );
  }

  // Enqueue WhatsApp bill via transactional outbox (strictly 1 per session, non-blocking)
  if (hotel?.whatsapp_bill_enabled && finalPhone) {
    enqueueAndKickWhatsappBill({
      sessionId: closed.id,
      hotelId: session.hotel_id,
      hotel,
      session: closed,
      phoneNumber: finalPhone,
      orderNumber: closed.order_number,
      total: Number(closed.total || 0),
      orderType: closed.order_type ?? session.order_type,
      paymentMethod,
    });
  }

  // Update Cash Register for Cash payments asynchronously
  if (paymentMethod === "Cash") {
    sb.from("cash_registers")
      .select("id")
      .eq("hotel_id", session.hotel_id)
      .eq("status", "open")
      .maybeSingle()
      .then(({ data: reg }) => {
        if (reg) {
          sb.from("cash_register_logs").insert({
            register_id: reg.id,
            type: "sale",
            amount: Number(closed.total || 0),
            reason: `Order #${closed.order_number || closed.id.substring(0,6)}`
          }).then(({ error }) => {
            if (error) console.error("Cash log failed:", error);
          });
        }
      });
  }

  return mapTableSession(closed, items, hotel || undefined, table || undefined);
}

export function getTableStatus(
  currentSession: { status: SessionStatus } | null | undefined
): "free" | "occupied" | "checkout" {
  if (!currentSession) return "free";
  if (currentSession.status === "open") return "occupied";
  if (currentSession.status === "checkout_initiated" || currentSession.status === "bill_printed") return "checkout";
  return "free";
}

const cleanupLastRun = new Map<string, number>();
const cleanupInFlight = new Map<string, Promise<void>>();

export async function autoCleanupSessions(hotelId: string) {
  const inFlight = cleanupInFlight.get(hotelId);
  if (inFlight) return inFlight;

  const lastRun = cleanupLastRun.get(hotelId) || 0;
  if (Date.now() - lastRun < 60_000) return;

  const operation = runAutoCleanup(hotelId);
  cleanupInFlight.set(hotelId, operation);
  try {
    await operation;
    cleanupLastRun.set(hotelId, Date.now());
  } finally {
    cleanupInFlight.delete(hotelId);
  }
}

async function runAutoCleanup(hotelId: string) {
  const sb = admin();
  const now = Date.now();
  // 2. Auto-cancel unpaid QS orders abandoned for 10 minutes.
  // start_time is reset when the customer initiates checkout (confirmQuickServiceOrder),
  // so this strictly means 10 minutes from the time they clicked "Pay Online".
  const tenMinsAgo = new Date(now - 10 * 60 * 1000).toISOString();
  const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  const sixHoursAgo = new Date(now - 6 * 60 * 60 * 1000).toISOString();

  // 0. Quick Service (no table) ready orders forgotten for 5 mins are auto-collected.
  // Aggregator and manually-created takeaway orders always require explicit collection.
  const fiveMinsAgo = new Date(now - 5 * 60 * 1000).toISOString();
  await Promise.all([
    sb.from("table_sessions")
      .update({ status: "closed", closed_at: new Date().toISOString() })
      .eq("hotel_id", hotelId)
      .eq("status", "ready_for_pickup")
      .eq("order_type", "direct")
      .is("table_number", null)
      .lt("start_time", fiveMinsAgo),

    // 1. Unpaid virtual-takeaway ready orders are never auto-closed: staff must collect payment
    // and explicitly mark them collected. Only PAID ones left uncollected for 6h are closed.
    sb.from("table_sessions")
      .update({ status: "closed", closed_at: new Date().toISOString(), end_time: new Date().toISOString() })
      .eq("hotel_id", hotelId)
      .eq("status", "ready_for_pickup")
      .gte("table_number", 900000)
      .not("payment_method", "is", null)
      .lt("start_time", sixHoursAgo),

    // 1b. QR takeaway (virtual table) sessions that were opened but never got a single item.
    sb.from("table_sessions")
      .update({ status: "cancelled", closed_at: new Date().toISOString(), cancelled_by: "auto_cleanup" })
      .eq("hotel_id", hotelId)
      .gte("table_number", 900000)
      .eq("status", "open")
      .eq("subtotal", 0)
      .lt("start_time", twoHoursAgo),

    // 2. Auto-cancel unpaid QS orders abandoned for 10 mins (respect payment_started_at if set)
    sb.from("table_sessions")
      .update({ status: "cancelled", closed_at: new Date().toISOString(), cancelled_by: "auto_cleanup" })
      .eq("hotel_id", hotelId)
      .eq("status", "payment_pending")
      .or(`and(payment_started_at.is.null,start_time.lt.${tenMinsAgo}),payment_started_at.lt.${tenMinsAgo}`),

    // 3. Auto-discard stale drafts that were never submitted
    sb.from("table_sessions")
      .update({ status: "cancelled", closed_at: new Date().toISOString(), cancelled_by: "auto_cleanup" })
      .eq("hotel_id", hotelId)
      .eq("status", "draft")
      .lt("start_time", twoHoursAgo),
  ]);
}

export async function getOrCreateQuickServiceSession(hotelId: string, expectedSessionId?: string | null, orderType: 'direct' | 'takeaway' = 'direct') {
  const sb = admin();
  const hotelRes = await sb.from("hotels").select("*").eq("id", hotelId).single<Hotel>();
  const hotel = hotelRes.data;
  if (!hotel) throw new Error("Hotel not found");

  if (hotel.status === "paused" || hotel.status === "suspended") {
    return { error: "paused" as const, hotel };
  }

  if (expectedSessionId) {
    const { data: currentSession } = await sb
      .from("table_sessions")
      .select("*")
      .eq("id", expectedSessionId)
      .maybeSingle<TableSession>();

    if (currentSession) {
      if (currentSession.status === "closed" || currentSession.status === "ready_for_pickup") {
        return { error: "session_closed" as const, hotel };
      }
      const items = await getSessionItems(currentSession.id);
      return { session: mapTableSession(currentSession, items), hotel, created: false };
    }
  }

  // Create new draft session
  const { data: newSession, error: sessionError } = await sb
    .from("table_sessions")
    .insert({ 
      hotel_id: hotelId, 
      status: "draft", 
      customer_count: 1,
      subtotal: 0,
      tax_amount: 0,
      total: 0,
      discount_amount: 0,
      order_type: orderType
    })
    .select("*")
    .single<TableSession>();

  if (!newSession) throw new Error(sessionError?.message || "Failed to create quick service session");
  return { session: mapTableSession(newSession, []), hotel, created: true };
}

export async function createStandaloneSession(
  hotelId: string,
  orderType: "takeaway" | "delivery" | "zomato" | "swiggy" | "direct",
  details?: {
    customerName?: string;
    customerPhone?: string;
    customerAddress?: string;
    deliveryPartnerName?: string;
    externalOrderId?: string;
  }
) {
  const sb = admin();
  const externalOrderId = details?.externalOrderId?.trim() || null;

  async function findExistingOrder() {
    if (!externalOrderId) return null;
    const { data, error } = await sb
      .from("table_sessions")
      .select("*, session_items(*)")
      .eq("hotel_id", hotelId)
      .eq("order_type", orderType)
      .eq("external_order_id", externalOrderId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return data;
  }

  const [{ data: hotel }, existingOrder] = await Promise.all([
    sb.from("hotels").select("*").eq("id", hotelId).single<Hotel>(),
    findExistingOrder(),
  ]);
  if (!hotel) throw new Error("Hotel not found");

  if (existingOrder) {
    return {
      session: mapTableSession(existingOrder as TableSession, existingOrder.session_items || []),
      hotel,
      created: false,
    };
  }

  if (hotel.status === "paused" || hotel.status === "suspended") {
    return { error: "paused" as const, hotel };
  }

  const standalonePhone = normalizePhoneE164(details?.customerPhone) || null;
  const protectedStandalonePhone = standalonePhone
    ? tryProtectPhoneForCheckout(standalonePhone)
    : null;

  // Win row INSERT before assigning daily order number so duplicate external_order_id never skips numbers
  const { data: newSession, error: createError } = await sb.from("table_sessions").insert({
    hotel_id: hotelId,
    table_id: null,
    table_number: null,
    status: "open",
    subtotal: 0,
    tax_amount: 0,
    total: 0,
    discount_amount: 0,
    customer_count: 1,
    order_number: null,
    order_type: orderType,
    customer_name: details?.customerName || null,
    customer_phone: standalonePhone,
    customer_phone_hash: protectedStandalonePhone?.ok ? protectedStandalonePhone.phoneHash : null,
    customer_address: details?.customerAddress || null,
    delivery_partner_name: details?.deliveryPartnerName || null,
    external_order_id: externalOrderId,
  }).select().single();

  if (createError?.code === "23505") {
    const concurrentOrder = await findExistingOrder();
    if (concurrentOrder) {
      return {
        session: mapTableSession(concurrentOrder as TableSession, concurrentOrder.session_items || []),
        hotel,
        created: false,
      };
    }
  }

  if (createError || !newSession) {
    throw new Error(createError?.message || "Failed to create session");
  }

  newSession.order_number = await assignOrderNumber(newSession.id);

  return { session: mapTableSession(newSession as TableSession, []), hotel, created: true };
}

export async function confirmQuickServiceOrder(sessionId: string, paymentMethod: "Cash" | "UPI" | "Card") {
  const sb = admin();
  const { data: sessionData, error } = await sb.from("table_sessions").select("*, hotels(*)").eq("id", sessionId).single();
  if (error || !sessionData) throw new Error("Session not found");
  
  if (sessionData.status !== "draft") throw new Error("Session is not in draft status");

  const hotel = (sessionData as any).hotels as Hotel;
  const items = await getSessionItems(sessionId);

  // We explicitly DO NOT assign order_number here to prevent "ghost" orders from skipping numbers.
  // order_number will be assigned later when payment is successfully confirmed.

  // Reset start_time so the 10-minute auto-cancel window starts from checkout time
  const { data: updated, error: updateErr } = await sb
    .from("table_sessions")
    .update({ 
      status: "payment_pending", 
      payment_method: paymentMethod, 
      start_time: new Date().toISOString()
    })
    .eq("id", sessionId)
    .eq("status", "draft")
    .select("*").single<TableSession>();
    
  if (updateErr || !updated) throw new Error(updateErr?.message || "Failed to confirm order");
  return mapTableSession(updated, items, hotel);
}

export async function assignOrderNumber(sessionId: string) {
  const sb = admin();
  const { data: orderNumber, error: rpcError } = await sb.rpc(
    "assign_session_order_number_atomic",
    { p_session_id: sessionId }
  );
  if (rpcError || orderNumber === null || orderNumber === undefined) {
    throw new Error("Failed to assign order number: " + (rpcError?.message || "unknown error"));
  }
  return Number(orderNumber);
}

/** Loyalty & Customer CRM Helpers (dual-read/write, non-blocking on missing crypto config) */

async function findActiveCustomerByPhone(
  sb: any,
  hotelId: string,
  normalizedE164: string,
  phoneHash: string | null
) {
  if (phoneHash) {
    const { data: byHash } = await sb
      .from("customers")
      .select("*")
      .eq("hotel_id", hotelId)
      .eq("phone_hash", phoneHash)
      .is("deleted_at", null)
      .maybeSingle();
    if (byHash) return byHash;
  }

  const { data: byLegacyPhone } = await sb
    .from("customers")
    .select("*")
    .eq("hotel_id", hotelId)
    .eq("phone", normalizedE164)
    .is("deleted_at", null)
    .maybeSingle();
  return byLegacyPhone || null;
}

export async function calculateLoyaltyDiscount(
  hotelId: string,
  phone: string,
  sbOverride?: any
): Promise<number> {
  try {
    const normalized = normalizePhoneE164(phone);
    if (!normalized) return 0;

    const protectedPhone = tryProtectPhoneForCheckout(normalized);
    const sb = sbOverride ?? admin();
    const customer = await findActiveCustomerByPhone(
      sb,
      hotelId,
      normalized,
      protectedPhone.ok ? protectedPhone.phoneHash : null
    );

    if (!customer) return 0;

    const currentMonthStr = new Date().toISOString().slice(0, 7);
    let currentMonthlyVisits = customer.monthly_visits || 0;
    if (customer.current_month !== currentMonthStr) {
      currentMonthlyVisits = 0;
    }

    if (currentMonthlyVisits >= 10) return 20; // 20% VIP
    if (customer.cycle_visits >= 1) return 5; // 5% Repeating
    return 0;
  } catch (err) {
    console.error("[loyalty] calculateLoyaltyDiscount error:", err);
    return 0;
  }
}

export async function processLoyaltyOnCheckout(
  hotelId: string,
  phone: string,
  discountApplied: number,
  totalSpent: number,
  sbOverride?: any,
  sessionId?: string
) {
  try {
    const protectedPhone = tryProtectPhoneForCheckout(phone);
    if (!protectedPhone.ok) {
      // Never fail checkout/table release if phone encryption secrets are not configured
      return;
    }

    const sb = sbOverride ?? admin();
    const currentMonthStr = new Date().toISOString().slice(0, 7);

    if (sessionId && typeof sb?.rpc === "function") {
      const { error: rpcErr } = await sb.rpc("process_loyalty_checkout_atomic", {
        p_session_id: sessionId,
        p_hotel_id: hotelId,
        p_phone: protectedPhone.normalizedE164,
        p_phone_enc: protectedPhone.phoneEnc,
        p_phone_hash: protectedPhone.phoneHash,
        p_phone_last4: protectedPhone.phoneLast4,
        p_discount_applied: discountApplied,
        p_total_spent: totalSpent,
        p_current_month: currentMonthStr,
      });
      if (rpcErr) {
        console.error("[loyalty] process_loyalty_checkout_atomic error:", rpcErr);
      }
      return;
    }

    const customer = await findActiveCustomerByPhone(
      sb,
      hotelId,
      protectedPhone.normalizedE164,
      protectedPhone.phoneHash
    );

    if (!customer) {
      // Do not recreate CRM contact rows when permanently erased or opted out via tombstone
      const blocked = await hasHotelOptOutOrErasureTombstone(
        sb,
        hotelId,
        protectedPhone.phoneHash
      ).catch(() => false);
      if (blocked) {
        return;
      }

      // Dual-write legacy phone alongside encrypted/hashed fields during Phase 1
      await sb.from("customers").insert({
        hotel_id: hotelId,
        phone: protectedPhone.normalizedE164,
        phone_enc: protectedPhone.phoneEnc,
        phone_hash: protectedPhone.phoneHash,
        phone_last4: protectedPhone.phoneLast4,
        name: null,
        cycle_visits: 1,
        monthly_visits: 1,
        current_month: currentMonthStr,
        total_visits: 1,
        total_spent: totalSpent
      });
      return;
    }

    let newMonthlyVisits = customer.monthly_visits || 0;
    if (customer.current_month !== currentMonthStr) {
      newMonthlyVisits = 0;
    }
    newMonthlyVisits += 1;

    let newCycleVisits = customer.cycle_visits + 1;

    // [M-4 FIX] Changed > 10 to >= 10 to match the discount threshold in calculateLoyaltyDiscount.
    // Previously, customers who hit exactly 10 visits got the 20% discount but the cycle
    // never reset, so they received 20% off indefinitely.
    if (discountApplied === 20 && newMonthlyVisits >= 10) {
      newMonthlyVisits = 0; // Reset VIP cycle after claim
    } else if (discountApplied === 5) {
      newCycleVisits = 0; // Reset normal cycle
    }

    await sb.from("customers").update({
      phone: protectedPhone.normalizedE164,
      phone_enc: protectedPhone.phoneEnc,
      phone_hash: protectedPhone.phoneHash,
      phone_last4: protectedPhone.phoneLast4,
      cycle_visits: newCycleVisits,
      monthly_visits: newMonthlyVisits,
      current_month: currentMonthStr,
      total_visits: customer.total_visits + 1,
      total_spent: Number(customer.total_spent || 0) + totalSpent,
      last_visit_date: new Date().toISOString()
    }).eq("id", customer.id);
  } catch (err) {
    console.error("[loyalty] processLoyaltyOnCheckout error (non-blocking):", err);
  }
}

/**
 * Records explicit promotional WhatsApp opt-in for a normalized `(hotelId, e164Phone)`.
 * Never overwrites a permanent opt-out (`whatsapp_opt_out = true`) or opt-out/erasure tombstone.
 */
export async function recordCustomerWhatsappOptIn(
  input: {
    hotelId: string;
    phoneNumber?: string | null;
    customerName?: string | null;
    source: "dine_in" | "quick_service" | "staff";
  },
  sbOverride?: any
): Promise<{ recorded: boolean; optedOutBlocked?: boolean }> {
  try {
    if (!input.hotelId || !input.phoneNumber) {
      return { recorded: false };
    }
    const protectedPhone = tryProtectPhoneForCheckout(input.phoneNumber);
    if (!protectedPhone.ok) {
      return { recorded: false };
    }

    const sb = sbOverride ?? admin();
    const tombstoneBlocked = await hasHotelOptOutOrErasureTombstone(
      sb,
      input.hotelId,
      protectedPhone.phoneHash
    ).catch(() => false);

    if (tombstoneBlocked) {
      return { recorded: false, optedOutBlocked: true };
    }

    const existing = await findActiveCustomerByPhone(
      sb,
      input.hotelId,
      protectedPhone.normalizedE164,
      protectedPhone.phoneHash
    );

    if (existing?.whatsapp_opt_out) {
      return { recorded: false, optedOutBlocked: true };
    }

    const nowIso = new Date().toISOString();
    if (existing?.id) {
      await sb
        .from("customers")
        .update({
          phone: protectedPhone.normalizedE164,
          phone_enc: protectedPhone.phoneEnc,
          phone_hash: protectedPhone.phoneHash,
          phone_last4: protectedPhone.phoneLast4,
          whatsapp_opt_in: true,
          whatsapp_opt_in_at: nowIso,
          whatsapp_opt_in_source: input.source,
          ...(input.customerName && !existing.name ? { name: input.customerName.trim() } : {}),
        })
        .eq("id", existing.id);
      return { recorded: true };
    }

    await sb.from("customers").insert({
      hotel_id: input.hotelId,
      phone: protectedPhone.normalizedE164,
      phone_enc: protectedPhone.phoneEnc,
      phone_hash: protectedPhone.phoneHash,
      phone_last4: protectedPhone.phoneLast4,
      source: input.source === "staff" ? "pos" : input.source,
      name: input.customerName ? input.customerName.trim() : null,
      cycle_visits: 0,
      monthly_visits: 0,
      current_month: nowIso.slice(0, 7),
      total_visits: 0,
      total_spent: 0,
      whatsapp_opt_in: true,
      whatsapp_opt_in_at: nowIso,
      whatsapp_opt_in_source: input.source,
      whatsapp_opt_out: false,
    });

    return { recorded: true };
  } catch (err) {
    console.error("[loyalty] recordCustomerWhatsappOptIn error (non-blocking):", err);
    return { recorded: false };
  }
}

