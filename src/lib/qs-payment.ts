import {
  verifyCheckoutRazorpayPayment,
  verifyPhonePeStatusForSession,
  type PaymentGatewayDeps,
} from "@/lib/payment-verification";

export type VerifyQuickServicePaymentResult =
  | { ok: true; order_number: number | null; alreadyProcessed?: boolean }
  | { ok: false; status: number; error: string; issueRecorded?: boolean; authorizedPending?: boolean };

export async function verifyQuickServiceGatewayPayment(
  hotelId: string,
  sessionId: string,
  body: {
    gateway?: string;
    razorpay_payment_id?: string;
    razorpay_order_id?: string;
    razorpay_signature?: string;
  },
  deps?: PaymentGatewayDeps
): Promise<VerifyQuickServicePaymentResult> {
  if (body.gateway === "razorpay") {
    const res = await verifyCheckoutRazorpayPayment(
      {
        hotelId,
        sessionId,
        razorpay_order_id: body.razorpay_order_id,
        razorpay_payment_id: body.razorpay_payment_id,
        razorpay_signature: body.razorpay_signature,
      },
      deps
    );
    if (!res.ok) {
      return res;
    }
    return {
      ok: true,
      order_number: res.order_number ?? null,
      alreadyProcessed: res.alreadyProcessed,
    };
  }

  if (body.gateway === "phonepe") {
    const res = await verifyPhonePeStatusForSession({ hotelId, sessionId }, deps);
    if (!res.ok) {
      return res;
    }
    return {
      ok: true,
      order_number: res.order_number ?? null,
      alreadyProcessed: res.alreadyProcessed,
    };
  }

  return { ok: false, status: 400, error: "Invalid payment verification request" };
}
