import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyTableSignature } from "@/lib/crypto";
import { mapTableSession, sanitizePublicTableSession } from "@/lib/types";
import type { SessionItem, TableSession } from "@/lib/types";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ hotelId: string; tableNumber: string }> }
) {
  try {
    const { hotelId, tableNumber: tableNumStr } = await params;
    const tableNumber = parseInt(tableNumStr, 10);
    const body = await req.json();
    const { code } = body;

    if (isNaN(tableNumber)) {
      return NextResponse.json({ error: "Invalid table" }, { status: 400 });
    }

    const { searchParams } = new URL(req.url);
    const signature = searchParams.get("sign");

    const sb = createAdminClient();

    const [tableRes, hotelRes] = await Promise.all([
      sb
        .from("restaurant_tables")
        .select("current_session_id")
        .eq("hotel_id", hotelId)
        .eq("table_number", tableNumber)
        .maybeSingle(),
      sb.from("hotels").select("plan, secure_qr").eq("id", hotelId).maybeSingle(),
    ]);

    const hotel = hotelRes.data;
    if (!hotel) {
      return NextResponse.json({ error: "Restaurant not found" }, { status: 404 });
    }

    if (hotel.secure_qr && !verifyTableSignature(hotelId, tableNumber, signature)) {
      return NextResponse.json({ error: "invalid_qr" }, { status: 403 });
    }

    let sessionId: string | null = null;
    const isVirtualTakeaway = tableNumber >= 900000;

    if (isVirtualTakeaway) {
      const { data: session } = await sb
        .from("table_sessions")
        .select("id")
        .eq("hotel_id", hotelId)
        .eq("table_number", tableNumber)
        .not("status", "in", "(closed,cancelled)")
        .order("start_time", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (session) sessionId = session.id;
    } else {
      const table = tableRes.data;
      if (table?.current_session_id) {
        sessionId = table.current_session_id;
      }
    }

    if (!sessionId) {
      return NextResponse.json({ error: "No active session on this table" }, { status: 400 });
    }

    const trimmedCode = code ? String(code).trim().toUpperCase() : "";
    if (trimmedCode && (hotel.plan || "basic").toLowerCase() === "basic") {
      return NextResponse.json({ error: "Coupons are not enabled on this plan." }, { status: 403 });
    }

    const { data: rpcRows, error: rpcErr } = await sb.rpc("apply_session_coupon_atomic", {
      p_session_id: sessionId,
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

    const mapped = mapTableSession(
      row.session_row as TableSession,
      (row.items_rows || []) as SessionItem[]
    );
    return NextResponse.json(sanitizePublicTableSession(mapped));
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to apply coupon" },
      { status: 500 }
    );
  }
}
