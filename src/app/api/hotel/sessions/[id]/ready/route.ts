import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { hotelId } = await requireHotelOwner();
    const { id } = await params;
    const sb = createAdminClient();

    const { data: updated, error } = await sb
      .from("table_sessions")
      .update({ status: "ready_for_pickup" })
      .eq("id", id)
      .eq("hotel_id", hotelId)
      .is("table_id", null)
      .eq("status", "open")
      .select("*")
      .maybeSingle();

    if (error || !updated) {
      return NextResponse.json({ error: "Only open standalone orders can be marked ready" }, { status: 409 });
    }

    return NextResponse.json({ success: true, session: updated });
  } catch (err) {
    const status = getAuthErrorStatus(err);
    return NextResponse.json({ error: status === 403 ? "Forbidden" : "Unauthorized" }, { status });
  }
}
