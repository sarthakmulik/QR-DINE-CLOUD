import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

const ENVELOPE_PREFIX = "enc:v1:";

export interface StoredMetaWhatsappConfig {
  v: 1;
  phoneNumberId: string;
  encryptedAccessToken: string;
}

function deriveKey(rawSecret: string): Buffer {
  const trimmed = rawSecret.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  return createHash("sha256").update(trimmed, "utf8").digest();
}

function getWhatsappKeyEncryptionSecret(): Buffer {
  const secret = process.env.WHATSAPP_KEY_ENCRYPTION_SECRET;
  if (!secret || secret.trim().length < 16) {
    throw new Error(
      "WHATSAPP_KEY_ENCRYPTION_SECRET is missing or too short (minimum 16 characters required)."
    );
  }
  return deriveKey(secret);
}

/**
 * Encrypts a WhatsApp credential with AES-256-GCM using WHATSAPP_KEY_ENCRYPTION_SECRET.
 * Fails closed if the encryption secret is missing.
 */
export function encryptWhatsappSecret(plaintext: string): string {
  const clean = plaintext.trim();
  if (!clean) {
    throw new Error("Cannot encrypt an empty WhatsApp token.");
  }

  const key = getWhatsappKeyEncryptionSecret();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(clean, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${ENVELOPE_PREFIX}${iv.toString("hex")}:${tag.toString("hex")}:${ciphertext.toString("hex")}`;
}

/**
 * Decrypts a stored WhatsApp token (`enc:v1:...`).
 * Fails closed if the encryption secret is missing or the stored ciphertext is invalid/tampered.
 */
export function decryptWhatsappSecret(stored: string): string {
  if (!stored || !stored.startsWith(ENVELOPE_PREFIX)) {
    throw new Error("Stored WhatsApp token is not encrypted with a valid envelope.");
  }

  const parts = stored.slice(ENVELOPE_PREFIX.length).split(":");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted WhatsApp token.");
  }

  const [ivHex, tagHex, cipherHex] = parts;
  const iv = Buffer.from(ivHex, "hex");
  const tag = Buffer.from(tagHex, "hex");
  const ciphertext = Buffer.from(cipherHex, "hex");

  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error("Corrupted encrypted WhatsApp token payload.");
  }

  const key = getWhatsappKeyEncryptionSecret();
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");

  if (!plaintext) {
    throw new Error("Decrypted WhatsApp token is empty.");
  }
  return plaintext;
}

export function isEncryptedWhatsappSecret(value?: string | null): boolean {
  return Boolean(value && value.startsWith(ENVELOPE_PREFIX));
}

/**
 * Encodes Meta Cloud API `{ phoneNumberId, accessToken }` into a server-side storage string
 * with the access token AES-256-GCM encrypted.
 */
export function encodeMetaWhatsappConfig(phoneNumberId: string, accessToken: string): string {
  const cleanPhoneId = String(phoneNumberId || "").trim();
  const cleanToken = String(accessToken || "").trim();
  if (!cleanPhoneId) {
    throw new Error("Meta Phone Number ID is required.");
  }
  if (!cleanToken) {
    throw new Error("Meta Access Token is required.");
  }
  const encryptedAccessToken = encryptWhatsappSecret(cleanToken);
  const payload: StoredMetaWhatsappConfig = {
    v: 1,
    phoneNumberId: cleanPhoneId,
    encryptedAccessToken,
  };
  return JSON.stringify(payload);
}

/**
 * Encodes Meta Cloud API `{ phoneNumberId, encryptedAccessToken }` when preserving an
 * already-encrypted token while updating the phone number ID.
 */
export function encodeMetaWhatsappEnvelope(
  phoneNumberId: string,
  encryptedAccessToken: string
): string {
  const cleanPhoneId = String(phoneNumberId || "").trim();
  if (!cleanPhoneId || !isEncryptedWhatsappSecret(encryptedAccessToken)) {
    throw new Error("Valid Meta Phone Number ID and encrypted token are required.");
  }
  const payload: StoredMetaWhatsappConfig = {
    v: 1,
    phoneNumberId: cleanPhoneId,
    encryptedAccessToken,
  };
  return JSON.stringify(payload);
}

/**
 * Safely parses stored Meta config without decrypting the access token.
 * Legacy unencrypted / non-Meta strings return null cleanly.
 */
export function parseStoredMetaWhatsappConfig(raw?: string | null): StoredMetaWhatsappConfig | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (
      parsed &&
      parsed.v === 1 &&
      typeof parsed.phoneNumberId === "string" &&
      parsed.phoneNumberId.trim().length > 0 &&
      typeof parsed.encryptedAccessToken === "string" &&
      isEncryptedWhatsappSecret(parsed.encryptedAccessToken)
    ) {
      return {
        v: 1,
        phoneNumberId: parsed.phoneNumberId.trim(),
        encryptedAccessToken: parsed.encryptedAccessToken,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function decodeMetaWhatsappConfig(
  raw?: string | null
): { phoneNumberId: string; accessToken: string } | null {
  const envelope = parseStoredMetaWhatsappConfig(raw);
  if (!envelope) return null;
  return {
    phoneNumberId: envelope.phoneNumberId,
    accessToken: decryptWhatsappSecret(envelope.encryptedAccessToken),
  };
}
