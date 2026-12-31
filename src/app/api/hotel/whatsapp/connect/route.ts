import { NextRequest, NextResponse } from "next/server";
import { requireHotelOwner, getAuthErrorStatus, isAuthError } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  connectHotelWhatsappModeA,
  WhatsappConnectError,
} from "@/lib/whatsapp-connect";

export async function POST(req: NextRequest) {
  try {
    // Derive hotelId strictly from authenticated owner session — ignore any hotelId in request body
    const { hotelId } = await requireHotelOwner();
    const body = await req.json();
    const sb = createAdminClient();

    const result = await connectHotelWhatsappModeA(sb, {
      hotelId,
      accessToken: body.accessToken,
      phoneNumberId: body.phoneNumberId,
      wabaId: body.wabaId,
      twoStepPin: body.twoStepPin,
    });

    if (!result.ok && result.requiresPin) {
      return NextResponse.json(result, { status: 422 });
    }

    return NextResponse.json(result);
  } catch (err: any) {
    if (err instanceof WhatsappConnectError) {
      return NextResponse.json(
        {
          ok: false,
          error: err.message,
          requiresPin: Boolean(err.requiresPin),
          connectionStatus: err.connectionStatus,
        },
        { status: err.status }
      );
    }
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json({ error: "Failed to connect WhatsApp." }, { status: 500 });
  }
}
