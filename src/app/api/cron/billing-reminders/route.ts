import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  getWhatsappTemplateNames,
  sendWhatsappTemplateMessage,
} from "@/lib/whatsapp-service";
import {
  calculateWhatsappCost,
  getBillableWhatsappUsage,
} from "@/lib/whatsapp-billing";
import { formatINR } from "@/lib/utils";

export const dynamic = "force-dynamic";

function isAuthorizedCronRequest(authHeader: string | null, expectedSecret: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const supplied = authHeader.slice("Bearer ".length);
  const suppliedBuf = Buffer.from(supplied, "utf8");
  const expectedBuf = Buffer.from(expectedSecret, "utf8");
  if (suppliedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(suppliedBuf, expectedBuf);
}

export async function GET(req: Request) {
  try {
    const cronSecret = process.env.CRON_SECRET?.trim();
    if (!cronSecret) {
      console.error("[Billing Cron] CRON_SECRET is missing. Failing closed.");
      return NextResponse.json({ error: "Cron secret not configured" }, { status: 500 });
    }

    const authHeader = req.headers.get("authorization");
    if (!isAuthorizedCronRequest(authHeader, cronSecret)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const dryRun = searchParams.get("dryRun") === "true" || searchParams.get("dry_run") === "true";
    const autoSuspendEnabled = process.env.AUTO_SUSPEND_ENABLED === "true";

    const sb = createAdminClient();

    // 1. Fetch platform settings for whatsapp rate
    const { data: settings, error: settingsErr } = await sb
      .from("platform_settings")
      .select("whatsapp_rate")
      .eq("id", "00000000-0000-0000-0000-000000000001")
      .maybeSingle();

    if (settingsErr) throw settingsErr;
    const rate = Number(settings?.whatsapp_rate || 0);

    // 2. Fetch active/suspended hotels with valid snake_case schema column names
    const { data: hotels, error } = await sb
      .from("hotels")
      .select("id, name, status, owner_phone, billing_amount, last_payment_date, next_due_date")
      .in("status", ["active", "suspended"]);

    if (error) throw error;

    const usageByHotel = await getBillableWhatsappUsage(sb, hotels || []);
    const templates = getWhatsappTemplateNames();

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    let sentCount = 0;
    let failedCount = 0;
    let suspendedCount = 0;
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

      if (!hotel.next_due_date || !hotel.owner_phone) {
        preview.push({
          hotelId: hotel.id,
          name: hotel.name,
          status: hotel.status,
          nextDueDate: hotel.next_due_date ?? null,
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

      const diffTime = dueDate.getTime() - today.getTime();
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

      const isOverdueForSuspend = diffDays <= -2 && hotel.status === "active";
      const isReminderDay = [3, 2, 1, 0, -1].includes(diffDays) && hotel.status === "active";

      let action: "would_suspend" | "would_remind" | "none" = "none";
      if (isOverdueForSuspend) {
        action = "would_suspend";
        wouldSuspendCount++;
      } else if (isReminderDay) {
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

      if (dryRun) {
        continue;
      }

      // Auto-suspend only when explicitly enabled via AUTO_SUSPEND_ENABLED=true
      if (isOverdueForSuspend) {
        if (!autoSuspendEnabled) {
          continue;
        }
        await sb.from("hotels").update({ status: "suspended" }).eq("id", hotel.id);
        const res = await sendWhatsappTemplateMessage({
          phoneNumber: hotel.owner_phone,
          templateName: templates.suspended,
          bodyValues: [hotel.name, formatINR(totalDue)],
          hotelId: hotel.id,
          isBill: false,
          twilioContentSid: process.env.TWILIO_SUSPENDED_CONTENT_SID,
          twilioFallbackText: `Account Suspended: Hi ${hotel.name}, your QR Dine Cloud account has been suspended due to non-payment of ${formatINR(totalDue)}.`,
        });
        if (res.ok) sentCount++;
        else failedCount++;
        suspendedCount++;
        continue;
      }

      if (isReminderDay) {
        let timingText = "";
        if (diffDays > 0) timingText = `is due in ${diffDays} day(s)`;
        else if (diffDays === 0) timingText = "is due TODAY";
        else timingText = "is OVERDUE by 1 day";

        const res = await sendWhatsappTemplateMessage({
          phoneNumber: hotel.owner_phone,
          templateName: templates.reminder,
          bodyValues: [
            hotel.name,
            timingText,
            formatINR(totalDue),
            formatINR(baseDue),
            formatINR(waCost),
          ],
          hotelId: hotel.id,
          isBill: false,
          twilioContentSid: process.env.TWILIO_REMINDER_CONTENT_SID,
          twilioFallbackText: `Billing Reminder: Hi ${hotel.name}, your subscription ${timingText}. Total Due: ${formatINR(totalDue)} (Base: ${formatINR(baseDue)} + WA: ${formatINR(waCost)}).`,
        });
        if (res.ok) sentCount++;
        else failedCount++;
      }
    }

    if (dryRun) {
      return NextResponse.json({
        success: true,
        dryRun: true,
        autoSuspendEnabled,
        rate,
        wouldSuspendCount,
        wouldRemindCount,
        hotels: preview,
      });
    }

    return NextResponse.json({
      success: true,
      dryRun: false,
      autoSuspendEnabled,
      sentCount,
      failedCount,
      suspendedCount,
      skippedSuspendCount: autoSuspendEnabled ? 0 : wouldSuspendCount,
    });
  } catch (err: any) {
    console.error("Cron Error:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
