import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";

// GRACE PERIOD: In-flight Quick Service orders created before this fixed deploy
// timestamp skip the qs_orders cookie check for QS_COOKIE_GRACE_WINDOW_MS so
// customers with active orders in localStorage are not evicted with 403s during rollout.
export const QS_COOKIE_DEPLOY_CUTOFF_ISO = "2026-12-27T13:30:00.000Z";
export const QS_COOKIE_GRACE_WINDOW_MS = 4 * 60 * 60 * 1000; // 4 hours

const MAX_COOKIE_SESSIONS = 20;
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24; // 24 hours

export function getOrderCookieName(hotelId: string): string {
  return `qs_orders_${hotelId}`;
}

function getOrderCookieSecret(): string | null {
  const secret = process.env.ORDER_COOKIE_SECRET;
  if (!secret || secret.trim().length === 0) {
    return null;
  }
  return secret;
}

function signPayload(payloadB64: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payloadB64).digest("hex");
}

function parseSignedSessionIds(cookieValue: string | undefined, secret: string): string[] {
  if (!cookieValue) return [];
  const dotIdx = cookieValue.indexOf(".");
  if (dotIdx <= 0) return [];

  const payloadB64 = cookieValue.slice(0, dotIdx);
  const signature = cookieValue.slice(dotIdx + 1);
  if (!payloadB64 || !signature) return [];

  const expectedSig = signPayload(payloadB64, secret);
  const sigBuf = Buffer.from(signature, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expectedBuf.length) return [];
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return [];

  try {
    const json = Buffer.from(payloadB64, "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string" && id.length > 0);
  } catch {
    return [];
  }
}

export function isWithinOrderCookieGracePeriod(sessionStartTime: string | null | undefined): boolean {
  const cutoffMs = Date.parse(QS_COOKIE_DEPLOY_CUTOFF_ISO);
  if (Number.isNaN(cutoffMs)) return false;

  const now = Date.now();
  if (now > cutoffMs + QS_COOKIE_GRACE_WINDOW_MS) {
    return false;
  }

  if (!sessionStartTime) return false;
  const sessionMs = Date.parse(sessionStartTime);
  if (Number.isNaN(sessionMs)) return false;

  return sessionMs < cutoffMs;
}

export function verifyQuickServiceOrderCookie(
  req: NextRequest,
  hotelId: string,
  sessionId: string,
  sessionStartTime?: string | null
): boolean {
  if (isWithinOrderCookieGracePeriod(sessionStartTime)) {
    return true;
  }

  // Fail closed when ORDER_COOKIE_SECRET is not configured
  const secret = getOrderCookieSecret();
  if (!secret) {
    return false;
  }

  const cookieVal = req.cookies.get(getOrderCookieName(hotelId))?.value;
  const authorizedIds = parseSignedSessionIds(cookieVal, secret);
  return authorizedIds.includes(sessionId);
}

export function attachQuickServiceOrderCookie(
  req: NextRequest,
  res: NextResponse,
  hotelId: string,
  newSessionId: string
): void {
  const secret = getOrderCookieSecret();
  if (!secret) {
    throw new Error("ORDER_COOKIE_SECRET is not configured");
  }

  const existingCookie = req.cookies.get(getOrderCookieName(hotelId))?.value;
  const existingIds = parseSignedSessionIds(existingCookie, secret);
  const updatedIds = [newSessionId, ...existingIds.filter((id) => id !== newSessionId)].slice(
    0,
    MAX_COOKIE_SESSIONS
  );

  const payloadB64 = Buffer.from(JSON.stringify(updatedIds), "utf8").toString("base64url");
  const sig = signPayload(payloadB64, secret);

  res.cookies.set(getOrderCookieName(hotelId), `${payloadB64}.${sig}`, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: COOKIE_MAX_AGE_SECONDS,
  });
}
