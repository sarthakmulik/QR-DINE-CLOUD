import { NextRequest, NextResponse } from "next/server";
import { handleKitchenPinAuth } from "@/lib/kitchen-auth";

export async function POST(
  req: NextRequest,
  props: { params: Promise<{ hotelId: string }> }
) {
  try {
    const { hotelId } = await props.params;
    const body = await req.json();
    const ip =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip") ||
      "127.0.0.1";

    const res = await handleKitchenPinAuth({
      hotelId,
      pin: body?.pin,
      ip,
    });

    const headers = res.retryAfter ? { "Retry-After": String(res.retryAfter) } : undefined;
    return NextResponse.json(res.body, { status: res.status, headers });
  } catch (err) {
    console.error("Error in kitchen PIN auth route:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
