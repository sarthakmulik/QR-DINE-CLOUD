import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPhoneCryptoConfigError } from "@/lib/phone-crypto";
import {
  exportHotelCustomersCsv,
  type CustomerListFilter,
} from "@/lib/customers-service";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const { hotelId, user } = await requireHotelOwner();
    const { searchParams } = new URL(req.url);
    const search = searchParams.get("search") || "";
    const filter = (searchParams.get("filter") || "all") as CustomerListFilter;

    const sb = createAdminClient();
    const result = await exportHotelCustomersCsv({
      sb,
      hotelId,
      userId: user.id,
      search,
      filter,
    });

    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    return new NextResponse(result.csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${result.filename}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err: any) {
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    if (isPhoneCryptoConfigError(err)) {
      return NextResponse.json({ error: err.message }, { status: 503 });
    }
    return NextResponse.json(
      { error: err?.message || "Failed to export customers" },
      { status: 500 }
    );
  }
}
