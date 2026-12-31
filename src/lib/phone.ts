export interface NormalizedPhoneResult {
  valid: boolean;
  countryCode: string;
  localNumber: string;
  e164: string;
  metaDigits: string;
}

/**
 * Canonical E.164 phone normalizer matching SQL `public.normalize_phone_e164` identically:
 * - Strips formatting chars while preserving a leading `+` if present.
 * - Without `+`, strips leading `0`s (e.g. `09876543210` -> `9876543210` -> `+919876543210`,
 *   `00919876543210` -> `919876543210` -> `+919876543210`).
 * - Requires 10..15 digits total; 10-digit numbers without `+` default to `+91`.
 */
export function normalizePhone(rawPhone?: string | null): NormalizedPhoneResult {
  const cleaned = String(rawPhone || "").replace(/[^\d+]/g, "");
  const hasPlus = cleaned.startsWith("+");
  const rawDigits = hasPlus
    ? cleaned.slice(1).replace(/\D/g, "")
    : cleaned.replace(/\D/g, "").replace(/^0+/, "");

  if (rawDigits.length < 10 || rawDigits.length > 15) {
    return { valid: false, countryCode: "+91", localNumber: "", e164: "", metaDigits: "" };
  }

  if (!hasPlus && rawDigits.length === 10) {
    return {
      valid: true,
      countryCode: "+91",
      localNumber: rawDigits,
      e164: `+91${rawDigits}`,
      metaDigits: `91${rawDigits}`,
    };
  }

  if (rawDigits.length === 12 && rawDigits.startsWith("91")) {
    const local = rawDigits.slice(2);
    return {
      valid: true,
      countryCode: "+91",
      localNumber: local,
      e164: `+91${local}`,
      metaDigits: rawDigits,
    };
  }

  if (rawDigits.length > 10) {
    const ccLen = rawDigits.length - 10;
    return {
      valid: true,
      countryCode: `+${rawDigits.slice(0, ccLen)}`,
      localNumber: rawDigits.slice(ccLen),
      e164: `+${rawDigits}`,
      metaDigits: rawDigits,
    };
  }

  // Fallback for 10 digits with explicit leading `+` (matches SQL `IF NOT v_has_plus AND len=10`)
  return {
    valid: true,
    countryCode: "+",
    localNumber: rawDigits,
    e164: `+${rawDigits}`,
    metaDigits: rawDigits,
  };
}

/**
 * Convenience helper returning canonical `+<country><digits>` E.164 string or `null` if invalid.
 */
export function normalizePhoneE164(rawPhone?: string | null): string | null {
  const res = normalizePhone(rawPhone);
  return res.valid ? res.e164 : null;
}

export function maskPhoneLast4(rawOrNormalized?: string | null): string {
  const digits = String(rawOrNormalized || "").replace(/\D/g, "");
  if (digits.length < 4) return "••••";
  return `••••••${digits.slice(-4)}`;
}
