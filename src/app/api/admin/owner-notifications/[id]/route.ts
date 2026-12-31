import { NextRequest, NextResponse } from "next/server";
import { getAuthErrorStatus, isAuthError, requireSuperAdmin } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";

export async function PATCH(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const admin = await requireSuperAdmin();
    const { id } = await params;
    const sb = createAdminClient();
    const nowIso = new Date().toISOString();

    const { data: updated, error } = await sb
      .from("owner_notifications")
      .update({
        whatsapp_status: "manual_sent",
        whatsapp_sent_at: nowIso,
        whatsapp_manual_sent_by: admin.id,
        updated_at: nowIso,
      })
      .eq("id", id)
      .select("*")
      .maybeSingle();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!updated) {
      return NextResponse.json({ error: "Notification not found" }, { status: 404 });
    }

    return NextResponse.json({ ok: true, notification: updated });
  } catch (err: any) {
    if (isAuthError(err)) {
      return NextResponse.json({ error: err.message }, { status: getAuthErrorStatus(err) });
    }
    return NextResponse.json({ error: "Failed to mark WhatsApp sent" }, { status: 500 });
  }
}
