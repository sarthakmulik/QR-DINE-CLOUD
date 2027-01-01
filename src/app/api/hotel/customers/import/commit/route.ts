import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPhoneCryptoConfigError } from "@/lib/phone-crypto";
import { isPlanFeatureError, requirePlanFeature } from "@/lib/plan-enforcement";
import {
  ImportValidationError,
  commitCustomerImport,
} from "@/lib/customer-import";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const { hotelId, user } = await requireHotelOwner();
    const sb = createAdminClient();
    await requirePlanFeature(sb, hotelId, "customer_import");

    const body = await req.json().catch(() => ({}));
    const commitToken = String(body?.commitToken || "").trim();
    const declarationAccepted = body?.declarationAccepted === true;

    if (!commitToken) {
      return NextResponse.json(
        { error: "Missing import confirmation token." },
        { status: 400 }
      );
    }

    const { data: hotel } = await sb
      .from("hotels")
      .select("name")
      .eq("id", hotelId)
      .maybeSingle();

    const result = await commitCustomerImport({
      sb,
      hotelId,
      hotelName: hotel?.name || "this restaurant",
      userId: user.id,
      commitToken,
      declarationAccepted,
    });

    return NextResponse.json(result);
  } catch (err: any) {
    if (isPlanFeatureError(err)) {
      return NextResponse.json({ error: err.message, requiredPlan: err.requiredPlan }, { status: err.status });
    }
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    if (isPhoneCryptoConfigError(err)) {
      return NextResponse.json({ error: err.message }, { status: 503 });
    }
    if (err instanceof ImportValidationError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json(
      { error: "Failed to complete customer import." },
      { status: 500 }
    );
  }
}
