import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPhoneCryptoConfigError } from "@/lib/phone-crypto";
import {
  addHotelCustomerManual,
  listHotelCustomers,
  type CustomerListFilter,
} from "@/lib/customers-service";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const { hotelId } = await requireHotelOwner();
    const { searchParams } = new URL(req.url);
    const search = searchParams.get("search") || "";
    const filter = (searchParams.get("filter") || "all") as CustomerListFilter;
    const page = Number(searchParams.get("page") || "1");
    const pageSize = Number(searchParams.get("pageSize") || "50");

    const sb = createAdminClient();
    const [data, hotelRes] = await Promise.all([
      listHotelCustomers({
        sb,
        hotelId,
        search,
        filter,
        page,
        pageSize,
      }),
      sb.from("hotels").select("name").eq("id", hotelId).maybeSingle(),
    ]);

    return NextResponse.json({
      ...data,
      hotelName: hotelRes.data?.name || "this restaurant",
    });
  } catch (err: any) {
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    if (isPhoneCryptoConfigError(err)) {
      return NextResponse.json({ error: err.message }, { status: 503 });
    }
    return NextResponse.json(
      { error: err?.message || "Failed to fetch customers" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const { hotelId, user } = await requireHotelOwner();
    const body = await req.json().catch(() => ({}));

    const sb = createAdminClient();
    const result = await addHotelCustomerManual({
      sb,
      hotelId,
      userId: user.id,
      name: typeof body?.name === "string" ? body.name : null,
      phone: String(body?.phone || ""),
      consentRecorded: body?.consentRecorded === true,
      consentDate: typeof body?.consentDate === "string" ? body.consentDate : null,
      consentMethod: typeof body?.consentMethod === "string" ? body.consentMethod : null,
      declarationAccepted: body?.declarationAccepted === true,
    });

    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    return NextResponse.json(result, { status: result.action === "inserted" ? 201 : 200 });
  } catch (err: any) {
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    if (isPhoneCryptoConfigError(err)) {
      return NextResponse.json({ error: err.message }, { status: 503 });
    }
    return NextResponse.json(
      { error: err?.message || "Failed to add customer" },
      { status: 500 }
    );
  }
}
