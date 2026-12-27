import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyPhonePeStatusForSession } from "@/lib/payment-verification";

export async function POST(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const hotelId = url.searchParams.get("hotelId");
    const sessionId = url.searchParams.get("sessionId");

    if (!hotelId || !sessionId) {
      return NextResponse.redirect(new URL("/error", req.url), 303);
    }

    const sb = createAdminClient();
    const { data: session } = await sb
      .from("table_sessions")
      .select("status, table_number, order_type")
      .eq("id", sessionId)
      .eq("hotel_id", hotelId)
      .maybeSingle();

    let redirectTarget = `/dine/${hotelId}`;
    if (session?.table_number !== null && session?.table_number !== undefined) {
      redirectTarget = `/dine/${hotelId}/${session.table_number}`;
    }

    try {
      const result = await verifyPhonePeStatusForSession({
        hotelId,
        sessionId,
      });

      if (result.ok) {
        return NextResponse.redirect(
          new URL(`${redirectTarget}?payment=success&session=${sessionId}`, req.url),
          303
        );
      }

      return NextResponse.redirect(
        new URL(`${redirectTarget}?payment=failed&session=${sessionId}`, req.url),
        303
      );
    } catch {
      return NextResponse.redirect(
        new URL(`${redirectTarget}?payment=failed&session=${sessionId}`, req.url),
        303
      );
    }
  } catch (err) {
    console.error("PhonePe Redirect Error:", err);
    return NextResponse.redirect(new URL("/error", req.url), 303);
  }
}
