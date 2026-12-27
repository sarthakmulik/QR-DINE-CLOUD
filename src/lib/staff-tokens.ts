import crypto from "crypto";

export const STAFF_TOKEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const KITCHEN_TOKEN_MAX_AGE_MS = 12 * 60 * 60 * 1000; // 12 hours
const MAX_CLOCK_SKEW_MS = 60 * 1000;

export function getStaffTokenSecret(): string | null {
  const secret = process.env.STAFF_TOKEN_SECRET?.trim();
  return secret && secret.length > 0 ? secret : null;
}

function safeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isValidTimestamp(tsStr: string, maxAgeMs: number, nowMs: number): boolean {
  if (!/^\d+$/.test(tsStr)) return false;
  const issuedAt = Number(tsStr);
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) return false;
  if (issuedAt > nowMs + MAX_CLOCK_SKEW_MS) return false;
  if (nowMs - issuedAt > maxAgeMs) return false;
  return true;
}

function hashKitchenPin(pin: string): string {
  return crypto.createHash("sha256").update(pin).digest("hex");
}

export function signStaffToken(staffId: string, nowMs = Date.now()): string {
  const secret = getStaffTokenSecret();
  if (!secret) {
    throw new Error("STAFF_TOKEN_SECRET is not configured");
  }
  if (!staffId) {
    throw new Error("staffId is required");
  }
  const payload = `staff|${staffId}|${nowMs}`;
  const signature = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload}|${signature}`;
}

export function verifyStaffToken(
  signedToken: string | undefined | null,
  nowMs = Date.now()
): string | null {
  const secret = getStaffTokenSecret();
  if (!secret || !signedToken) return null;

  const parts = signedToken.split("|");
  if (parts.length !== 4) return null;

  const [kind, staffId, tsStr, signature] = parts;
  if (kind !== "staff" || !staffId || !signature || signature.length !== 64) {
    return null;
  }

  if (!isValidTimestamp(tsStr, STAFF_TOKEN_MAX_AGE_MS, nowMs)) {
    return null;
  }

  const payload = `staff|${staffId}|${tsStr}`;
  const expectedSignature = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  if (!safeEqualHex(signature, expectedSignature)) return null;

  return staffId;
}

export function signKitchenToken(
  hotelId: string,
  kitchenPin: string,
  nowMs = Date.now()
): string {
  const secret = getStaffTokenSecret();
  if (!secret) {
    throw new Error("STAFF_TOKEN_SECRET is not configured");
  }
  if (!hotelId || !kitchenPin) {
    throw new Error("hotelId and kitchenPin are required");
  }
  const pinDigest = hashKitchenPin(kitchenPin);
  const signedPayload = `kitchen|${hotelId}|${pinDigest}|${nowMs}`;
  const signature = crypto.createHmac("sha256", secret).update(signedPayload).digest("hex");
  return `kitchen|${hotelId}|${nowMs}|${signature}`;
}

export function verifyKitchenToken(
  token: string | undefined | null,
  hotelId: string,
  currentKitchenPin: string | null | undefined,
  nowMs = Date.now()
): boolean {
  const secret = getStaffTokenSecret();
  if (!secret || !token || !hotelId || !currentKitchenPin) return false;

  const parts = token.split("|");
  if (parts.length !== 4) return false;

  const [kind, tokenHotelId, tsStr, signature] = parts;
  if (kind !== "kitchen" || tokenHotelId !== hotelId || !signature || signature.length !== 64) {
    return false;
  }

  if (!isValidTimestamp(tsStr, KITCHEN_TOKEN_MAX_AGE_MS, nowMs)) {
    return false;
  }

  const pinDigest = hashKitchenPin(currentKitchenPin);
  const signedPayload = `kitchen|${hotelId}|${pinDigest}|${tsStr}`;
  const expectedSignature = crypto.createHmac("sha256", secret).update(signedPayload).digest("hex");
  return safeEqualHex(signature, expectedSignature);
}
