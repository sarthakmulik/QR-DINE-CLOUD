import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireSuperAdmin } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  listAdminErasureRequests,
  type ErasureRequestStatusFilter,
} from "@/lib/admin-erasure";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    await requireSuperAdmin();
    const { searchParams } = new URL(req.url);
    const status = (searchParams.get("status") || "open") as ErasureRequestStatusFilter;
    const limit = Number(searchParams.get("limit") || "50");

    const sb = createAdminClient();
    const requests = await listAdminErasureRequests({ sb, status, limit });

    return NextResponse.json({ requests });
  } catch (err: any) {
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json(
      { error: err?.message || "Failed to load erasure requests" },
      { status: 500 }
    );
  }
}
