import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { runOwnerBillingNotifications } from "@/lib/owner-notifications";
import { cleanupOldOrderSubmissions } from "@/lib/order-idempotency";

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

    const sb = createAdminClient();
    const result = await runOwnerBillingNotifications({ dryRun }, { sb });

    let orderSubmissionsDeleted = 0;
    if (!dryRun) {
      try {
        orderSubmissionsDeleted = await cleanupOldOrderSubmissions(sb, 24, 500);
      } catch (cleanupErr) {
        console.error("[Billing Cron] order_submissions cleanup failed (non-blocking):", cleanupErr);
      }
    }

    if (dryRun) {
      return NextResponse.json({
        success: true,
        dryRun: true,
        autoSuspendEnabled: result.autoSuspendEnabled,
        rate: result.rate,
        wouldSuspendCount: result.wouldSuspendCount,
        wouldRemindCount: result.wouldRemindCount,
        hotels: result.preview,
      });
    }

    return NextResponse.json({
      success: true,
      dryRun: false,
      autoSuspendEnabled: result.autoSuspendEnabled,
      createdCount: result.createdCount,
      duplicateCount: result.duplicateCount,
      emailedCount: result.emailedCount,
      suspendedCount: result.suspendedCount,
      skippedSuspendCount: result.autoSuspendEnabled ? 0 : result.wouldSuspendCount,
      orderSubmissionsDeleted,
    });
  } catch (err: any) {
    console.error("Cron Error:", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
