import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireSuperAdmin } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPhoneCryptoConfigError } from "@/lib/phone-crypto";
import { resolveAdminErasureRequest } from "@/lib/admin-erasure";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const adminUser = await requireSuperAdmin();
    const { id } = await params;

    if (!id || typeof id !== "string") {
      return NextResponse.json({ error: "Invalid request ID" }, { status: 400 });
    }

    const body = await req.json().catch(() => ({}));
    const action = body?.action === "reject" ? "reject" : body?.action === "verify_and_erase" ? "verify_and_erase" : null;
    if (!action) {
      return NextResponse.json({ error: "Invalid action" }, { status: 400 });
    }

    const reason = String(body?.reason || "").trim();
    const sb = createAdminClient();
    const result = await resolveAdminErasureRequest({
      sb,
      adminUserId: adminUser.id,
      requestId: id,
      action,
      reason,
    });

    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    return NextResponse.json(result);
  } catch (err: any) {
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    if (isPhoneCryptoConfigError(err)) {
      return NextResponse.json({ error: err.message }, { status: 503 });
    }
    return NextResponse.json(
      { error: err?.message || "Failed to process erasure request" },
      { status: 500 }
    );
  }
}
