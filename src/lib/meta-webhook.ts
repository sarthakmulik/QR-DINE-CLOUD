import { createHmac, timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { sanitizeWhatsappError } from "@/lib/whatsapp-service";

function safeCompareStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function verifyMetaWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  appSecret: string
): boolean {
  if (!signatureHeader || !appSecret) return false;
  const trimmedSig = signatureHeader.trim();
  if (!trimmedSig.startsWith("sha256=")) return false;

  const expected =
    "sha256=" + createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");

  return safeCompareStrings(trimmedSig.toLowerCase(), expected.toLowerCase());
}

export function formatMetaWebhookError(statusObj: any): string {
  const err = Array.isArray(statusObj?.errors) ? statusObj.errors[0] : null;
  if (!err) return "Message delivery failed";
  const parts: string[] = [];
  if (err.code) parts.push(`[${err.code}]`);
  if (err.title) parts.push(String(err.title));
  if (err.message) parts.push(String(err.message));
  if (err.error_data?.details) parts.push(String(err.error_data.details));
  return sanitizeWhatsappError(parts.join(" ") || "Message delivery failed");
}

/**
 * Applies a Meta webhook status update (`delivered` or `failed`) with:
 * - Strict `(provider_message_id, phone_number_id)` matching
 * - Monotonic protection (`delivered` is never overwritten by older/duplicate/failed events)
 * - Early-webhook buffering in `whatsapp_webhook_events` before updating `whatsapp_logs`
 *   so deliveries arriving before `whatsapp_logs` insert finishes are never lost
 */
export async function processMetaWebhookStatusEvent(
  sb: any,
  event: {
    providerMessageId: string;
    phoneNumberId: string;
    status: "delivered" | "failed";
    eventTimestamp: number;
    errorMessage?: string | null;
  }
): Promise<{ applied: "delivered" | "failed" | "ignored" }> {
  const wamid = String(event.providerMessageId || "").trim();
  const phoneNumberId = String(event.phoneNumberId || "").trim();
  if (!wamid || !phoneNumberId) {
    return { applied: "ignored" };
  }

  const eventTs = Number.isFinite(event.eventTimestamp)
    ? Math.max(0, Math.floor(event.eventTimestamp))
    : 0;
  const statusUpdatedAt =
    eventTs > 0 ? new Date(eventTs * 1000).toISOString() : new Date().toISOString();

  // Step 1: Record in whatsapp_webhook_events BEFORE checking/updating whatsapp_logs.
  const { data: existingEvent } = await sb
    .from("whatsapp_webhook_events")
    .select("status, event_timestamp")
    .eq("provider_message_id", wamid)
    .eq("phone_number_id", phoneNumberId)
    .maybeSingle();

  if (existingEvent?.status === "delivered") {
    // Terminal delivered state must never be overwritten by an older or duplicate event
    return { applied: "ignored" };
  }

  if (event.status === "delivered") {
    if (!existingEvent) {
      await sb.from("whatsapp_webhook_events").upsert(
        {
          provider_message_id: wamid,
          phone_number_id: phoneNumberId,
          status: "delivered",
          error_message: null,
          event_timestamp: eventTs,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "provider_message_id,phone_number_id" }
      );
    } else {
      await sb
        .from("whatsapp_webhook_events")
        .update({
          status: "delivered",
          error_message: null,
          event_timestamp: Math.max(Number(existingEvent.event_timestamp || 0), eventTs),
          updated_at: new Date().toISOString(),
        })
        .eq("provider_message_id", wamid)
        .eq("phone_number_id", phoneNumberId)
        .neq("status", "delivered");
    }
  } else {
    const sanitizedError = event.errorMessage || "Message delivery failed";
    if (!existingEvent) {
      await sb.from("whatsapp_webhook_events").upsert(
        {
          provider_message_id: wamid,
          phone_number_id: phoneNumberId,
          status: "failed",
          error_message: sanitizedError,
          event_timestamp: eventTs,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "provider_message_id,phone_number_id", ignoreDuplicates: true }
      );
    } else if (
      existingEvent.status !== "delivered" &&
      eventTs >= Number(existingEvent.event_timestamp || 0)
    ) {
      await sb
        .from("whatsapp_webhook_events")
        .update({
          error_message: sanitizedError,
          event_timestamp: eventTs,
          updated_at: new Date().toISOString(),
        })
        .eq("provider_message_id", wamid)
        .eq("phone_number_id", phoneNumberId)
        .eq("status", "failed");
    }
  }

  // Step 2: Reconcile any matching whatsapp_logs rows (matched on BOTH wamid and phone_number_id)
  const { data: logRows, error: logErr } = await sb
    .from("whatsapp_logs")
    .select("id, hotel_id, session_id, provider_type, status, billable, status_updated_at")
    .eq("provider_message_id", wamid)
    .eq("phone_number_id", phoneNumberId);

  if (logErr) {
    throw new Error(`Webhook log lookup failed: ${logErr.message}`);
  }

  if (!logRows || logRows.length === 0) {
    return { applied: event.status };
  }

  let applied: "delivered" | "failed" | "ignored" = "ignored";

  for (const row of logRows) {
    if (row.status === "delivered") {
      // Never overwrite an already delivered bill with older, duplicate, or failed events
      continue;
    }

    if (event.status === "delivered") {
      const shouldBill = row.provider_type === "platform" && Boolean(row.session_id);
      await sb
        .from("whatsapp_logs")
        .update({
          status: "delivered",
          billable: shouldBill,
          error_message: null,
          status_updated_at: statusUpdatedAt,
        })
        .eq("id", row.id)
        .eq("provider_message_id", wamid)
        .eq("phone_number_id", phoneNumberId)
        .in("status", ["accepted", "sent", "failed"]);
      applied = "delivered";
    } else {
      await sb
        .from("whatsapp_logs")
        .update({
          status: "failed",
          billable: false,
          error_message: event.errorMessage || "Message delivery failed",
          status_updated_at: statusUpdatedAt,
        })
        .eq("id", row.id)
        .eq("provider_message_id", wamid)
        .eq("phone_number_id", phoneNumberId)
        .in("status", ["accepted", "sent"]);
      applied = "failed";
    }
  }

  return { applied };
}

export async function processMetaWebhookPayload(sb: any, payload: any) {
  if (!payload || payload.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) {
    return { processed: 0 };
  }

  let processed = 0;

  for (const entry of payload.entry) {
    if (!Array.isArray(entry?.changes)) continue;
    for (const change of entry.changes) {
      if (change?.field !== "messages") continue;
      const value = change.value;
      const phoneNumberId = String(value?.metadata?.phone_number_id || "").trim();
      if (!phoneNumberId || !Array.isArray(value?.statuses)) continue;

      for (const st of value.statuses) {
        const waStatus = String(st?.status || "").trim().toLowerCase();
        if (waStatus !== "delivered" && waStatus !== "failed") {
          continue;
        }
        const wamid = String(st?.id || "").trim();
        if (!wamid) continue;

        const ts = Number(st?.timestamp || 0);
        await processMetaWebhookStatusEvent(sb, {
          providerMessageId: wamid,
          phoneNumberId,
          status: waStatus,
          eventTimestamp: Number.isFinite(ts) ? ts : 0,
          errorMessage: waStatus === "failed" ? formatMetaWebhookError(st) : null,
        });
        processed++;
      }
    }
  }

  return { processed };
}

export async function handleMetaWebhookGet(req: Request) {
  const verifyToken = process.env.META_WEBHOOK_VERIFY_TOKEN?.trim();
  if (!verifyToken) {
    console.error("[Meta Webhook] META_WEBHOOK_VERIFY_TOKEN is missing. Failing closed.");
    return NextResponse.json({ error: "Webhook verify token not configured" }, { status: 500 });
  }

  const { searchParams } = new URL(req.url);
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token") || "";
  const challenge = searchParams.get("hub.challenge") || "";

  if (mode === "subscribe" && challenge && safeCompareStrings(token, verifyToken)) {
    return new NextResponse(challenge, {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });
  }

  return NextResponse.json({ error: "Forbidden" }, { status: 403 });
}

export async function handleMetaWebhookPost(req: Request, deps?: { sb?: any }) {
  const appSecret = process.env.META_APP_SECRET?.trim();
  if (!appSecret) {
    console.error("[Meta Webhook] META_APP_SECRET is missing. Failing closed.");
    return NextResponse.json({ error: "Webhook secret not configured" }, { status: 500 });
  }

  const rawBody = await req.text();
  const signature = req.headers.get("x-hub-signature-256");

  if (!verifyMetaWebhookSignature(rawBody, signature, appSecret)) {
    return NextResponse.json({ error: "Invalid webhook signature" }, { status: 401 });
  }

  let payload: any = null;
  try {
    payload = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  try {
    const sb = deps?.sb ?? createAdminClient();
    const result = await processMetaWebhookPayload(sb, payload);
    return NextResponse.json({ ok: true, ...result }, { status: 200 });
  } catch (err) {
    console.error("[Meta Webhook] Processing error:", sanitizeWhatsappError(err));
    return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
  }
}
