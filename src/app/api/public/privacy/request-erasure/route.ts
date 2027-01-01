import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { extractRequestIp, submitPrivacyErasureTicket } from "@/lib/customer-privacy";
import { isPhoneCryptoConfigError } from "@/lib/phone-crypto";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const rawPhone = String(body?.phone || "").trim();
    const note = typeof body?.note === "string" ? body.note : null;
    const ip = extractRequestIp(req);

    const sb = createAdminClient();
    const result = await submitPrivacyErasureTicket({ sb, ip, rawPhone, note });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err: any) {
    if (isPhoneCryptoConfigError(err)) {
      return NextResponse.json(
        { ok: false, error: "Privacy service is temporarily unavailable." },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { ok: false, error: "Unable to submit deletion request." },
      { status: 500 }
    );
  }
}
