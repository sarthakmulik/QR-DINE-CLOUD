import { NextRequest, NextResponse } from "next/server";
import QRCode from "qrcode";
import { requireHotelOwner, getAuthErrorStatus } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { getDineUrl } from "@/lib/utils";
import { getTableSignature } from "@/lib/crypto";
import type { RestaurantTable } from "@/lib/types";

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ tableId: string }> }
) {
  try {
    const { hotelId } = await requireHotelOwner();
    const { tableId } = await params;
    const body = await req.json();
    const sb = createAdminClient();

    // Check if the table exists and belongs to the hotel
    const { data: existing } = await sb
      .from("restaurant_tables")
      .select("*")
      .eq("id", tableId)
      .eq("hotel_id", hotelId)
      .maybeSingle<RestaurantTable>();

    if (!existing) {
      return NextResponse.json({ error: "Table not found" }, { status: 404 });
    }

    const updates: Record<string, any> = {};

    if (body.tableNumber !== undefined) {
      const tableNumber = parseInt(body.tableNumber);
      if (isNaN(tableNumber) || tableNumber <= 0) {
        return NextResponse.json({ error: "Table number must be a positive integer" }, { status: 400 });
      }

      // Check if another table with this number already exists for this hotel
      const { data: duplicate } = await sb
        .from("restaurant_tables")
        .select("id")
        .eq("hotel_id", hotelId)
        .eq("table_number", tableNumber)
        .neq("id", tableId)
        .maybeSingle();

      if (duplicate) {
        return NextResponse.json({ error: "Table number already exists" }, { status: 400 });
      }

      updates.table_number = tableNumber;

      // Regenerate QR code for the new table number
      const baseDineUrl = getDineUrl(hotelId, tableNumber);
      const signature = getTableSignature(hotelId, tableNumber);
      const dineUrl = `${baseDineUrl}?sign=${signature}`;
      const qrCodeDataUrl = await QRCode.toDataURL(dineUrl, {
        width: 300,
        margin: 2,
      });
      updates.qr_code_url = qrCodeDataUrl;
    }

    if (body.label !== undefined) {
      updates.label = String(body.label || "").trim() || `Table ${body.tableNumber || existing.table_number}`;
    }

    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: "No fields to update" }, { status: 400 });
    }

    const { data: updated, error } = await sb
      .from("restaurant_tables")
      .update(updates)
      .eq("id", tableId)
      .select("*")
      .single<RestaurantTable>();

    if (error) throw error;

    const finalTableNumber = updated.table_number;
    const baseDineUrl = getDineUrl(hotelId, finalTableNumber);
    const signature = getTableSignature(hotelId, finalTableNumber);
    const dineUrl = `${baseDineUrl}?sign=${signature}`;

    return NextResponse.json({
      id: updated.id,
      hotelId: updated.hotel_id,
      tableNumber: updated.table_number,
      label: updated.label,
      qrCodeUrl: updated.qr_code_url,
      dineUrl,
    });
  } catch (e) {
    console.error("[Edit Table]", e);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to update table" },
      { status: getAuthErrorStatus(e) }
    );
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ tableId: string }> }
) {
  try {
    const { hotelId } = await requireHotelOwner();
    const { tableId } = await params;
    const sb = createAdminClient();

    // Verify table exists and belongs to this hotel
    const { data: existing } = await sb
      .from("restaurant_tables")
      .select("id, table_number, current_session_id")
      .eq("id", tableId)
      .eq("hotel_id", hotelId)
      .maybeSingle();

    if (!existing) {
      return NextResponse.json({ error: "Table not found" }, { status: 404 });
    }

    // Block deletion if this table has an active/pending session or unresolved payment issue
    const { data: blockingSessions } = await sb
      .from("table_sessions")
      .select("id, status")
      .eq("hotel_id", hotelId)
      .or(`table_id.eq.${tableId},table_number.eq.${existing.table_number}`)
      .in("status", [
        "draft",
        "payment_pending",
        "open",
        "checkout_initiated",
        "bill_printed",
        "ready_for_pickup",
      ])
      .limit(1);

    if (blockingSessions && blockingSessions.length > 0) {
      return NextResponse.json(
        {
          error:
            "Cannot delete this table because it has an open session or payment pending. Close or settle the order first.",
        },
        { status: 409 }
      );
    }

    const { data: tableSessions } = await sb
      .from("table_sessions")
      .select("id")
      .eq("hotel_id", hotelId)
      .or(`table_id.eq.${tableId},table_number.eq.${existing.table_number}`);

    const sessionIds = (tableSessions || []).map((s: { id: string }) => s.id);
    if (sessionIds.length > 0) {
      const { data: unresolvedAttempts } = await sb
        .from("payment_attempts")
        .select("id, status")
        .eq("hotel_id", hotelId)
        .in("session_id", sessionIds)
        .in("status", ["authorized", "refund_required", "mismatch_pending"])
        .limit(1);

      if (unresolvedAttempts && unresolvedAttempts.length > 0) {
        return NextResponse.json(
          {
            error:
              "Cannot delete this table because one of its sessions has an unresolved payment mismatch or refund. Resolve it from the dashboard first.",
          },
          { status: 409 }
        );
      }
    }

    // Delete table (payment_attempts rows survive with session_id SET NULL)
    const { error } = await sb
      .from("restaurant_tables")
      .delete()
      .eq("id", tableId)
      .eq("hotel_id", hotelId);

    if (error) throw error;

    return NextResponse.json({ success: true });
  } catch (e) {
    console.error("[Delete Table]", e);
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to delete table" },
      { status: getAuthErrorStatus(e) }
    );
  }
}
