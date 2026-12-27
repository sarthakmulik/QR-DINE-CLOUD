import { NextRequest, NextResponse } from "next/server";
import { processPhonePeCallback } from "@/lib/payment-verification";

export async function POST(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const hotelId = url.searchParams.get("hotelId");
    const sessionId = url.searchParams.get("sessionId");

    if (!hotelId || !sessionId) {
      console.warn("PhonePe S2S callback missing hotelId/sessionId");
      return NextResponse.json({ error: "Missing context" }, { status: 400 });
    }

    const rawBody = await req.json();
    const result = await processPhonePeCallback({
      hotelId,
      sessionId,
      encodedResponse: rawBody?.response,
      xVerifyHeader: req.headers.get("x-verify"),
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err) {
    console.error("PhonePe Webhook Error:", err);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
