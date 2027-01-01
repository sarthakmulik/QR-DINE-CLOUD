import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "crypto";
import { normalizePhoneE164 } from "./phone";

const PREFIX = "enc:v1:";
const IV_BYTES = 12;
const KEY_BYTES = 32;

export class PhoneCryptoConfigError extends Error {
  readonly code = "PHONE_CRYPTO_NOT_CONFIGURED";
  readonly status = 503;

  constructor(message: string) {
    super(message);
    this.name = "PhoneCryptoConfigError";
  }
}

export function isPhoneCryptoConfigError(err: unknown): err is PhoneCryptoConfigError {
  return (
    err instanceof PhoneCryptoConfigError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { code?: unknown }).code === "PHONE_CRYPTO_NOT_CONFIGURED")
  );
}

function parseDedicatedSecret(envVarName: string): Buffer {
  const raw = (process.env[envVarName] || "").trim();
  if (!raw || raw.startsWith("replace-with-")) {
    throw new PhoneCryptoConfigError(
      `${envVarName} is required (at least 32 characters or a 64-char hex key).`
    );
  }
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, "hex");
  }
  if (raw.length < 32) {
    throw new PhoneCryptoConfigError(
      `${envVarName} must be at least 32 characters long or 64 hex characters.`
    );
  }
  return createHash("sha256").update(raw, "utf8").digest();
}

export function getPhoneEncryptionKey(): Buffer {
  return parseDedicatedSecret("PHONE_ENCRYPTION_SECRET");
}

export function getPhoneHashKey(): Buffer {
  return parseDedicatedSecret("PHONE_HASH_SECRET");
}

/**
 * Throws PhoneCryptoConfigError if either secret is missing/invalid.
 * Never falls back to SUPABASE_SERVICE_ROLE_KEY, QR_SECRET, or WHATSAPP_KEY_ENCRYPTION_SECRET.
 */
export function assertPhoneCryptoConfigured(): void {
  getPhoneEncryptionKey();
  getPhoneHashKey();
}

export function isPhoneCryptoConfigured(): boolean {
  try {
    assertPhoneCryptoConfigured();
    return true;
  } catch {
    return false;
  }
}

export function extractPhoneLast4(rawPhone: string): string {
  const digits = String(rawPhone || "").replace(/\D/g, "");
  return digits.slice(-4).padStart(4, "0");
}

/**
 * Deterministic keyed HMAC-SHA256 for exact-match indexing & opt-out suppression.
 * Always normalizes to E.164 before hashing. Fails closed if PHONE_HASH_SECRET is missing.
 */
export function computePhoneHash(rawPhone: string): string {
  const normalized = normalizePhoneE164(rawPhone);
  if (!normalized) {
    throw new Error("Cannot hash invalid phone number.");
  }
  const key = getPhoneHashKey();
  return createHmac("sha256", key).update(`phone:v1:${normalized}`, "utf8").digest("hex");
}

/**
 * Encrypts a phone number with AES-256-GCM and a fresh random 12-byte IV.
 * Fails closed if PHONE_ENCRYPTION_SECRET is missing.
 */
export function encryptPhone(rawPhone: string): string {
  const normalized = normalizePhoneE164(rawPhone);
  if (!normalized) {
    throw new Error("Cannot encrypt invalid phone number.");
  }
  const key = getPhoneEncryptionKey();
  if (key.length !== KEY_BYTES) {
    throw new PhoneCryptoConfigError("Invalid PHONE_ENCRYPTION_SECRET length.");
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(normalized, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptPhone(stored: string | null | undefined): string {
  const trimmed = String(stored || "").trim();
  if (!trimmed) return "";

  if (!trimmed.startsWith(PREFIX)) {
    throw new Error("Stored phone value does not use encrypted v1 format.");
  }

  const key = getPhoneEncryptionKey();
  const rest = trimmed.slice(PREFIX.length);
  const parts = rest.split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted phone envelope.");
  }

  const [ivHex, tagHex, dataHex] = parts;
  const iv = Buffer.from(ivHex, "hex");
  const tag = Buffer.from(tagHex, "hex");
  const data = Buffer.from(dataHex, "hex");
  if (iv.length !== IV_BYTES || tag.length !== 16) {
    throw new Error("Invalid encrypted phone header.");
  }

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

/**
 * Normalizes + encrypts + hashes a phone number in one fail-closed helper.
 */
export function protectPhone(rawPhone: string | null | undefined): {
  normalizedE164: string;
  phoneEnc: string;
  phoneHash: string;
  phoneLast4: string;
} | null {
  const normalizedE164 = normalizePhoneE164(rawPhone);
  if (!normalizedE164) return null;
  return {
    normalizedE164,
    phoneEnc: encryptPhone(normalizedE164),
    phoneHash: computePhoneHash(normalizedE164),
    phoneLast4: extractPhoneLast4(normalizedE164),
  };
}

/**
 * Checkout-safe wrapper: still refuses insecure fallbacks, logs loudly if secrets
 * are missing, and returns `{ ok: false, configMissing: true }` so active customer
 * orders and payments never crash due to missing CRM encryption configuration.
 */
export function tryProtectPhoneForCheckout(rawPhone: string | null | undefined):
  | {
      ok: true;
      normalizedE164: string;
      phoneEnc: string;
      phoneHash: string;
      phoneLast4: string;
    }
  | { ok: false; configMissing: boolean; invalid: boolean } {
  const normalizedE164 = normalizePhoneE164(rawPhone);
  if (!normalizedE164) {
    return { ok: false, configMissing: false, invalid: true };
  }
  try {
    return {
      ok: true,
      normalizedE164,
      phoneEnc: encryptPhone(normalizedE164),
      phoneHash: computePhoneHash(normalizedE164),
      phoneLast4: extractPhoneLast4(normalizedE164),
    };
  } catch (err) {
    if (isPhoneCryptoConfigError(err)) {
      console.error(
        "[phone-crypto] PHONE_ENCRYPTION_SECRET or PHONE_HASH_SECRET missing/invalid; skipping encrypted customer CRM write without failing checkout."
      );
      return { ok: false, configMissing: true, invalid: false };
    }
    throw err;
  }
}

/**
 * Decrypts `phoneEnc` when present, falling back to plaintext `legacyPhone` only
 * for rows created prior to backfill. Throws PhoneCryptoConfigError if `phoneEnc`
 * exists while secrets are missing.
 */
export function resolveDecryptedPhone(
  phoneEnc: string | null | undefined,
  legacyPhone: string | null | undefined
): string | null {
  if (phoneEnc && phoneEnc.trim().length > 0) {
    const decrypted = decryptPhone(phoneEnc);
    return decrypted || null;
  }
  if (legacyPhone && legacyPhone.trim().length > 0) {
    return normalizePhoneE164(legacyPhone) || legacyPhone.trim();
  }
  return null;
}
