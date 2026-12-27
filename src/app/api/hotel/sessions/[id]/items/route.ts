import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { addItemToSession } from "@/lib/session-service";
import type { TableSession } from "@/lib/types";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { hotelId } = await requireHotelOwner();
    const { id } = await params;
    const body = await req.json();

    const { data: session } = await createAdminClient()
      .from("table_sessions")
      .select("*")
      .eq("id", id)
      .eq("hotel_id", hotelId)
      .maybeSingle<TableSession>();

    if (!session) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const updated = await addItemToSession(id, {
      menuItemId: body.menuItemId,
      name: body.name,
      price: parseFloat(body.price),
      quantity: parseInt(body.quantity) || 1,
    }, session);

    return NextResponse.json(updated);
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed to add item" },
      { status: getAuthErrorStatus(e, 400) }
    );
  }
}
