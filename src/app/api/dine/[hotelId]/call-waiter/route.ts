import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyTableSignature } from "@/lib/crypto";
import { sendStaffPushSequential, sendStaffPush } from "@/lib/push";
import { consumeRateLimit } from "@/lib/rate-limit";
import { revalidateTag } from "next/cache";

const WAITER_TABLE_WINDOW_MS = 30 * 1000; // 1 call per table every 30s
const WAITER_IP_MAX = 60; // high cap for shared restaurant Wi-Fi NAT
const WAITER_IP_WINDOW_MS = 5 * 60 * 1000;

export async function POST(
  req: NextRequest,
  props: { params: Promise<{ hotelId: string }> }
) {
  try {
    const { hotelId } = await props.params;
    const body = await req.json();
    const { tableNumber, signature, reason = "assistance", sessionId } = body;

    const parsedTableNum = parseInt(tableNumber);
    if (isNaN(parsedTableNum) || parsedTableNum < 1) {
      return NextResponse.json({ error: "Invalid table number." }, { status: 400 });
    }

    const sb = createAdminClient();

    // 1. Verify plan access and secure_qr configuration
    const { data: hotel } = await sb
      .from("hotels")
      .select("plan, secure_qr")
      .eq("id", hotelId)
      .single();

    if (!hotel) {
      return NextResponse.json({ error: "Restaurant not found." }, { status: 404 });
    }

    // Cryptographic Anti-Tampering Check
    if (hotel.secure_qr && !verifyTableSignature(hotelId, parsedTableNum, signature)) {
      return NextResponse.json({ error: "invalid_qr" }, { status: 403 });
    }

    const planLower = hotel.plan.toLowerCase();
    if (planLower === "basic") {
      return NextResponse.json(
        { error: "Call Waiter service is not enabled on this plan." },
        { status: 403 }
      );
    }

    // Verify optional sessionId belongs to this hotel
    if (sessionId) {
      const { data: validSession } = await sb
        .from("table_sessions")
        .select("id")
        .eq("id", sessionId)
        .eq("hotel_id", hotelId)
        .maybeSingle();

      if (!validSession) {
        return NextResponse.json({ error: "Invalid table session." }, { status: 404 });
      }
    }

    // Atomic DB-backed rate limits: tight per table, high cap per shared restaurant Wi-Fi IP
    const ip =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip") ||
      "127.0.0.1";

    const [tableLimit, ipLimit] = await Promise.all([
      consumeRateLimit(`waiter:tbl:${hotelId}:${parsedTableNum}`, 1, WAITER_TABLE_WINDOW_MS, sb),
      consumeRateLimit(`waiter:ip:${hotelId}:${ip}`, WAITER_IP_MAX, WAITER_IP_WINDOW_MS, sb),
    ]);

    if (!tableLimit.allowed) {
      return NextResponse.json(
        { error: `Please wait ${tableLimit.lockTimeLeft} seconds before calling the waiter again.` },
        { status: 429, headers: { "Retry-After": String(tableLimit.lockTimeLeft) } }
      );
    }

    if (!ipLimit.allowed) {
      return NextResponse.json(
        { error: "Too many waiter requests from this network. Please wait a moment." },
        { status: 429, headers: { "Retry-After": String(ipLimit.lockTimeLeft) } }
      );
    }

    // 2. Insert waiter request
    const { data: request, error } = await sb
      .from("waiter_requests")
      .insert({
        hotel_id: hotelId,
        table_number: parsedTableNum,
        status: "pending",
        reason,
        session_id: sessionId || null,
      })
      .select("*")
      .single();

    if (error) throw error;

    const pushTitle =
      reason === "cash_collection"
        ? `💵 Cash Collection: Table ${parsedTableNum}`
        : `🔔 Table ${parsedTableNum} — Waiter Needed!`;

    const pushBody =
      reason === "cash_collection"
        ? `Table ${parsedTableNum} is ready to pay with Cash.`
        : `Table ${parsedTableNum} is calling for assistance.`;

    // MUST await this so serverless environments (Vercel) don't kill the Firebase JWT handshake!
    const assignedStaffId = await sendStaffPushSequential(hotelId, {
      title: pushTitle,
      body: pushBody,
      tag: `waiter-${hotelId}-${parsedTableNum}`,
      url: "/staff",
      channelId: "waiter_alerts",
    });

    if (assignedStaffId) {
      await sb.from("waiter_requests").update({ assigned_staff_id: assignedStaffId }).eq("id", request.id);
      request.assigned_staff_id = assignedStaffId;
    }

    const requestId = request.id;

    // Level 1 Escalation: 3 Minutes (Broadcast to all waiters)
    setTimeout(async () => {
      try {
        const checkSb = createAdminClient();
        const { data: check } = await checkSb.from("waiter_requests").select("status").eq("id", requestId).single();
        if (check && check.status === "pending") {
          await checkSb.from("waiter_requests").update({ assigned_staff_id: null }).eq("id", requestId);

          sendStaffPush(hotelId, {
            title: `⚠️ ESCALATION: Table ${parsedTableNum}`,
            body: `Table ${parsedTableNum} has been waiting for 3 minutes! Any waiter respond!`,
            tag: `waiter-${hotelId}-${parsedTableNum}`,
            url: "/staff",
            channelId: "waiter_alerts",
          });
        }
      } catch {
        // silent fail for background task
      }
    }, 3 * 60 * 1000);

    // Level 2 Escalation: 5 Minutes (Critical Broadcast)
    setTimeout(async () => {
      try {
        const checkSb = createAdminClient();
        const { data: check } = await checkSb.from("waiter_requests").select("status").eq("id", requestId).single();
        if (check && check.status === "pending") {
          sendStaffPush(hotelId, {
            title: `🚨 CRITICAL: Table ${parsedTableNum}`,
            body: `Table ${parsedTableNum} has been ignored for 5 minutes!`,
            tag: `waiter-${hotelId}-${parsedTableNum}`,
            url: "/staff",
            channelId: "waiter_alerts",
          });
        }
      } catch {
        // silent fail for background task
      }
    }, 5 * 60 * 1000);

    revalidateTag(`staff-overview-${hotelId}`);

    return NextResponse.json(request);
  } catch (err: any) {
    console.error("Error calling waiter:", err);
    return NextResponse.json({ error: "Server error calling waiter." }, { status: 500 });
  }
}
