import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { processWhatsappOutboxBatch } from "@/lib/whatsapp-outbox";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

function isAuthorizedWorkerRequest(authHeader: string | null, expectedSecret: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const supplied = authHeader.slice("Bearer ".length);
  const suppliedBuf = Buffer.from(supplied, "utf8");
  const expectedBuf = Buffer.from(expectedSecret, "utf8");
  if (suppliedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(suppliedBuf, expectedBuf);
}

async function handleWorker(req: Request) {
  try {
    const cronSecret = process.env.CRON_SECRET?.trim();
    if (!cronSecret) {
      console.error("[WhatsApp Worker] CRON_SECRET is missing. Failing closed.");
      return NextResponse.json({ error: "Cron secret not configured" }, { status: 500 });
    }

    const authHeader = req.headers.get("authorization");
    if (!isAuthorizedWorkerRequest(authHeader, cronSecret)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const result = await processWhatsappOutboxBatch({
      maxBatchSize: 10,
      maxDurationMs: 22_000,
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (err: any) {
    console.error("[WhatsApp Worker] Execution error:", err?.message || err);
    return NextResponse.json(
      { ok: false, error: err?.message || "Worker failed" },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  return handleWorker(req);
}

export async function GET(req: Request) {
  return handleWorker(req);
}
