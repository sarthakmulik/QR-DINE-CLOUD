import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { maskPhoneLast4 } from "@/lib/phone";

export async function GET(req: NextRequest) {
  try {
    const token = new URL(req.url).searchParams.get("token")?.trim() || "";
    if (!token || token.length < 16) {
      return NextResponse.json({ error: "Invalid unsubscribe link" }, { status: 400 });
    }

    const sb = createAdminClient();
    const { data: link, error } = await sb
      .from("whatsapp_unsubscribe_links")
      .select("id, hotel_id, hotel_name_snapshot, normalized_phone, last_used_at")
      .eq("token", token)
      .maybeSingle();

    if (error || !link) {
      return NextResponse.json({ error: "Unsubscribe link not found" }, { status: 404 });
    }

    const { data: customer } = await sb
      .from("customers")
      .select("whatsapp_opt_out")
      .eq("hotel_id", link.hotel_id)
      .eq("phone", link.normalized_phone)
      .maybeSingle();

    return NextResponse.json({
      hotelName: link.hotel_name_snapshot,
      maskedPhone: maskPhoneLast4(link.normalized_phone),
      alreadyOptedOut: Boolean(customer?.whatsapp_opt_out),
    });
  } catch {
    return NextResponse.json({ error: "Failed to verify unsubscribe link" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const token = String(body?.token || "").trim();
    if (!token || token.length < 16) {
      return NextResponse.json({ error: "Invalid unsubscribe token" }, { status: 400 });
    }

    const sb = createAdminClient();
    const { data: link, error } = await sb
      .from("whatsapp_unsubscribe_links")
      .select("id, hotel_id, hotel_name_snapshot, normalized_phone")
      .eq("token", token)
      .maybeSingle();

    if (error || !link) {
      return NextResponse.json({ error: "Unsubscribe link not found" }, { status: 404 });
    }

    const nowIso = new Date().toISOString();

    const { data: existingCust } = await sb
      .from("customers")
      .select("id")
      .eq("hotel_id", link.hotel_id)
      .eq("phone", link.normalized_phone)
      .maybeSingle();

    if (existingCust?.id) {
      await sb
        .from("customers")
        .update({
          whatsapp_opt_out: true,
          whatsapp_opt_out_at: nowIso,
          whatsapp_opt_in: false,
        })
        .eq("id", existingCust.id);
    } else {
      await sb.from("customers").insert({
        hotel_id: link.hotel_id,
        phone: link.normalized_phone,
        whatsapp_opt_in: false,
        whatsapp_opt_out: true,
        whatsapp_opt_out_at: nowIso,
      });
    }

    // Cancel any pending promotional outbox jobs for this customer at this hotel
    const { data: pendingRecipients } = await sb
      .from("whatsapp_promotion_recipients")
      .select("id, outbox_id")
      .eq("hotel_id", link.hotel_id)
      .eq("normalized_phone", link.normalized_phone)
      .eq("status", "pending");

    if (pendingRecipients && pendingRecipients.length > 0) {
      const recIds = pendingRecipients.map((r: any) => r.id);
      const outboxIds = pendingRecipients.map((r: any) => r.outbox_id).filter(Boolean);

      await sb
        .from("whatsapp_promotion_recipients")
        .update({
          status: "skipped_opt_out",
          skip_reason: "Customer unsubscribed via public link",
          updated_at: nowIso,
        })
        .in("id", recIds);

      if (outboxIds.length > 0) {
        await sb
          .from("whatsapp_outbox")
          .update({
            status: "skipped",
            last_error: "Customer unsubscribed prior to dispatch",
            updated_at: nowIso,
          })
          .in("id", outboxIds)
          .eq("status", "pending");
      }
    }

    await sb
      .from("whatsapp_unsubscribe_links")
      .update({ last_used_at: nowIso })
      .eq("id", link.id);

    return NextResponse.json({
      ok: true,
      hotelName: link.hotel_name_snapshot,
      maskedPhone: maskPhoneLast4(link.normalized_phone),
    });
  } catch {
    return NextResponse.json({ error: "Failed to process unsubscribe" }, { status: 500 });
  }
}
