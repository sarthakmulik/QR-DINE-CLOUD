import { NextRequest, NextResponse } from "next/server";
import { requireHotelOwner, getAuthErrorStatus, isAuthError } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  sendHotelWhatsappTestMessage,
  WhatsappConnectError,
} from "@/lib/whatsapp-connect";

export async function POST(req: NextRequest) {
  try {
    const { hotelId } = await requireHotelOwner();
    const body = await req.json();
    const phoneNumber = String(body?.phoneNumber || "").trim();

    if (!phoneNumber) {
      return NextResponse.json(
        { error: "Please enter a recipient WhatsApp phone number." },
        { status: 400 }
      );
    }

    const sb = createAdminClient();
    const result = await sendHotelWhatsappTestMessage(sb, {
      hotelId,
      toPhone: phoneNumber,
    });

    if (!result.ok) {
      return NextResponse.json(
        { ok: false, error: result.error || result.note, result },
        { status: 400 }
      );
    }

    return NextResponse.json({ ok: true, result });
  } catch (err: any) {
    if (err instanceof WhatsappConnectError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    }
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json({ error: "Failed to send test message." }, { status: 500 });
  }
}
