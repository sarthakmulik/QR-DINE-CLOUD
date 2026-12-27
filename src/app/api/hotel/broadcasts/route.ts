import { NextResponse } from "next/server";
import { requireHotelAccess, getAuthErrorStatus, isAuthError } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";

export async function GET() {
  try {
    await requireHotelAccess();
    const { data, error } = await createAdminClient()
      .from("system_broadcasts")
      .select("*")
      .eq("is_active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) throw error;
    return NextResponse.json(data || null);
  } catch (err: any) {
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
