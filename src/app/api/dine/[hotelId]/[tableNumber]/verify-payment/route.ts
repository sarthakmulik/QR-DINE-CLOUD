import { NextRequest, NextResponse } from "next/server";
import {
  verifyCheckoutRazorpayPayment,
  verifyPhonePeStatusForSession,
} from "@/lib/payment-verification";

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

    if (body.gateway === "razorpay") {
      const result = await verifyCheckoutRazorpayPayment({
        hotelId,
        sessionId,
        expectedTableNumber: tableNumber,
        razorpay_payment_id: body.razorpay_payment_id,
        razorpay_order_id: body.razorpay_order_id,
        razorpay_signature: body.razorpay_signature,
      });
      if (!result.ok) {
        return NextResponse.json({ error: result.error }, { status: result.status });
      }
      return NextResponse.json({ success: true });
    }

    if (body.gateway === "phonepe") {
      const result = await verifyPhonePeStatusForSession({
        hotelId,
        sessionId,
        expectedTableNumber: tableNumber,
      });
      if (!result.ok) {
        return NextResponse.json({ error: result.error }, { status: result.status });
      }
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: "Invalid payment verification request" }, { status: 400 });
  } catch (err: any) {
    console.error("Payment verification error:", err);
    return NextResponse.json({ error: err.message || "Failed to verify payment" }, { status: 500 });
  }
}
