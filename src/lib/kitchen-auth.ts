import { createAdminClient } from "@/lib/supabase/admin";
import { getStaffTokenSecret, signKitchenToken } from "@/lib/staff-tokens";
import {
  checkLoginRateLimit,
  recordLoginFailure,
  resetLoginAttempts,
} from "@/lib/rate-limit";
import type { Hotel } from "@/lib/types";

export const KDS_IP_MAX_ATTEMPTS = 5;
export const KDS_HOTEL_BURST_MAX = 30;
export const KDS_HOTEL_DAILY_MAX = 100;
export const KDS_WINDOW_MS = 15 * 60 * 1000;
export const KDS_DAY_MS = 24 * 60 * 60 * 1000;

export async function handleKitchenPinAuth(
  params: { hotelId: string; pin: string; ip: string },
  deps?: { sb?: any }
): Promise<{ status: number; body: Record<string, any>; retryAfter?: number }> {
  if (!getStaffTokenSecret()) {
    return { status: 500, body: { error: "Kitchen authentication signing is not configured" } };
  }

  const { hotelId, pin, ip } = params;
  const pinStr = String(pin || "");
  if (!/^\d{4}$|^\d{6}$/.test(pinStr)) {
    return { status: 400, body: { error: "Invalid PIN format" } };
  }

  const sb = deps?.sb ?? createAdminClient();
  const hiKey = `kds:hi:${hotelId}:${ip}`;
  const hotelBurstKey = `kds:hotel:${hotelId}`;
  const hotelDayKey = `kds:hotel:day:${hotelId}`;

  const [hiCheck, burstCheck, dayCheck] = await Promise.all([
    checkLoginRateLimit(hiKey, KDS_IP_MAX_ATTEMPTS, sb),
    checkLoginRateLimit(hotelBurstKey, KDS_HOTEL_BURST_MAX, sb),
    checkLoginRateLimit(hotelDayKey, KDS_HOTEL_DAILY_MAX, sb),
  ]);

  if (!hiCheck.allowed || !burstCheck.allowed || !dayCheck.allowed) {
    const retryAfter = Math.max(hiCheck.lockTimeLeft, burstCheck.lockTimeLeft, dayCheck.lockTimeLeft);
    return {
      status: 429,
      retryAfter,
      body: {
        error: `Too many failed PIN attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s), or ask the restaurant owner to unlock kitchen login in Settings.`,
        retryAfterSeconds: retryAfter,
      },
    };
  }

  const { data: hotel, error } = await sb
    .from("hotels")
    .select("kitchen_pin")
    .eq("id", hotelId)
    .single();

  if (error || !hotel) {
    return { status: 404, body: { error: "Hotel not found" } };
  }

  if (!hotel.kitchen_pin) {
    return { status: 400, body: { error: "Kitchen PIN is not configured" } };
  }

  if (hotel.kitchen_pin !== pinStr) {
    const [hiFail, burstFail, dayFail] = await Promise.all([
      recordLoginFailure(hiKey, KDS_IP_MAX_ATTEMPTS, KDS_WINDOW_MS, KDS_WINDOW_MS, sb),
      recordLoginFailure(hotelBurstKey, KDS_HOTEL_BURST_MAX, KDS_WINDOW_MS, KDS_WINDOW_MS, sb),
      recordLoginFailure(hotelDayKey, KDS_HOTEL_DAILY_MAX, KDS_DAY_MS, KDS_DAY_MS, sb),
    ]);

    if (!hiFail.allowed || !burstFail.allowed || !dayFail.allowed) {
      const retryAfter = Math.max(hiFail.lockTimeLeft, burstFail.lockTimeLeft, dayFail.lockTimeLeft);
      return {
        status: 429,
        retryAfter,
        body: {
          error: `Too many failed PIN attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s), or ask the restaurant owner to unlock kitchen login in Settings.`,
          retryAfterSeconds: retryAfter,
        },
      };
    }

    return {
      status: 401,
      body: {
        error: "Invalid PIN",
        remainingAttempts: hiFail.remainingAttempts,
      },
    };
  }

  // Successful login resets ONLY the hotel+IP counter (preserves hotel-wide burst and daily caps)
  await resetLoginAttempts(hiKey, sb);

  const token = signKitchenToken(hotelId, (hotel as Hotel).kitchen_pin!);
  return { status: 200, body: { success: true, token } };
}
