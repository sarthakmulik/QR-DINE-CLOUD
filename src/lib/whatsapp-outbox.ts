import type { Hotel, TableSession } from "./types";
import { createAdminClient } from "./supabase/admin";
import { formatINR, getAppUrl } from "./utils";
import { decryptWhatsappSecret, encryptWhatsappSecret } from "./whatsapp-crypto";
import {
  QRDINE_BILL_TEMPLATE_NAME,
  WhatsappConnectError,
  fetchWabaTemplatesMap,
} from "./whatsapp-connect";
import {
  getMetaGraphApiVersion,
  normalizePhone,
  sanitizeWhatsappError,
} from "./whatsapp-service";

export const WORKER_DEFAULT_BATCH_SIZE = 10;
export const WORKER_MAX_BATCH_DURATION_MS = 22_000;
export const META_HTTP_TIMEOUT_MS = 8_000;

export type WhatsappOutboxJobType = "bill" | "promotion" | "owner_event";
export type WhatsappOutboxStatus =
  | "pending"
  | "processing"
  | "completed"
  | "failed"
  | "skipped"
  | "unknown_needs_review";

export interface WhatsappOutboxRow {
  id: string;
  hotel_id: string | null;
  hotel_name_snapshot: string | null;
  session_id: string | null;
  idempotency_key: string;
  job_type: WhatsappOutboxJobType;
  status: WhatsappOutboxStatus;
  recipient_phone_enc: string | null;
  payload: Record<string, any>;
  attempts: number;
  max_attempts: number;
  next_run_at: string;
  locked_at: string | null;
  dispatch_started_at: string | null;
  completed_at: string | null;
  last_error: string | null;
  provider_message_id: string | null;
  whatsapp_log_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface WhatsappOutboxDeps {
  sb?: any;
  fetchImpl?: typeof fetch;
  appUrl?: string;
  now?: () => number;
  processJobOverride?: (job: WhatsappOutboxRow) => Promise<void>;
  promotionHandler?: (
    sb: any,
    job: WhatsappOutboxRow,
    deps?: WhatsappOutboxDeps
  ) => Promise<OutboxDispatchOutcome>;
}

export interface OutboxDispatchOutcome {
  status: "completed" | "failed" | "skipped" | "unknown_needs_review" | "rescheduled";
  providerMessageId?: string | null;
  whatsappLogId?: string | null;
  error?: string;
}

function tryEncryptRecipientPhone(e164: string): string | null {
  try {
    return encryptWhatsappSecret(e164);
  } catch {
    return null;
  }
}

export function resolveRecipientPhoneFromJob(
  job: WhatsappOutboxRow,
  fallbackRawPhone?: string | null
) {
  if (job.recipient_phone_enc) {
    try {
      const dec = decryptWhatsappSecret(job.recipient_phone_enc);
      const norm = normalizePhone(dec);
      if (norm.valid) return norm;
    } catch {
      // Fallback cleanly to session phone
    }
  }
  if (fallbackRawPhone) {
    return normalizePhone(fallbackRawPhone);
  }
  return normalizePhone(null);
}

/**
 * Enqueues strictly ONE WhatsApp bill job per session in `whatsapp_outbox`.
 * Never throws or blocks payment completion.
 */
export async function enqueueWhatsappBillJob(
  input: {
    sessionId: string;
    hotelId?: string | null;
    hotel?: Partial<Hotel> | null;
    session?: Partial<TableSession> | null;
    phoneNumber?: string | null;
    orderNumber?: number | null;
    total?: number | null;
    orderType?: string | null;
    paymentMethod?: string | null;
  },
  deps?: WhatsappOutboxDeps
): Promise<{ enqueued: boolean; duplicate?: boolean; skippedReason?: string; outboxId?: string }> {
  const sb = deps?.sb ?? createAdminClient();
  const sessionId = String(input.sessionId || "").trim();
  if (!sessionId) {
    return { enqueued: false, skippedReason: "missing_session_id" };
  }

  let session = input.session ?? null;
  if (!session || (!input.phoneNumber && session.customer_phone === undefined) || !input.hotelId) {
    const { data: loadedSession } = await sb
      .from("table_sessions")
      .select("id, hotel_id, order_number, total, order_type, payment_method, customer_phone")
      .eq("id", sessionId)
      .maybeSingle();
    if (loadedSession) {
      session = { ...loadedSession, ...(session ?? {}) };
    }
  }

  const hotelId = input.hotelId || input.hotel?.id || session?.hotel_id || null;
  if (!hotelId) {
    return { enqueued: false, skippedReason: "missing_hotel_id" };
  }

  let hotel = input.hotel ?? null;
  if (!hotel || hotel.whatsapp_bill_enabled === undefined) {
    const { data: loadedHotel } = await sb
      .from("hotels")
      .select("id, name, whatsapp_bill_enabled, whatsapp_paused")
      .eq("id", hotelId)
      .maybeSingle();
    if (loadedHotel) {
      hotel = { ...loadedHotel, ...(hotel ?? {}) };
    }
  }

  if (!hotel?.whatsapp_bill_enabled || hotel?.whatsapp_paused) {
    return { enqueued: false, skippedReason: "whatsapp_disabled_or_paused" };
  }

  const rawPhone = input.phoneNumber ?? session?.customer_phone ?? null;
  const phone = normalizePhone(rawPhone);
  if (!phone.valid) {
    return { enqueued: false, skippedReason: "missing_or_invalid_phone" };
  }

  const orderNum = input.orderNumber ?? session?.order_number ?? null;
  const orderRef = orderNum ? `#${orderNum}` : sessionId.slice(0, 8).toUpperCase();
  const totalNum = Number(input.total ?? session?.total ?? 0);
  const totalText = formatINR(Number.isFinite(totalNum) ? totalNum : 0);

  const rowPayload = {
    hotel_id: hotelId,
    hotel_name_snapshot: hotel?.name ?? "Our Restaurant",
    session_id: sessionId,
    idempotency_key: `bill:${sessionId}`,
    job_type: "bill" as const,
    status: "pending" as const,
    recipient_phone_enc: tryEncryptRecipientPhone(phone.e164),
    payload: {
      orderRef,
      totalText,
      orderType: input.orderType ?? session?.order_type ?? "dine_in",
      paymentMethod: input.paymentMethod ?? session?.payment_method ?? null,
    },
  };

  const { data: inserted, error } = await sb
    .from("whatsapp_outbox")
    .insert(rowPayload)
    .select("id")
    .maybeSingle();

  if (error) {
    if (error.code === "23505" || /duplicate key/i.test(String(error.message || ""))) {
      return { enqueued: false, duplicate: true };
    }
    throw new Error(error.message || "Failed to enqueue WhatsApp bill job");
  }

  return { enqueued: true, outboxId: inserted?.id };
}

/**
 * Triggers the outbox worker HTTP endpoint asynchronously without awaiting or throwing.
 * Fails silently if CRON_SECRET or app URL isn't available; `pg_cron` picks up within 60s.
 */
export function triggerWhatsappWorkerAsync(deps?: WhatsappOutboxDeps): void {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) return;

  const baseUrl = (deps?.appUrl ?? getAppUrl()).trim().replace(/\/+$/, "");
  if (!baseUrl || (!baseUrl.startsWith("https://") && !baseUrl.startsWith("http://localhost"))) {
    return;
  }

  const fetchFn = deps?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);

  fetchFn(`${baseUrl}/api/cron/whatsapp-worker`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cronSecret}`,
    },
    body: JSON.stringify({ source: "checkout_kick" }),
    signal: controller.signal,
  })
    .catch(() => {})
    .finally(() => clearTimeout(timer));
}

/**
 * Fire-and-forget wrapper called by every payment settlement path (Dine-in, Quick Service, Takeaway, Webhook).
 * Guaranteed never to reject or slow down payment completion.
 */
export function enqueueAndKickWhatsappBill(
  input: Parameters<typeof enqueueWhatsappBillJob>[0],
  deps?: WhatsappOutboxDeps
): void {
  enqueueWhatsappBillJob(input, deps)
    .then((res) => {
      if (res.enqueued) {
        triggerWhatsappWorkerAsync(deps);
      }
    })
    .catch((err) => {
      console.error("[WhatsApp Outbox] Enqueue failed (non-blocking):", sanitizeWhatsappError(err));
    });
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = META_HTTP_TIMEOUT_MS
): Promise<Response> {
  if (init.signal) {
    return fetchFn(url, init);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function dispatchMetaTemplateForOutbox(
  sb: any,
  opts: {
    job: WhatsappOutboxRow;
    hotel: Hotel;
    accessToken: string;
    phoneNumberId: string;
    metaDigits: string;
    templateName: string;
    languageCode: string;
    bodyValues: string[];
    buttonUrlSuffix?: string;
    messageCategory: "bill" | "promotion";
    providerType: "custom" | "platform";
    markPromotionState?: (status: "accepted" | "failed", err?: string | null) => Promise<void>;
  },
  deps?: WhatsappOutboxDeps
): Promise<OutboxDispatchOutcome> {
  const fetchFn = deps?.fetchImpl ?? fetch;
  const version = getMetaGraphApiVersion();

  // Stamp dispatch_started_at in DB IMMEDIATELY BEFORE calling Meta HTTP API.
  const { data: stamped, error: stampErr } = await sb.rpc(
    "mark_whatsapp_outbox_dispatch_started",
    { p_outbox_id: opts.job.id }
  );
  if (stampErr || !stamped) {
    return {
      status: "unknown_needs_review",
      error: stampErr?.message || "Could not stamp dispatch_started_at before HTTP request.",
    };
  }

  const components: any[] = [];
  if (opts.bodyValues.length > 0) {
    components.push({
      type: "body",
      parameters: opts.bodyValues.map((text) => ({ type: "text", text: String(text ?? "").trim() })),
    });
  }
  if (opts.buttonUrlSuffix && opts.buttonUrlSuffix.trim()) {
    components.push({
      type: "button",
      sub_type: "url",
      index: "0",
      parameters: [{ type: "text", text: opts.buttonUrlSuffix.trim() }],
    });
  }

  const url = `https://graph.facebook.com/${version}/${encodeURIComponent(opts.phoneNumberId)}/messages`;
  let response: Response;
  let rawText = "";

  try {
    response = await fetchWithTimeout(fetchFn, url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: opts.metaDigits,
        type: "template",
        template: {
          name: opts.templateName,
          language: { code: opts.languageCode },
          ...(components.length > 0 ? { components } : {}),
        },
      }),
    });
    rawText = await response.text();
  } catch (networkOrAbortErr) {
    // Ambiguous network error or timeout AFTER dispatch_started_at: Meta may have sent the message!
    const msg = `Send timed out or lost connection mid-request; marked unknown_needs_review (never auto-resent): ${sanitizeWhatsappError(networkOrAbortErr)}`;
    await sb
      .from("whatsapp_outbox")
      .update({
        status: "unknown_needs_review",
        locked_at: null,
        last_error: msg,
        updated_at: new Date().toISOString(),
      })
      .eq("id", opts.job.id);

    return { status: "unknown_needs_review", error: msg };
  }

  // HTTP 5xx from Meta after dispatch_started_at is also treated as ambiguous (never auto-resend)
  if (response.status >= 500) {
    const msg = `Meta returned HTTP ${response.status} mid-dispatch; marked unknown_needs_review (never auto-resent).`;
    await sb
      .from("whatsapp_outbox")
      .update({
        status: "unknown_needs_review",
        locked_at: null,
        last_error: msg,
        updated_at: new Date().toISOString(),
      })
      .eq("id", opts.job.id);

    return { status: "unknown_needs_review", error: msg };
  }

  let parsed: any = {};
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch {
    parsed = {};
  }

  const wamid =
    Array.isArray(parsed?.messages) && typeof parsed.messages[0]?.id === "string"
      ? parsed.messages[0].id.trim()
      : "";

  if (response.ok && !parsed?.error && wamid) {
    const { data: logRow } = await sb
      .from("whatsapp_logs")
      .insert({
        hotel_id: opts.hotel.id,
        hotel_name_snapshot: opts.hotel.name ?? opts.job.hotel_name_snapshot,
        session_id: opts.job.session_id,
        outbox_id: opts.job.id,
        provider_type: opts.providerType,
        message_category: opts.messageCategory,
        status: "accepted",
        billable: false,
        provider_message_id: wamid,
        phone_number_id: opts.phoneNumberId,
        template_name: opts.templateName,
        error_message: null,
      })
      .select("id")
      .maybeSingle();

    await sb
      .from("whatsapp_outbox")
      .update({
        status: "completed",
        locked_at: null,
        completed_at: new Date().toISOString(),
        provider_message_id: wamid,
        whatsapp_log_id: logRow?.id ?? null,
        last_error: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", opts.job.id);

    await opts.markPromotionState?.("accepted", null);
    return {
      status: "completed",
      providerMessageId: wamid,
      whatsappLogId: logRow?.id ?? null,
    };
  }

  // 2xx without message id is ambiguous/broken API response -> mark failed cleanly (never auto-resend)
  const metaErrMsg = sanitizeWhatsappError(
    parsed?.error?.error_user_msg ||
      parsed?.error?.message ||
      `Meta API error or missing message ID (${response.status})`
  );

  // Explicit 429 rate-limit response proved Meta did NOT accept it -> safe to backoff retry
  if (response.status === 429 && opts.job.attempts < opts.job.max_attempts) {
    const backoffSeconds = Math.min(300, 30 * Math.pow(2, Math.max(0, opts.job.attempts - 1)));
    const nextRunAt = new Date(Date.now() + backoffSeconds * 1000).toISOString();
    await sb
      .from("whatsapp_outbox")
      .update({
        status: "pending",
        locked_at: null,
        dispatch_started_at: null,
        next_run_at: nextRunAt,
        last_error: `Rate limited (429): ${metaErrMsg}`,
        updated_at: new Date().toISOString(),
      })
      .eq("id", opts.job.id);

    return { status: "rescheduled", error: metaErrMsg };
  }

  // Clear permanent 4xx rejection -> record failed log & mark failed (and mark hotel error on 190/200/10)
  const code = Number(parsed?.error?.code || 0);
  if ([190, 200, 10, 131031].includes(code) && opts.providerType === "custom") {
    await sb
      .from("hotels")
      .update({
        whatsapp_connection_status: "error",
        whatsapp_connection_error: metaErrMsg,
      })
      .eq("id", opts.hotel.id);
  }

  const { data: failedLog } = await sb
    .from("whatsapp_logs")
    .insert({
      hotel_id: opts.hotel.id,
      hotel_name_snapshot: opts.hotel.name ?? opts.job.hotel_name_snapshot,
      session_id: opts.job.session_id,
      outbox_id: opts.job.id,
      provider_type: opts.providerType,
      message_category: opts.messageCategory,
      status: "failed",
      billable: false,
      provider_message_id: null,
      phone_number_id: opts.phoneNumberId,
      template_name: opts.templateName,
      error_message: metaErrMsg,
    })
    .select("id")
    .maybeSingle();

  await sb
    .from("whatsapp_outbox")
    .update({
      status: "failed",
      locked_at: null,
      whatsapp_log_id: failedLog?.id ?? null,
      last_error: metaErrMsg,
      updated_at: new Date().toISOString(),
    })
    .eq("id", opts.job.id);

  await opts.markPromotionState?.("failed", metaErrMsg);
  return { status: "failed", whatsappLogId: failedLog?.id ?? null, error: metaErrMsg };
}

async function markJobSkipped(
  sb: any,
  job: WhatsappOutboxRow,
  reason: string
): Promise<OutboxDispatchOutcome> {
  await sb
    .from("whatsapp_outbox")
    .update({
      status: "skipped",
      locked_at: null,
      last_error: sanitizeWhatsappError(reason),
      updated_at: new Date().toISOString(),
    })
    .eq("id", job.id);

  return { status: "skipped", error: reason };
}

async function processBillOutboxJob(
  sb: any,
  job: WhatsappOutboxRow,
  deps?: WhatsappOutboxDeps
): Promise<OutboxDispatchOutcome> {
  if (!job.hotel_id || !job.session_id) {
    return markJobSkipped(sb, job, "Missing hotel_id or session_id on bill job.");
  }

  const [{ data: hotel }, { data: session }] = await Promise.all([
    sb.from("hotels").select("*").eq("id", job.hotel_id).maybeSingle(),
    sb
      .from("table_sessions")
      .select("id, order_number, total, customer_phone")
      .eq("id", job.session_id)
      .maybeSingle(),
  ]);

  if (!hotel) {
    return markJobSkipped(sb, job, "Restaurant not found.");
  }
  if (!hotel.whatsapp_bill_enabled || hotel.whatsapp_paused) {
    return markJobSkipped(sb, job, "WhatsApp billing is disabled or paused.");
  }

  const phone = resolveRecipientPhoneFromJob(job, session?.customer_phone);
  if (!phone.valid) {
    return markJobSkipped(sb, job, "Invalid or missing customer phone number.");
  }

  // Strict mode isolation — Mode A never falls back to Mode B or another hotel.
  if (hotel.whatsapp_provider_type !== "custom") {
    return markJobSkipped(
      sb,
      job,
      "QR Dine WhatsApp (Mode B) is not active yet; skipped without fallback."
    );
  }

  if (
    hotel.whatsapp_connection_status !== "connected" ||
    !hotel.whatsapp_waba_id ||
    !hotel.whatsapp_phone_number_id ||
    !hotel.whatsapp_access_token_enc
  ) {
    return markJobSkipped(sb, job, "My own WhatsApp is not connected; skipped without fallback.");
  }

  let plainToken = "";
  try {
    plainToken = decryptWhatsappSecret(hotel.whatsapp_access_token_enc);
  } catch {
    return markJobSkipped(sb, job, "Could not decrypt Mode A access token.");
  }

  // Check bill template approval; if cached status !== APPROVED, check Meta live BEFORE skipping.
  let billTplStatus = hotel.whatsapp_templates_status?.bill?.status;
  let billTplLang = hotel.whatsapp_templates_status?.bill?.language || "en";

  if (billTplStatus !== "APPROVED") {
    try {
      const liveCheck = await fetchWabaTemplatesMap(
        getMetaGraphApiVersion(),
        hotel.whatsapp_waba_id,
        plainToken,
        deps?.fetchImpl ?? fetch,
        hotel.whatsapp_templates_status
      );
      await sb
        .from("hotels")
        .update({
          whatsapp_templates_status: liveCheck.templatesStatus,
          whatsapp_connection_error: null,
        })
        .eq("id", hotel.id);
      billTplStatus = liveCheck.templatesStatus?.bill?.status;
      billTplLang = liveCheck.templatesStatus?.bill?.language || billTplLang;
    } catch (checkErr) {
      if (checkErr instanceof WhatsappConnectError) {
        await sb
          .from("hotels")
          .update({
            whatsapp_connection_status: "error",
            whatsapp_connection_error: checkErr.message,
          })
          .eq("id", hotel.id);
        await sb
          .from("whatsapp_outbox")
          .update({
            status: "failed",
            locked_at: null,
            last_error: checkErr.message,
            updated_at: new Date().toISOString(),
          })
          .eq("id", job.id);
        return { status: "failed", error: checkErr.message };
      }

      // Transient pre-dispatch error checking Meta template status
      if (job.attempts < job.max_attempts) {
        const nextRunAt = new Date(Date.now() + 60_000).toISOString();
        const errText = sanitizeWhatsappError(checkErr);
        await sb
          .from("whatsapp_outbox")
          .update({
            status: "pending",
            locked_at: null,
            next_run_at: nextRunAt,
            last_error: `Pre-check error: ${errText}`,
            updated_at: new Date().toISOString(),
          })
          .eq("id", job.id);
        return { status: "rescheduled", error: errText };
      }
      return markJobSkipped(sb, job, "Could not verify Bill Receipt template status in Meta.");
    }
  }

  // Strictly refuse to fall back to `hello_world` or legacy templates.
  if (billTplStatus !== "APPROVED") {
    return markJobSkipped(
      sb,
      job,
      `Bill Receipt template (${QRDINE_BILL_TEMPLATE_NAME}) is ${
        billTplStatus || "MISSING"
      } in Meta; skipped without template fallback.`
    );
  }

  const orderRef =
    String(job.payload?.orderRef || "").trim() ||
    (session?.order_number ? `#${session.order_number}` : job.session_id.slice(0, 8).toUpperCase());
  const totalText =
    String(job.payload?.totalText || "").trim() ||
    formatINR(Number(session?.total ?? 0));

  return dispatchMetaTemplateForOutbox(
    sb,
    {
      job,
      hotel: hotel as Hotel,
      accessToken: plainToken,
      phoneNumberId: hotel.whatsapp_phone_number_id,
      metaDigits: phone.metaDigits,
      templateName: QRDINE_BILL_TEMPLATE_NAME,
      languageCode: billTplLang,
      bodyValues: [hotel.name || "Our Restaurant", orderRef, totalText],
      buttonUrlSuffix: job.session_id,
      messageCategory: "bill",
      providerType: "custom",
    },
    deps
  );
}

/**
 * Worker batch entry point called by `/api/cron/whatsapp-worker`.
 * 1. Recovers stale `processing` locks (`dispatch_started_at IS NOT NULL` -> `unknown_needs_review`).
 * 2. Claims due `pending` rows via `FOR UPDATE SKIP LOCKED`.
 * 3. Processes within a strict 22s deadline so `pg_net`'s 30s timeout is never exceeded.
 */
export async function processWhatsappOutboxBatch(
  opts?: {
    maxBatchSize?: number;
    maxDurationMs?: number;
    jobTypes?: WhatsappOutboxJobType[] | null;
    staleAfterSeconds?: number;
  },
  deps?: WhatsappOutboxDeps
) {
  const sb = deps?.sb ?? createAdminClient();
  const nowFn = deps?.now ?? Date.now;
  const startedAt = nowFn();
  const maxBatchSize = Math.min(Math.max(opts?.maxBatchSize ?? WORKER_DEFAULT_BATCH_SIZE, 1), 20);
  const maxDurationMs = Math.min(
    Math.max(opts?.maxDurationMs ?? WORKER_MAX_BATCH_DURATION_MS, 1000),
    25_000
  );

  // 1. Recover stale locks first (never auto-resends mid-request unknowns)
  const { data: recoveredRows, error: recoverErr } = await sb.rpc(
    "recover_stale_whatsapp_outbox",
    { p_stale_after_seconds: opts?.staleAfterSeconds ?? 180 }
  );
  if (recoverErr) {
    console.error("[WhatsApp Worker] Recover failed:", recoverErr.message);
  }

  // 2. Claim batch atomically
  const { data: claimedRows, error: claimErr } = await sb.rpc("claim_whatsapp_outbox", {
    p_limit: maxBatchSize,
    p_job_types: opts?.jobTypes ?? null,
  });
  if (claimErr) {
    throw new Error(claimErr.message || "Failed to claim outbox jobs");
  }

  const jobs: WhatsappOutboxRow[] = Array.isArray(claimedRows) ? claimedRows : [];
  const summary = {
    recovered: Array.isArray(recoveredRows) ? recoveredRows : [],
    claimed: jobs.length,
    completed: 0,
    failed: 0,
    skipped: 0,
    unknownNeedsReview: 0,
    rescheduled: 0,
    deferredByDeadline: 0,
    durationMs: 0,
  };

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];

    // If batch deadline is reached before starting this job (prior to dispatch), release lock back to pending cleanly
    if (nowFn() - startedAt >= maxDurationMs) {
      await sb
        .from("whatsapp_outbox")
        .update({
          status: "pending",
          locked_at: null,
          attempts: Math.max(0, job.attempts - 1),
          updated_at: new Date().toISOString(),
        })
        .eq("id", job.id)
        .is("dispatch_started_at", null);
      summary.deferredByDeadline++;
      continue;
    }

    if (deps?.processJobOverride) {
      await deps.processJobOverride(job);
      continue;
    }

    let outcome: OutboxDispatchOutcome;
    if (job.job_type === "bill") {
      outcome = await processBillOutboxJob(sb, job, deps);
    } else if (job.job_type === "promotion") {
      if (deps?.promotionHandler) {
        outcome = await deps.promotionHandler(sb, job, deps);
      } else {
        const { processPromotionOutboxJob } = await import("./whatsapp-promotions");
        outcome = await processPromotionOutboxJob(sb, job, deps);
      }
    } else {
      outcome = await markJobSkipped(
        sb,
        job,
        `Unsupported or disabled outbox job_type "${job.job_type}"`
      );
    }

    if (outcome.status === "completed") summary.completed++;
    else if (outcome.status === "failed") summary.failed++;
    else if (outcome.status === "skipped") summary.skipped++;
    else if (outcome.status === "unknown_needs_review") summary.unknownNeedsReview++;
    else if (outcome.status === "rescheduled") summary.rescheduled++;
  }

  // Opportunistically check PENDING custom offer templates if time remains in this batch
  if (!deps?.processJobOverride && nowFn() - startedAt < maxDurationMs - 4000) {
    try {
      const { syncPendingCustomOfferTemplates } = await import("./custom-offer-templates");
      await syncPendingCustomOfferTemplates(sb, { fetchImpl: deps?.fetchImpl });
    } catch {
      // Non-fatal: never interrupt bill or promotion batch reporting
    }
  }

  summary.durationMs = nowFn() - startedAt;
  return summary;
}
