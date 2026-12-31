import { NextResponse } from "next/server";
import { requireHotelOwner, getAuthErrorStatus, isAuthError } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  refreshHotelWhatsappStatus,
  WhatsappConnectError,
} from "@/lib/whatsapp-connect";

export async function POST() {
  try {
    const { hotelId } = await requireHotelOwner();
    const sb = createAdminClient();
    const whatsapp = await refreshHotelWhatsappStatus(sb, hotelId);
    return NextResponse.json({ ok: true, whatsapp });
  } catch (err: any) {
    if (err instanceof WhatsappConnectError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    }
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json({ error: "Failed to refresh WhatsApp status." }, { status: 500 });
  }
}
