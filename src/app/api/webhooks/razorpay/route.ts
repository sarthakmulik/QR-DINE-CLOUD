import { NextRequest, NextResponse } from "next/server";
import { processRazorpayWebhook } from "@/lib/payment-verification";

export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.text();
    const signatureHeader = req.headers.get("x-razorpay-signature");

    const result = await processRazorpayWebhook({
      rawBody,
      signatureHeader,
      webhookSecretEnv: process.env.RAZORPAY_WEBHOOK_SECRET,
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    console.error("Razorpay Webhook Error:", err);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
