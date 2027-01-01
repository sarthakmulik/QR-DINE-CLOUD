import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPhoneCryptoConfigError } from "@/lib/phone-crypto";
import {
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
    const data = await listHotelCustomers({
      sb,
      hotelId,
      search,
      filter,
      page,
      pageSize,
    });

    return NextResponse.json(data);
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
