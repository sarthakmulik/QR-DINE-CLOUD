import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadDineTableState } from "@/lib/dine-session-loader";

export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ hotelId: string; tableNumber: string }> }
) {
  const { hotelId, tableNumber: tableNumStr } = await params;
  const tableNumber = parseInt(tableNumStr);

  const { searchParams } = new URL(_req.url);
  const sessionOnly = searchParams.get("sessionOnly") === "true";
  const signature = searchParams.get("sign");

  const sb = createAdminClient();
  const result = await loadDineTableState({
    sb,
    hotelId,
    tableNumber,
    sessionOnly,
    signature,
  });

  return NextResponse.json(result.body, { status: result.status });
}
