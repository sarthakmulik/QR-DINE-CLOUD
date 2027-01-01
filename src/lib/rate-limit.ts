import { createAdminClient } from "@/lib/supabase/admin";

export interface RateLimitResult {
  allowed: boolean;
  remainingAttempts: number;
  lockTimeLeft: number; // in seconds
}

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

export async function checkLoginRateLimit(
  key: string,
  maxAttempts: number = DEFAULT_MAX_ATTEMPTS,
  sbClient?: any,
  nowDate?: Date
): Promise<RateLimitResult> {
  const sb = sbClient ?? createAdminClient();
  const { data } = await sb.from("rate_limits").select("*").eq("key", key).maybeSingle();

  if (!data) {
    return { allowed: true, remainingAttempts: maxAttempts, lockTimeLeft: 0 };
  }

  const now = nowDate ?? new Date();
  const lockUntil = data.lock_until ? new Date(data.lock_until) : null;

  if (lockUntil && now >= lockUntil) {
    await sb.from("rate_limits").delete().eq("key", key);
    return { allowed: true, remainingAttempts: maxAttempts, lockTimeLeft: 0 };
  }

  if (data.attempts >= maxAttempts && lockUntil && now < lockUntil) {
    const lockTimeLeft = Math.ceil((lockUntil.getTime() - now.getTime()) / 1000);
    return { allowed: false, remainingAttempts: 0, lockTimeLeft };
  }

  return {
    allowed: true,
    remainingAttempts: Math.max(0, maxAttempts - data.attempts),
    lockTimeLeft: 0,
  };
}

export async function recordLoginFailure(
  key: string,
  maxAttempts: number = DEFAULT_MAX_ATTEMPTS,
  windowMs: number = DEFAULT_WINDOW_MS,
  lockoutMs: number = DEFAULT_LOCKOUT_MS,
  sbClient?: any
): Promise<RateLimitResult> {
  const sb = sbClient ?? createAdminClient();
  const { data, error } = await sb.rpc("record_login_failure_atomic", {
    p_key: key,
    p_max_attempts: maxAttempts,
    p_window_ms: windowMs,
    p_lockout_ms: lockoutMs,
  });

  if (error) {
    throw error;
  }

  const row = Array.isArray(data) ? data[0] : data;
  return {
    allowed: Boolean(row?.allowed),
    remainingAttempts: Number(row?.remaining ?? 0),
    lockTimeLeft: Number(row?.retry_after_seconds ?? 0),
  };
}

export async function consumeRateLimit(
  key: string,
  maxAttempts: number,
  windowMs: number,
  sbClient?: any
): Promise<RateLimitResult> {
  const sb = sbClient ?? createAdminClient();
  const { data, error } = await sb.rpc("consume_rate_limit", {
    p_key: key,
    p_max_attempts: maxAttempts,
    p_window_ms: windowMs,
  });

  if (error) {
    throw error;
  }

  const row = Array.isArray(data) ? data[0] : data;
  return {
    allowed: Boolean(row?.allowed),
    remainingAttempts: Number(row?.remaining ?? 0),
    lockTimeLeft: Number(row?.retry_after_seconds ?? 0),
  };
}

export function getClientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  return realIp || "unknown";
}

/**
 * Fail-open wrapper for customer ordering and payment initiation paths:
 * if the rate-limit RPC/database itself errors, log it and allow the request through.
 */
export async function consumeRateLimitFailOpen(
  key: string,
  maxAttempts: number,
  windowMs: number,
  sbClient?: any
): Promise<RateLimitResult> {
  try {
    return await consumeRateLimit(key, maxAttempts, windowMs, sbClient);
  } catch (err) {
    console.error("[rate-limit] Check failed (failing open for order/payment):", {
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      allowed: true,
      remainingAttempts: maxAttempts,
      lockTimeLeft: 0,
    };
  }
}

export async function enforceRateLimitsFailOpen(
  checks: Array<{ key: string; maxAttempts: number; windowMs: number }>,
  sbClient?: any
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const results = await Promise.all(
    checks.map((c) => consumeRateLimitFailOpen(c.key, c.maxAttempts, c.windowMs, sbClient))
  );
  const blocked = results.find((r) => !r.allowed);
  if (blocked) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, blocked.lockTimeLeft || 1),
    };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

export async function resetLoginAttempts(key: string, sbClient?: any): Promise<void> {
  const sb = sbClient ?? createAdminClient();
  await sb.from("rate_limits").delete().eq("key", key);
}

export async function clearKitchenLockoutForHotel(hotelId: string, sbClient?: any): Promise<void> {
  const sb = sbClient ?? createAdminClient();
  await Promise.all([
    sb.from("rate_limits").delete().eq("key", `kds:hotel:${hotelId}`),
    sb.from("rate_limits").delete().eq("key", `kds:hotel:day:${hotelId}`),
    sb.from("rate_limits").delete().like("key", `kds:hi:${hotelId}:%`),
  ]);
}
