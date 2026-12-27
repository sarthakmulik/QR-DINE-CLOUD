import { NextResponse } from "next/server";
import { getAuthErrorStatus, requireHotelOwner } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { clearKitchenLockoutForHotel } from "@/lib/rate-limit";

export async function GET() {
  try {
    const { hotelId } = await requireHotelOwner();
    const sb = createAdminClient();
    const now = new Date();

    const [{ data: hotelRow }, { data: ipRows }] = await Promise.all([
      sb
        .from("rate_limits")
        .select("key, attempts, lock_until")
        .in("key", [`kds:hotel:${hotelId}`, `kds:hotel:day:${hotelId}`]),
      sb
        .from("rate_limits")
        .select("key, attempts, lock_until")
        .like("key", `kds:hi:${hotelId}:%`),
    ]);

    const burstRow = (hotelRow || []).find((r: any) => r.key === `kds:hotel:${hotelId}`);
    const dayRow = (hotelRow || []).find((r: any) => r.key === `kds:hotel:day:${hotelId}`);

    const isActive = (row: any, threshold: number) =>
      Boolean(row?.lock_until && new Date(row.lock_until) > now && row.attempts >= threshold);

    const activeIpLocks = (ipRows || []).filter((r: any) => isActive(r, 5));
    const burstLocked = isActive(burstRow, 30);
    const dayLocked = isActive(dayRow, 100);
    const locked = burstLocked || dayLocked || activeIpLocks.length > 0;

    const activeExpiries = [
      burstLocked ? burstRow?.lock_until : null,
      dayLocked ? dayRow?.lock_until : null,
      ...activeIpLocks.map((r: any) => r.lock_until),
    ].filter((d): d is string => Boolean(d));

    const latestExpiry =
      activeExpiries.length > 0
        ? activeExpiries.sort((a, b) => (a < b ? 1 : -1))[0]
        : null;

    const dailyFailures =
      dayRow?.lock_until && new Date(dayRow.lock_until) > now ? Number(dayRow.attempts || 0) : 0;

    return NextResponse.json({
      locked,
      dailyFailures,
      dailyCap: 100,
      lockedIpCount: activeIpLocks.length,
      lockExpiresAt: latestExpiry,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load kitchen lockout status" },
      { status: getAuthErrorStatus(err, 500) }
    );
  }
}

export async function POST() {
  try {
    const { hotelId } = await requireHotelOwner();
    await clearKitchenLockoutForHotel(hotelId);
    return NextResponse.json({ success: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to clear kitchen lockout" },
      { status: getAuthErrorStatus(err, 500) }
    );
  }
}
