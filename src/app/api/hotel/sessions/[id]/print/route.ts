import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { printBill } from "@/lib/session-service";
import type { TableSession } from "@/lib/types";

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { hotelId } = await requireHotelOwner();
    const { id } = await params;

    const { data: session } = await createAdminClient()
      .from("table_sessions")
      .select("*")
      .eq("id", id)
      .eq("hotel_id", hotelId)
      .maybeSingle<TableSession>();

    if (!session) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const updated = await printBill(id);
    return NextResponse.json(updated);
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "Failed" },
      { status: getAuthErrorStatus(e, 400) }
    );
  }
}
