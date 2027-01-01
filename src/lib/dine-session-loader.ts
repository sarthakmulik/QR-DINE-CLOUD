import { verifyTableSignature } from "./crypto";
import {
  mapMenuItem,
  mapPublicHotel,
  mapTableSession,
  sanitizePublicTableSession,
  type Hotel,
  type MenuCategory,
  type MenuItem,
  type RestaurantTable,
  type SessionItem,
  type TableSession,
} from "./types";
import { isPromotionsFeatureEnabled } from "./whatsapp-promotions";

export async function loadDineTableState(input: {
  sb: any;
  hotelId: string;
  tableNumber: number;
  sessionOnly: boolean;
  signature: string | null;
}): Promise<{ status: number; body: any }> {
  const { sb, hotelId, tableNumber, sessionOnly, signature } = input;

  if (isNaN(tableNumber)) {
    return { status: 400, body: { error: "Invalid table" } };
  }

  // Parallel: hotel + table (+ promotions flag on BOTH paths)
  if (!sessionOnly) {
    const [hotelRes, tableRes, categoriesRes, itemsRes, promotionsFeatureEnabled] =
      await Promise.all([
        sb.from("hotels").select("*").eq("id", hotelId).maybeSingle(),
        sb
          .from("restaurant_tables")
          .select("*")
          .eq("hotel_id", hotelId)
          .eq("table_number", tableNumber)
          .maybeSingle(),
        sb
          .from("menu_categories")
          .select("*")
          .eq("hotel_id", hotelId)
          .order("sort_order", { ascending: true }),
        sb
          .from("menu_items")
          .select("*")
          .eq("hotel_id", hotelId)
          .eq("is_available", true)
          .order("name", { ascending: true }),
        isPromotionsFeatureEnabled(sb),
      ]);

    const hotel = hotelRes.data as Hotel | null;
    if (!hotel) return { status: 404, body: { error: "Restaurant not found" } };

    // Cryptographic Anti-Tampering Check
    if (hotel.secure_qr && !verifyTableSignature(hotelId, tableNumber, signature)) {
      return { status: 403, body: { error: "invalid_qr" } };
    }

    if (hotel.status === "paused" || hotel.status === "suspended") {
      return {
        status: 403,
        body: { error: "paused", hotel: mapPublicHotel(hotel, { promotionsFeatureEnabled }) },
      };
    }

    const categories = (categoriesRes.data || []) as MenuCategory[];
    const items = (itemsRes.data || []) as MenuItem[];
    const itemsByCategoryId: Record<string, MenuItem[]> = {};
    for (const item of items) {
      if (!itemsByCategoryId[item.category_id]) itemsByCategoryId[item.category_id] = [];
      itemsByCategoryId[item.category_id].push(item);
    }
    const categoriesWithItems = categories.map((cat) => ({
      id: cat.id,
      name: cat.name,
      items: (itemsByCategoryId[cat.id] || []).map(mapMenuItem),
    }));

    const isVirtualTakeaway = tableNumber >= 900000;

    let table = tableRes.data as RestaurantTable | null;
    if (!table) {
      if (isVirtualTakeaway) {
        table = {
          id: `virtual-${tableNumber}`,
          hotel_id: hotelId,
          table_number: tableNumber,
          label: `Takeaway #${tableNumber - 900000}`,
        } as RestaurantTable;
      } else {
        const { data: created, error } = await sb
          .from("restaurant_tables")
          .insert({ hotel_id: hotelId, table_number: tableNumber, label: `Table ${tableNumber}` })
          .select("*")
          .single();
        if (error || !created) return { status: 500, body: { error: "Failed to create table" } };
        table = created as RestaurantTable;
      }
    }

    let activeSession = null;
    if (isVirtualTakeaway) {
      const { data: sessionWithItems } = await sb
        .from("table_sessions")
        .select("*, session_items(*)")
        .eq("hotel_id", hotelId)
        .eq("table_number", tableNumber)
        .not("status", "in", "(closed,cancelled)")
        .order("start_time", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (sessionWithItems) {
        activeSession = sanitizePublicTableSession(
          mapTableSession(
            sessionWithItems as TableSession,
            (sessionWithItems.session_items || []) as SessionItem[]
          )
        );
      }
    } else if (table.current_session_id) {
      const { data: sessionWithItems } = await sb
        .from("table_sessions")
        .select("*, session_items(*)")
        .eq("id", table.current_session_id)
        .maybeSingle();
      if (sessionWithItems && sessionWithItems.status !== "closed") {
        activeSession = sanitizePublicTableSession(
          mapTableSession(
            sessionWithItems as TableSession,
            (sessionWithItems.session_items || []) as SessionItem[]
          )
        );
      }
    }

    const mappedHotel = mapPublicHotel(hotel, { promotionsFeatureEnabled });
    if (activeSession) {
      if (activeSession.status === "checkout_initiated" || activeSession.status === "bill_printed") {
        return {
          status: 200,
          body: {
            error: "checkout",
            hotel: mappedHotel,
            session: activeSession,
            categories: categoriesWithItems,
          },
        };
      }
      return {
        status: 200,
        body: { hotel: mappedHotel, session: activeSession, categories: categoriesWithItems },
      };
    }
    return {
      status: 200,
      body: { hotel: mappedHotel, session: null, categories: categoriesWithItems },
    };
  }

  // sessionOnly path — hotel + table + promotions feature flag
  const [hotelRes, tableRes, promotionsFeatureEnabled] = await Promise.all([
    sb.from("hotels").select("*").eq("id", hotelId).maybeSingle(),
    sb
      .from("restaurant_tables")
      .select("*")
      .eq("hotel_id", hotelId)
      .eq("table_number", tableNumber)
      .maybeSingle(),
    isPromotionsFeatureEnabled(sb),
  ]);

  const hotel = hotelRes.data as Hotel | null;
  if (!hotel) return { status: 404, body: { error: "Restaurant not found" } };

  // Cryptographic Anti-Tampering Check
  if (hotel.secure_qr && !verifyTableSignature(hotelId, tableNumber, signature)) {
    return { status: 403, body: { error: "invalid_qr" } };
  }

  const mappedHotel = mapPublicHotel(hotel, { promotionsFeatureEnabled });

  if (hotel.status === "paused" || hotel.status === "suspended") {
    return { status: 403, body: { error: "paused", hotel: mappedHotel } };
  }

  const table = tableRes.data as RestaurantTable | null;
  if (!table) {
    return { status: 200, body: { hotel: mappedHotel, session: null, categories: [] } };
  }

  let activeSession = null;
  if (table.current_session_id) {
    const { data: sessionWithItems } = await sb
      .from("table_sessions")
      .select("*, session_items(*)")
      .eq("id", table.current_session_id)
      .maybeSingle();
    if (sessionWithItems && sessionWithItems.status !== "closed") {
      activeSession = sanitizePublicTableSession(
        mapTableSession(
          sessionWithItems as TableSession,
          (sessionWithItems.session_items || []) as SessionItem[]
        )
      );
    }
  }

  if (activeSession) {
    if (activeSession.status === "checkout_initiated" || activeSession.status === "bill_printed") {
      return {
        status: 200,
        body: { error: "checkout", hotel: mappedHotel, session: activeSession, categories: [] },
      };
    }
    return { status: 200, body: { hotel: mappedHotel, session: activeSession, categories: [] } };
  }
  return { status: 200, body: { hotel: mappedHotel, session: null, categories: [] } };
}
