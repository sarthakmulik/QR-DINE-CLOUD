import { createAdminClient } from "@/lib/supabase/admin";
import { sendOwnerEventEmail } from "@/lib/email";
import { normalizePhone } from "@/lib/phone";
import { formatINR } from "@/lib/utils";
import { calculateWhatsappCost, getBillableWhatsappUsage } from "@/lib/whatsapp-billing";

export type OwnerNotificationEventType =
  | "signup"
  | "plan_change"
  | "payment_received"
  | "due_7d"
  | "due_3d"
  | "due_1d"
  | "overdue"
  | "announcement";

export interface OwnerNotificationRecord {
  id: string;
  hotel_id: string | null;
  hotel_name_snapshot: string;
  event_type: OwnerNotificationEventType;
  title: string;
  body: string;
  metadata: Record<string, any>;
  idempotency_key: string;
  dashboard_read_at: string | null;
  email_status: "pending" | "sent" | "skipped" | "failed";
  email_sent_at: string | null;
  email_error: string | null;
  whatsapp_status: "pending" | "sent" | "manual_sent" | "skipped" | "failed";
  whatsapp_sent_at: string | null;
  whatsapp_manual_sent_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface OwnerNotificationsDeps {
  sb?: any;
  sendEmailFn?: typeof sendOwnerEventEmail;
  now?: () => Date;
}

export function buildWhatsappMeUrl(ownerPhone?: string | null, messageText?: string): string | null {
  const normalized = normalizePhone(ownerPhone);
  if (!normalized.valid || !normalized.metaDigits) {
    return null;
  }
  const text = String(messageText || "").trim();
  return `https://wa.me/${normalized.metaDigits}?text=${encodeURIComponent(text)}`;
}

export function formatOwnerNotificationWhatsappText(row: {
  hotel_name_snapshot: string;
  title: string;
  body: string;
}) {
  return `Hi ${row.hotel_name_snapshot} team,\n\n${row.title}\n${row.body}\n\n— QR Dine Cloud`;
}

/**
 * Inserts an idempotent owner notification row (visible in dashboard) and emails the owner if SMTP is configured.
 * Duplicate idempotency keys are silently skipped without re-sending email or creating duplicate rows.
 */
export async function createOwnerNotification(
  input: {
    hotelId: string;
    hotelNameSnapshot: string;
    ownerName?: string | null;
    ownerEmail?: string | null;
    eventType: OwnerNotificationEventType;
    title: string;
    body: string;
    idempotencyKey: string;
    metadata?: Record<string, any>;
  },
  deps?: OwnerNotificationsDeps
): Promise<{ created: boolean; duplicate?: boolean; notification?: OwnerNotificationRecord | null }> {
  const sb = deps?.sb ?? createAdminClient();
  const sendEmailFn = deps?.sendEmailFn ?? sendOwnerEventEmail;

  const { data: inserted, error } = await sb
    .from("owner_notifications")
    .insert({
      hotel_id: input.hotelId,
      hotel_name_snapshot: input.hotelNameSnapshot,
      event_type: input.eventType,
      title: input.title,
      body: input.body,
      metadata: input.metadata ?? {},
      idempotency_key: input.idempotencyKey,
      email_status: "pending",
      whatsapp_status: "pending",
    })
    .select("*")
    .maybeSingle();

  if (error) {
    if (error.code === "23505" || /duplicate key/i.test(String(error.message || ""))) {
      return { created: false, duplicate: true };
    }
    throw new Error(error.message || "Failed to create owner notification");
  }

  if (!inserted) {
    return { created: false, duplicate: true };
  }

  let emailStatus: "sent" | "skipped" | "failed" = "skipped";
  let emailError: string | null = null;
  let emailSentAt: string | null = null;

  if (input.ownerEmail) {
    const emailRes = await sendEmailFn({
      to: input.ownerEmail,
      ownerName: input.ownerName,
      hotelName: input.hotelNameSnapshot,
      title: input.title,
      body: input.body,
    });
    emailStatus = emailRes.status;
    emailError = emailRes.error ?? null;
    emailSentAt = emailRes.status === "sent" ? new Date().toISOString() : null;
  } else {
    emailStatus = "skipped";
    emailError = "Owner email missing";
  }

  const { data: updated } = await sb
    .from("owner_notifications")
    .update({
      email_status: emailStatus,
      email_sent_at: emailSentAt,
      email_error: emailError,
      updated_at: new Date().toISOString(),
    })
    .eq("id", inserted.id)
    .select("*")
    .maybeSingle();

  return {
    created: true,
    notification: (updated ?? { ...inserted, email_status: emailStatus, email_error: emailError }) as OwnerNotificationRecord,
  };
}

export function classifyDueEvent(diffDays: number): {
  eventType: "due_7d" | "due_3d" | "due_1d" | "overdue";
  timingLabel: string;
} | null {
  if (diffDays === 7) return { eventType: "due_7d", timingLabel: "is due in 7 days" };
  if (diffDays === 3 || diffDays === 2) {
    return { eventType: "due_3d", timingLabel: `is due in ${diffDays} days` };
  }
  if (diffDays === 1) return { eventType: "due_1d", timingLabel: "is due tomorrow" };
  if (diffDays === 0) return { eventType: "due_1d", timingLabel: "is due TODAY" };
  if (diffDays <= -1) {
    return {
      eventType: "overdue",
      timingLabel: `is overdue by ${Math.abs(diffDays)} day${Math.abs(diffDays) === 1 ? "" : "s"}`,
    };
  }
  return null;
}

/**
 * Generates idempotent billing reminder notifications (dashboard + email if configured + admin wa.me queue).
 * Auto-suspend stays OFF unless BOTH `AUTO_SUSPEND_ENABLED=true` AND `platform_settings.auto_suspend_enabled=true`.
 */
export async function runOwnerBillingNotifications(
  opts?: { dryRun?: boolean; today?: Date },
  deps?: OwnerNotificationsDeps
) {
  const sb = deps?.sb ?? createAdminClient();
  const today = opts?.today ? new Date(opts.today) : new Date();
  today.setHours(0, 0, 0, 0);

  const { data: settings, error: settingsErr } = await sb
    .from("platform_settings")
    .select("whatsapp_rate, auto_suspend_enabled")
    .eq("id", "00000000-0000-0000-0000-000000000001")
    .maybeSingle();

  if (settingsErr) throw settingsErr;

  const rate = Number(settings?.whatsapp_rate || 0);
  // Strict safety: BOTH env and DB flag must be true; default stays OFF.
  const autoSuspendEnabled =
    process.env.AUTO_SUSPEND_ENABLED === "true" && Boolean(settings?.auto_suspend_enabled);

  const { data: hotels, error } = await sb
    .from("hotels")
    .select("id, name, status, owner_name, owner_email, owner_phone, billing_amount, last_payment_date, next_due_date")
    .in("status", ["active", "suspended"]);

  if (error) throw error;

  const usageByHotel = await getBillableWhatsappUsage(sb, hotels || []);

  let createdCount = 0;
  let duplicateCount = 0;
  let emailedCount = 0;
  let wouldSuspendCount = 0;
  let wouldRemindCount = 0;

  const preview: Array<{
    hotelId: string;
    name: string;
    status: string;
    nextDueDate: string | null;
    lastPaymentDate: string | null;
    diffDays: number | null;
    billableWhatsappMessages: number;
    waCost: number;
    baseDue: number;
    totalDue: number;
    action: "would_suspend" | "would_remind" | "none" | "skipped_missing_fields";
  }> = [];

  for (const hotel of hotels || []) {
    const baseDue = Number(hotel.billing_amount || 0);
    const billableCount = usageByHotel[hotel.id]?.platform || 0;
    const waCost = calculateWhatsappCost(billableCount, rate);
    const totalDue = Math.round((baseDue + waCost) * 100) / 100;

    if (!hotel.next_due_date) {
      preview.push({
        hotelId: hotel.id,
        name: hotel.name,
        status: hotel.status,
        nextDueDate: null,
        lastPaymentDate: hotel.last_payment_date ?? null,
        diffDays: null,
        billableWhatsappMessages: billableCount,
        waCost,
        baseDue,
        totalDue,
        action: "skipped_missing_fields",
      });
      continue;
    }

    const dueDate = new Date(hotel.next_due_date);
    dueDate.setHours(0, 0, 0, 0);
    const diffDays = Math.ceil((dueDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
    const dueCycleKey = dueDate.toISOString().slice(0, 10);

    const classified = hotel.status === "active" ? classifyDueEvent(diffDays) : null;
    const isOverdueForSuspend = diffDays <= -2 && hotel.status === "active";

    let action: "would_suspend" | "would_remind" | "none" = "none";
    if (isOverdueForSuspend) {
      action = "would_suspend";
      wouldSuspendCount++;
    } else if (classified) {
      action = "would_remind";
      wouldRemindCount++;
    }

    preview.push({
      hotelId: hotel.id,
      name: hotel.name,
      status: hotel.status,
      nextDueDate: hotel.next_due_date,
      lastPaymentDate: hotel.last_payment_date ?? null,
      diffDays,
      billableWhatsappMessages: billableCount,
      waCost,
      baseDue,
      totalDue,
      action,
    });

    if (opts?.dryRun || !classified) {
      continue;
    }

    const idempotencyKey = `${classified.eventType}:${hotel.id}:${dueCycleKey}`;
    const title =
      classified.eventType === "overdue"
        ? "Subscription Payment Overdue"
        : "Subscription Renewal Reminder";
    const body = `Your QR Dine Cloud subscription ${classified.timingLabel}. Total due: ${formatINR(
      totalDue
    )} (Base plan: ${formatINR(baseDue)}${waCost > 0 ? ` + WhatsApp usage: ${formatINR(waCost)}` : ""}).`;

    const res = await createOwnerNotification(
      {
        hotelId: hotel.id,
        hotelNameSnapshot: hotel.name,
        ownerName: hotel.owner_name,
        ownerEmail: hotel.owner_email,
        eventType: classified.eventType,
        title,
        body,
        idempotencyKey,
        metadata: {
          dueDate: dueCycleKey,
          diffDays,
          totalDue,
          baseDue,
          waCost,
        },
      },
      deps
    );

    if (res.created) {
      createdCount++;
      if (res.notification?.email_status === "sent") emailedCount++;
    } else if (res.duplicate) {
      duplicateCount++;
    }
  }

  return {
    autoSuspendEnabled,
    rate,
    createdCount,
    duplicateCount,
    emailedCount,
    wouldSuspendCount,
    wouldRemindCount,
    suspendedCount: 0, // Auto-suspend stays off by design
    preview,
  };
}
