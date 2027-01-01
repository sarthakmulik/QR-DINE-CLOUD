import { NextRequest, NextResponse } from "next/server";
import { initiateGatewayPayment } from "@/lib/payment-verification";
import { createAdminClient } from "@/lib/supabase/admin";
import { normalizePhoneE164 } from "@/lib/phone";
import { tryProtectPhoneForCheckout } from "@/lib/phone-crypto";
import { recordCustomerWhatsappOptIn } from "@/lib/session-service";
import { isPromotionsFeatureEnabled } from "@/lib/whatsapp-promotions";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ hotelId: string; tableNumber: string }> }
) {
  try {
    const { hotelId, tableNumber: tableNumStr } = await params;
    const tableNumber = parseInt(tableNumStr, 10);
    if (isNaN(tableNumber)) {
      return NextResponse.json({ error: "Invalid table number" }, { status: 400 });
    }

    const body = await req.json();
    const sessionId = body?.sessionId;
    if (!sessionId || typeof sessionId !== "string") {
      return NextResponse.json({ error: "Missing sessionId" }, { status: 400 });
    }

    const normalizedCustomerPhone = normalizePhoneE164(body?.customerPhone);
    if (normalizedCustomerPhone) {
      const sb = createAdminClient();
      const protectedPhone = tryProtectPhoneForCheckout(normalizedCustomerPhone);
      await sb
        .from("table_sessions")
        .update({
          customer_phone: normalizedCustomerPhone,
          ...(protectedPhone.ok ? { customer_phone_hash: protectedPhone.phoneHash } : {}),
        })
        .eq("id", sessionId)
        .eq("hotel_id", hotelId)
        .is("customer_phone", null);

      if (body?.whatsappOptIn === true) {
        const [flagOn, { data: hotel }] = await Promise.all([
          isPromotionsFeatureEnabled(sb),
          sb.from("hotels").select("whatsapp_promotions_enabled").eq("id", hotelId).maybeSingle(),
        ]);
        if (flagOn && hotel?.whatsapp_promotions_enabled) {
          recordCustomerWhatsappOptIn(
            { hotelId, phoneNumber: normalizedCustomerPhone, source: "dine_in" },
            sb
          ).catch(() => {});
        }
      }
    }

    const host = req.headers.get("host") || "localhost:3000";
    const protocol = host.includes("localhost") ? "http" : "https";
    const originUrl = `${protocol}://${host}`;

    const result = await initiateGatewayPayment({
      hotelId,
      sessionId,
      expectedTableNumber: tableNumber,
      originUrl,
    });

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          ...(result.already_paid ? { already_paid: true } : {}),
        },
        { status: result.status }
      );
    }

    if (result.gateway === "razorpay") {
      return NextResponse.json({
        gateway: result.gateway,
        order_id: result.order_id,
        amount: result.amount,
        key_id: result.key_id,
        hotel_name: result.hotel_name,
        currency: result.currency,
      });
    }

    return NextResponse.json({
      gateway: result.gateway,
      native_upi: result.native_upi,
      qr_data: result.qr_data,
      sessionId: result.sessionId,
    });
  } catch (err: any) {
    console.error("Payment initiation error:", err);
    const msg = err?.error?.description || err?.message || "Failed to initiate payment";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
