import { normalizePhoneE164 } from "./phone";
import { assertPhoneCryptoConfigured, protectPhone } from "./phone-crypto";

/**
 * Extracts only hostname, port, and database pathname from a DB connection string.
 * Never returns username, password, query string, or fragments.
 */
export function extractSafeTargetLabel(connectionString: string): string {
  try {
    const u = new URL(connectionString);
    if (!u.hostname) return "[unknown host]";
    return `${u.hostname}${u.port ? `:${u.port}` : ""}${u.pathname || ""}`;
  } catch {
    return "[unparseable DATABASE_URL host]";
  }
}

/**
 * Redacts full connection URLs and embedded credentials from log/error text.
 */
export function redactDatabaseSecrets(text: string, databaseUrl?: string): string {
  let out = String(text || "");
  if (databaseUrl && databaseUrl.trim().length > 0) {
    out = out.split(databaseUrl.trim()).join("[REDACTED_DATABASE_URL]");
  }
  return out.replace(
    /((?:postgres(?:ql)?|mysql|https?):\/\/)([^:@/\s]+):([^@/\s]+)@/gi,
    "$1[redacted]:[redacted]@"
  );
}

export interface BackfillStats {
  customersScanned: number;
  customersUpdated: number;
  customersMerged: number;
  customersSkippedInvalid: number;
  unsubLinksScanned: number;
  unsubLinksUpdated: number;
  unsubLinksMerged: number;
  promoRecipientsUpdated: number;
  sessionsUpdated: number;
  remainingNullCustomers: number;
  remainingNullUnsubLinks: number;
}

export interface BackfillSqlAdapter {
  query: <T = any>(sql: string, params?: any[]) => Promise<T[]>;
}

/**
 * Normalizes, hashes, and encrypts legacy phone columns in batches.
 * Keeps legacy plaintext `phone` / `normalized_phone` intact until the future cleanup phase.
 * Safely merges duplicate rows that collide on `(hotel_id, phone_hash)`.
 */
export async function runPhoneCryptoBackfill(input: {
  db: BackfillSqlAdapter;
  apply: boolean;
  batchSize?: number;
}): Promise<BackfillStats> {
  assertPhoneCryptoConfigured();
  const batchSize = Math.max(50, Math.min(1000, input.batchSize ?? 500));

  const stats: BackfillStats = {
    customersScanned: 0,
    customersUpdated: 0,
    customersMerged: 0,
    customersSkippedInvalid: 0,
    unsubLinksScanned: 0,
    unsubLinksUpdated: 0,
    unsubLinksMerged: 0,
    promoRecipientsUpdated: 0,
    sessionsUpdated: 0,
    remainingNullCustomers: 0,
    remainingNullUnsubLinks: 0,
  };

  // 1. Dry-run collision count for customers
  if (!input.apply) {
    const pendingCusts = await input.db.query<{
      id: string;
      hotel_id: string;
      phone: string;
    }>(
      `SELECT id, hotel_id, phone
       FROM public.customers
       WHERE deleted_at IS NULL
         AND phone IS NOT NULL
         AND (phone_hash IS NULL OR phone_enc IS NULL OR phone_last4 IS NULL)
       ORDER BY created_at ASC, id ASC`
    );

    const existingHashed = await input.db.query<{
      hotel_id: string;
      phone_hash: string;
    }>(
      `SELECT hotel_id, phone_hash
       FROM public.customers
       WHERE deleted_at IS NULL
         AND phone_hash IS NOT NULL`
    );
    const seen = new Set(existingHashed.map((r) => `${r.hotel_id}:${r.phone_hash}`));

    for (const row of pendingCusts) {
      stats.customersScanned++;
      const p = protectPhone(row.phone);
      if (!p) {
        stats.customersSkippedInvalid++;
        continue;
      }
      const key = `${row.hotel_id}:${p.phoneHash}`;
      if (seen.has(key)) {
        stats.customersMerged++;
      } else {
        seen.add(key);
        stats.customersUpdated++;
      }
    }

    const pendingUnsub = await input.db.query<{
      id: string;
      hotel_id: string | null;
      scope: string;
      normalized_phone: string | null;
    }>(
      `SELECT id, hotel_id, scope, normalized_phone
       FROM public.whatsapp_unsubscribe_links
       WHERE normalized_phone IS NOT NULL
         AND (phone_hash IS NULL OR phone_enc IS NULL OR phone_last4 IS NULL)`
    );

    const seenUnsub = new Set<string>();
    const existingUnsub = await input.db.query<{
      hotel_id: string | null;
      scope: string;
      phone_hash: string;
    }>(
      `SELECT hotel_id, scope, phone_hash
       FROM public.whatsapp_unsubscribe_links
       WHERE phone_hash IS NOT NULL`
    );
    for (const u of existingUnsub) {
      seenUnsub.add(`${u.scope}:${u.hotel_id || "none"}:${u.phone_hash}`);
    }
    for (const row of pendingUnsub) {
      stats.unsubLinksScanned++;
      const p = protectPhone(row.normalized_phone);
      if (!p) continue;
      const key = `${row.scope}:${row.hotel_id || "none"}:${p.phoneHash}`;
      if (seenUnsub.has(key)) stats.unsubLinksMerged++;
      else {
        seenUnsub.add(key);
        stats.unsubLinksUpdated++;
      }
    }

    const [promoCountRow] = await input.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*) AS cnt
       FROM public.whatsapp_promotion_recipients
       WHERE normalized_phone IS NOT NULL AND phone_hash IS NULL`
    );
    const [sessCountRow] = await input.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*) AS cnt
       FROM public.table_sessions
       WHERE customer_phone IS NOT NULL AND customer_phone_hash IS NULL`
    );
    stats.promoRecipientsUpdated = Number(promoCountRow?.cnt || 0);
    stats.sessionsUpdated = Number(sessCountRow?.cnt || 0);
    stats.remainingNullCustomers = pendingCusts.length;
    stats.remainingNullUnsubLinks = pendingUnsub.length;
    return stats;
  }

  // 2. Apply customers backfill in batches (merging collisions on (hotel_id, phone_hash))
  let lastCustomerId = "00000000-0000-0000-0000-000000000000";
  while (true) {
    const batch = await input.db.query<{
      id: string;
      hotel_id: string;
      phone: string | null;
      name: string | null;
      cycle_visits: number;
      monthly_visits: number;
      current_month: string | null;
      total_visits: number;
      total_spent: number | string;
      whatsapp_opt_in: boolean;
      whatsapp_opt_in_at: string | null;
      whatsapp_opt_in_source: string | null;
      whatsapp_opt_out: boolean;
      whatsapp_opt_out_at: string | null;
      last_visit_date: string | null;
    }>(
      `SELECT id, hotel_id, phone, name, cycle_visits, monthly_visits, current_month,
              total_visits, total_spent, whatsapp_opt_in, whatsapp_opt_in_at,
              whatsapp_opt_in_source, whatsapp_opt_out, whatsapp_opt_out_at, last_visit_date
       FROM public.customers
       WHERE deleted_at IS NULL
         AND phone IS NOT NULL
         AND (phone_hash IS NULL OR phone_enc IS NULL OR phone_last4 IS NULL)
         AND id > $1
       ORDER BY id ASC
       LIMIT $2`,
      [lastCustomerId, batchSize]
    );

    if (batch.length === 0) break;

    for (const row of batch) {
      lastCustomerId = row.id;
      stats.customersScanned++;

      const protectedPhone = protectPhone(row.phone);
      if (!protectedPhone) {
        stats.customersSkippedInvalid++;
        continue;
      }

      // Check for an existing active row that owns (hotel_id, phone_hash) OR already holds the normalized E.164 phone
      const [winner] = await input.db.query<any>(
        `SELECT id, name, cycle_visits, monthly_visits, current_month,
                total_visits, total_spent, whatsapp_opt_in, whatsapp_opt_in_at,
                whatsapp_opt_in_source, whatsapp_opt_out, whatsapp_opt_out_at, last_visit_date
         FROM public.customers
         WHERE hotel_id = $1
           AND deleted_at IS NULL
           AND id <> $3
           AND (phone_hash = $2 OR phone = $4)
         ORDER BY (phone_hash IS NOT NULL) DESC, created_at ASC
         LIMIT 1`,
        [row.hotel_id, protectedPhone.phoneHash, row.id, protectedPhone.normalizedE164]
      );

      if (winner) {
        const mergedOptOut = Boolean(winner.whatsapp_opt_out) || Boolean(row.whatsapp_opt_out);
        const mergedOptIn = mergedOptOut
          ? false
          : Boolean(winner.whatsapp_opt_in) || Boolean(row.whatsapp_opt_in);
        const mergedVisits = Number(winner.total_visits || 0) + Number(row.total_visits || 0);
        const mergedSpent = Number(winner.total_spent || 0) + Number(row.total_spent || 0);
        const mergedCycle = Number(winner.cycle_visits || 0) + Number(row.cycle_visits || 0);
        const sameMonth =
          winner.current_month && row.current_month && winner.current_month === row.current_month;
        const mergedMonthly = sameMonth
          ? Number(winner.monthly_visits || 0) + Number(row.monthly_visits || 0)
          : Math.max(Number(winner.monthly_visits || 0), Number(row.monthly_visits || 0));

        await input.db.query(
          `UPDATE public.customers
           SET name = COALESCE(name, $2),
               total_visits = $3,
               total_spent = $4,
               cycle_visits = $5,
               monthly_visits = $6,
               whatsapp_opt_out = $7,
               whatsapp_opt_out_at = COALESCE(whatsapp_opt_out_at, $8),
               whatsapp_opt_in = $9,
               whatsapp_opt_in_at = CASE WHEN $9 THEN COALESCE(whatsapp_opt_in_at, $10) ELSE NULL END,
               whatsapp_opt_in_source = COALESCE(whatsapp_opt_in_source, $11),
               last_visit_date = GREATEST(last_visit_date, $12)
           WHERE id = $1`,
          [
            winner.id,
            row.name,
            mergedVisits,
            mergedSpent,
            mergedCycle,
            mergedMonthly,
            mergedOptOut,
            row.whatsapp_opt_out_at,
            mergedOptIn,
            row.whatsapp_opt_in_at,
            row.whatsapp_opt_in_source,
            row.last_visit_date,
          ]
        );

        await input.db.query(
          `UPDATE public.whatsapp_promotion_recipients
           SET customer_id = $1
           WHERE customer_id = $2`,
          [winner.id, row.id]
        );

        await input.db.query(`DELETE FROM public.customers WHERE id = $1`, [row.id]);
        stats.customersMerged++;
        continue;
      }

      await input.db.query(
        `UPDATE public.customers
         SET phone = $2,
             phone_enc = $3,
             phone_hash = $4,
             phone_last4 = $5
         WHERE id = $1`,
        [
          row.id,
          protectedPhone.normalizedE164,
          protectedPhone.phoneEnc,
          protectedPhone.phoneHash,
          protectedPhone.phoneLast4,
        ]
      );
      stats.customersUpdated++;
    }
  }

  // 3. Apply whatsapp_unsubscribe_links backfill (merging collisions safely)
  let lastUnsubId = "00000000-0000-0000-0000-000000000000";
  while (true) {
    const batch = await input.db.query<{
      id: string;
      hotel_id: string | null;
      scope: string;
      normalized_phone: string | null;
    }>(
      `SELECT id, hotel_id, scope, normalized_phone
       FROM public.whatsapp_unsubscribe_links
       WHERE normalized_phone IS NOT NULL
         AND (phone_hash IS NULL OR phone_enc IS NULL OR phone_last4 IS NULL)
         AND id > $1
       ORDER BY id ASC
       LIMIT $2`,
      [lastUnsubId, batchSize]
    );

    if (batch.length === 0) break;

    for (const row of batch) {
      lastUnsubId = row.id;
      stats.unsubLinksScanned++;
      const protectedPhone = protectPhone(row.normalized_phone);
      if (!protectedPhone) continue;

      const existingWinner =
        row.scope === "hotel"
          ? await input.db.query<{ id: string }>(
              `SELECT id
               FROM public.whatsapp_unsubscribe_links
               WHERE scope = 'hotel'
                 AND hotel_id = $1
                 AND id <> $3
                 AND (phone_hash = $2 OR normalized_phone = $4)
               ORDER BY (phone_hash IS NOT NULL) DESC
               LIMIT 1`,
              [row.hotel_id, protectedPhone.phoneHash, row.id, protectedPhone.normalizedE164]
            )
          : await input.db.query<{ id: string }>(
              `SELECT id
               FROM public.whatsapp_unsubscribe_links
               WHERE scope = 'network'
                 AND id <> $2
                 AND (phone_hash = $1 OR normalized_phone = $3)
               ORDER BY (phone_hash IS NOT NULL) DESC
               LIMIT 1`,
              [protectedPhone.phoneHash, row.id, protectedPhone.normalizedE164]
            );

      if (existingWinner[0]) {
        await input.db.query(
          `UPDATE public.whatsapp_promotion_recipients
           SET unsubscribe_link_id = $1
           WHERE unsubscribe_link_id = $2`,
          [existingWinner[0].id, row.id]
        );
        await input.db.query(`DELETE FROM public.whatsapp_unsubscribe_links WHERE id = $1`, [row.id]);
        stats.unsubLinksMerged++;
        continue;
      }

      await input.db.query(
        `UPDATE public.whatsapp_unsubscribe_links
         SET normalized_phone = $2,
             phone_enc = $3,
             phone_hash = $4,
             phone_last4 = $5
         WHERE id = $1`,
        [
          row.id,
          protectedPhone.normalizedE164,
          protectedPhone.phoneEnc,
          protectedPhone.phoneHash,
          protectedPhone.phoneLast4,
        ]
      );
      stats.unsubLinksUpdated++;
    }
  }

  // 4. Backfill whatsapp_promotion_recipients.phone_hash
  let lastRecId = "00000000-0000-0000-0000-000000000000";
  while (true) {
    const batch = await input.db.query<{ id: string; normalized_phone: string | null }>(
      `SELECT id, normalized_phone
       FROM public.whatsapp_promotion_recipients
       WHERE normalized_phone IS NOT NULL
         AND phone_hash IS NULL
         AND id > $1
       ORDER BY id ASC
       LIMIT $2`,
      [lastRecId, batchSize]
    );
    if (batch.length === 0) break;

    for (const row of batch) {
      lastRecId = row.id;
      const p = protectPhone(row.normalized_phone);
      if (!p) continue;
      await input.db.query(
        `UPDATE public.whatsapp_promotion_recipients SET phone_hash = $2 WHERE id = $1`,
        [row.id, p.phoneHash]
      );
      stats.promoRecipientsUpdated++;
    }
  }

  // 5. Backfill table_sessions.customer_phone_hash
  let lastSessId = "00000000-0000-0000-0000-000000000000";
  while (true) {
    const batch = await input.db.query<{ id: string; customer_phone: string | null }>(
      `SELECT id, customer_phone
       FROM public.table_sessions
       WHERE customer_phone IS NOT NULL
         AND customer_phone_hash IS NULL
         AND id > $1
       ORDER BY id ASC
       LIMIT $2`,
      [lastSessId, batchSize]
    );
    if (batch.length === 0) break;

    for (const row of batch) {
      lastSessId = row.id;
      const normalized = normalizePhoneE164(row.customer_phone);
      if (!normalized) continue;
      const p = protectPhone(normalized);
      if (!p) continue;
      await input.db.query(
        `UPDATE public.table_sessions SET customer_phone_hash = $2 WHERE id = $1`,
        [row.id, p.phoneHash]
      );
      stats.sessionsUpdated++;
    }
  }

  // Final verification counts (zero rows remaining check)
  const [remCust] = await input.db.query<{ cnt: string | number }>(
    `SELECT COUNT(*) AS cnt
     FROM public.customers
     WHERE deleted_at IS NULL AND phone IS NOT NULL AND phone_hash IS NULL`
  );
  const [remUnsub] = await input.db.query<{ cnt: string | number }>(
    `SELECT COUNT(*) AS cnt
     FROM public.whatsapp_unsubscribe_links
     WHERE normalized_phone IS NOT NULL AND phone_hash IS NULL`
  );

  stats.remainingNullCustomers = Number(remCust?.cnt || 0);
  stats.remainingNullUnsubLinks = Number(remUnsub?.cnt || 0);
  return stats;
}
