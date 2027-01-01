export interface PendingIdempotencyEntry {
  fingerprint: string;
  key: string;
}

export function createClientUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `idem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Returns the same idempotency key while retrying the exact same payload fingerprint,
 * and rotates to a fresh key whenever the payload changes or the previous attempt succeeded.
 */
export function getOrCreatePendingIdempotencyKey(
  ref: { current: PendingIdempotencyEntry | null },
  fingerprint: string
): string {
  if (ref.current && ref.current.fingerprint === fingerprint) {
    return ref.current.key;
  }
  const key = createClientUuid();
  ref.current = { fingerprint, key };
  return key;
}

export function clearPendingIdempotencyKey(
  ref: { current: PendingIdempotencyEntry | null }
): void {
  ref.current = null;
}
