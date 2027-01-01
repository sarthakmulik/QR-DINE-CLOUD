import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { maskPhoneLast4 } from "@/lib/phone";
import {
  resolveDecryptedPhone,
  tryProtectPhoneForCheckout,
} from "@/lib/phone-crypto";
import {
  hasHotelOptOutOrErasureTombstone,
  recordHotelOptOutTombstone,
} from "@/lib/customer-privacy";

export async function GET(req: NextRequest) {
  try {
    const token = new URL(req.url).searchParams.get("token")?.trim() || "";
    if (!token || token.length < 16) {
      return NextResponse.json({ error: "Invalid unsubscribe link" }, { status: 400 });
    }

    const sb = createAdminClient();
    const { data: link, error } = await sb
      .from("whatsapp_unsubscribe_links")
      .select("id, hotel_id, hotel_name_snapshot, normalized_phone, phone_enc, phone_hash, phone_last4, last_used_at")
      .eq("token", token)
      .maybeSingle();

    if (error || !link) {
      return NextResponse.json({ error: "Unsubscribe link not found" }, { status: 404 });
    }

    let plainPhone: string | null = null;
    try {
      plainPhone = resolveDecryptedPhone(link.phone_enc, link.normalized_phone);
    } catch {
      plainPhone = link.normalized_phone || null;
    }

    const protectedPhone = plainPhone ? tryProtectPhoneForCheckout(plainPhone) : null;
    const effectiveHash =
      link.phone_hash || (protectedPhone?.ok ? protectedPhone.phoneHash : null);

    let alreadyOptedOut = false;
    if (link.hotel_id && effectiveHash) {
      alreadyOptedOut = await hasHotelOptOutOrErasureTombstone(
        sb,
        link.hotel_id,
        effectiveHash
      ).catch(() => false);
    }

    if (!alreadyOptedOut && link.hotel_id) {
      let customer = null;
      if (effectiveHash) {
        const res = await sb
          .from("customers")
          .select("whatsapp_opt_out")
          .eq("hotel_id", link.hotel_id)
          .eq("phone_hash", effectiveHash)
          .is("deleted_at", null)
          .maybeSingle();
        customer = res.data;
      }
      if (!customer && plainPhone) {
        const res = await sb
          .from("customers")
          .select("whatsapp_opt_out")
          .eq("hotel_id", link.hotel_id)
          .eq("phone", plainPhone)
          .is("deleted_at", null)
          .maybeSingle();
        customer = res.data;
      }
      alreadyOptedOut = Boolean(customer?.whatsapp_opt_out);
    }

    const maskedPhone = plainPhone
      ? maskPhoneLast4(plainPhone)
      : link.phone_last4
        ? `******${link.phone_last4}`
        : "******";

    return NextResponse.json({
      hotelName: link.hotel_name_snapshot,
      maskedPhone,
      alreadyOptedOut,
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
      .select("id, hotel_id, hotel_name_snapshot, normalized_phone, phone_enc, phone_hash, phone_last4")
      .eq("token", token)
      .maybeSingle();

    if (error || !link) {
      return NextResponse.json({ error: "Unsubscribe link not found" }, { status: 404 });
    }

    const nowIso = new Date().toISOString();
    let plainPhone: string | null = null;
    try {
      plainPhone = resolveDecryptedPhone(link.phone_enc, link.normalized_phone);
    } catch {
      plainPhone = link.normalized_phone || null;
    }

    const protectedPhone = plainPhone ? tryProtectPhoneForCheckout(plainPhone) : null;
    const effectiveHash =
      link.phone_hash || (protectedPhone?.ok ? protectedPhone.phoneHash : null);

    if (link.hotel_id) {
      if (effectiveHash) {
        await recordHotelOptOutTombstone(sb, link.hotel_id, effectiveHash).catch(() => {});
      }

      let existingCust: { id: string } | null = null;
      if (effectiveHash) {
        const res = await sb
          .from("customers")
          .select("id")
          .eq("hotel_id", link.hotel_id)
          .eq("phone_hash", effectiveHash)
          .is("deleted_at", null)
          .maybeSingle();
        existingCust = res.data;
      }
      if (!existingCust && plainPhone) {
        const res = await sb
          .from("customers")
          .select("id")
          .eq("hotel_id", link.hotel_id)
          .eq("phone", plainPhone)
          .is("deleted_at", null)
          .maybeSingle();
        existingCust = res.data;
      }

      const cryptoFields = protectedPhone?.ok
        ? {
            phone: protectedPhone.normalizedE164,
            phone_enc: protectedPhone.phoneEnc,
            phone_hash: protectedPhone.phoneHash,
            phone_last4: protectedPhone.phoneLast4,
          }
        : plainPhone
          ? { phone: plainPhone }
          : {};

      if (existingCust?.id) {
        await sb
          .from("customers")
          .update({
            ...cryptoFields,
            whatsapp_opt_out: true,
            whatsapp_opt_out_at: nowIso,
            whatsapp_opt_in: false,
          })
          .eq("id", existingCust.id);
      } else if (plainPhone || effectiveHash) {
        await sb.from("customers").insert({
          hotel_id: link.hotel_id,
          ...cryptoFields,
          whatsapp_opt_in: false,
          whatsapp_opt_out: true,
          whatsapp_opt_out_at: nowIso,
        });
      }

      // Cancel any pending promotional outbox jobs for this customer at this hotel
      const pendingByHash = effectiveHash
        ? await sb
            .from("whatsapp_promotion_recipients")
            .select("id, outbox_id")
            .eq("hotel_id", link.hotel_id)
            .eq("phone_hash", effectiveHash)
            .eq("status", "pending")
        : { data: [] };

      const pendingByLegacy = plainPhone
        ? await sb
            .from("whatsapp_promotion_recipients")
            .select("id, outbox_id")
            .eq("hotel_id", link.hotel_id)
            .eq("normalized_phone", plainPhone)
            .eq("status", "pending")
        : { data: [] };

      const seenIds = new Set<string>();
      const combinedPending: Array<{ id: string; outbox_id: string | null }> = [];
      for (const row of [...(pendingByHash.data || []), ...(pendingByLegacy.data || [])]) {
        if (!seenIds.has(row.id)) {
          seenIds.add(row.id);
          combinedPending.push(row);
        }
      }

      if (combinedPending.length > 0) {
        const recIds = combinedPending.map((r) => r.id);
        const outboxIds = combinedPending.map((r) => r.outbox_id).filter(Boolean);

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
    }

    await sb
      .from("whatsapp_unsubscribe_links")
      .update({ last_used_at: nowIso })
      .eq("id", link.id);

    const maskedPhone = plainPhone
      ? maskPhoneLast4(plainPhone)
      : link.phone_last4
        ? `******${link.phone_last4}`
        : "******";

    return NextResponse.json({
      ok: true,
      hotelName: link.hotel_name_snapshot,
      maskedPhone,
    });
  } catch {
    return NextResponse.json({ error: "Failed to process unsubscribe" }, { status: 500 });
  }
}
