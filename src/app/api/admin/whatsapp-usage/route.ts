import { NextResponse } from "next/server";
import { requireSuperAdmin, isAuthError, getAuthErrorStatus } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { getBillableWhatsappUsage } from "@/lib/whatsapp-billing";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await requireSuperAdmin();
    const sb = createAdminClient();

    const { data: hotels, error: hotelsErr } = await sb
      .from("hotels")
      .select("id, last_payment_date");

    if (hotelsErr) throw hotelsErr;

    const usage = await getBillableWhatsappUsage(sb, hotels || []);

    return NextResponse.json(usage);
  } catch (err: any) {
    console.error("Failed to fetch WhatsApp usage:", err);
    return NextResponse.json(
      { error: err?.message || "Database Error" },
      { status: isAuthError(err) ? getAuthErrorStatus(err) : 500 }
    );
  }
}
