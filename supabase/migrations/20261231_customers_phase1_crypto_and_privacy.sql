BEGIN;

-- 1. Expand public.customers (keep legacy phone column untouched for safe backfill; drop NOT NULL)
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS phone_enc TEXT,
  ADD COLUMN IF NOT EXISTS phone_hash TEXT,
  ADD COLUMN IF NOT EXISTS phone_last4 CHAR(4),
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'organic'
    CHECK (source IN ('organic', 'dine_in', 'quick_service', 'takeaway', 'pos', 'import')),
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

ALTER TABLE public.customers
  ALTER COLUMN phone DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customers_hotel_phone_hash
  ON public.customers (hotel_id, phone_hash)
  WHERE deleted_at IS NULL AND phone_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customers_hotel_last4
  ON public.customers (hotel_id, phone_last4)
  WHERE deleted_at IS NULL AND phone_last4 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_customers_phone_hash_global
  ON public.customers (phone_hash)
  WHERE deleted_at IS NULL AND phone_hash IS NOT NULL;

-- Partial unique index for encrypted/hashed customer rows (coexists safely during backfill)
CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_unique_active_hotel_hash
  ON public.customers (hotel_id, phone_hash)
  WHERE deleted_at IS NULL AND phone_hash IS NOT NULL;

-- 2. Expand whatsapp_unsubscribe_links (support hotel/network scope + encrypted storage; drop NOT NULL on plaintext)
ALTER TABLE public.whatsapp_unsubscribe_links
  ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'hotel'
    CHECK (scope IN ('hotel', 'network')),
  ADD COLUMN IF NOT EXISTS phone_enc TEXT,
  ADD COLUMN IF NOT EXISTS phone_hash TEXT,
  ADD COLUMN IF NOT EXISTS phone_last4 CHAR(4);

ALTER TABLE public.whatsapp_unsubscribe_links
  ALTER COLUMN hotel_id DROP NOT NULL,
  ALTER COLUMN normalized_phone DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_unsub_unique_hotel_hash
  ON public.whatsapp_unsubscribe_links (hotel_id, phone_hash)
  WHERE scope = 'hotel' AND phone_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_unsub_unique_network_hash
  ON public.whatsapp_unsubscribe_links (phone_hash)
  WHERE scope = 'network' AND phone_hash IS NOT NULL;

-- 3. Expand whatsapp_promotion_recipients & table_sessions (with close-time erasure trigger)
ALTER TABLE public.whatsapp_promotion_recipients
  ADD COLUMN IF NOT EXISTS phone_hash TEXT;

ALTER TABLE public.whatsapp_promotion_recipients
  ALTER COLUMN normalized_phone DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_promo_recipients_hotel_hash_sent
  ON public.whatsapp_promotion_recipients (hotel_id, phone_hash, sent_at DESC)
  WHERE phone_hash IS NOT NULL;

ALTER TABLE public.table_sessions
  ADD COLUMN IF NOT EXISTS customer_phone_hash TEXT,
  ADD COLUMN IF NOT EXISTS erase_phone_on_close BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_table_sessions_phone_hash
  ON public.table_sessions (customer_phone_hash)
  WHERE customer_phone_hash IS NOT NULL;

CREATE OR REPLACE FUNCTION public.table_sessions_erase_phone_on_close_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.erase_phone_on_close = true AND NEW.status IN ('closed', 'cancelled') THEN
    NEW.customer_phone := NULL;
    NEW.customer_phone_hash := NULL;
    NEW.erase_phone_on_close := false;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_table_sessions_erase_phone_on_close ON public.table_sessions;
CREATE TRIGGER trg_table_sessions_erase_phone_on_close
  BEFORE UPDATE ON public.table_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.table_sessions_erase_phone_on_close_fn();

REVOKE ALL ON FUNCTION public.table_sessions_erase_phone_on_close_fn() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.table_sessions_erase_phone_on_close_fn() TO service_role;

-- 4. Permanent opt-out tombstones (never expire; survive customer deletion, global erasure & rollback)
CREATE TABLE IF NOT EXISTS public.customer_opt_out_tombstones (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope TEXT NOT NULL CHECK (scope IN ('hotel', 'network', 'global_erasure')),
  hotel_id UUID REFERENCES public.hotels(id) ON DELETE CASCADE,
  phone_hash TEXT NOT NULL,
  opted_out_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_tombstone_scope_hotel CHECK (
    (scope = 'hotel' AND hotel_id IS NOT NULL) OR
    (scope IN ('network', 'global_erasure') AND hotel_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tombstone_hotel_unique
  ON public.customer_opt_out_tombstones (hotel_id, phone_hash)
  WHERE scope = 'hotel';

CREATE UNIQUE INDEX IF NOT EXISTS idx_tombstone_network_unique
  ON public.customer_opt_out_tombstones (phone_hash)
  WHERE scope = 'network';

CREATE UNIQUE INDEX IF NOT EXISTS idx_tombstone_global_erasure_unique
  ON public.customer_opt_out_tombstones (phone_hash)
  WHERE scope = 'global_erasure';

ALTER TABLE public.customer_opt_out_tombstones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_opt_out_tombstones FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customer_opt_out_tombstones TO service_role;

-- 5. Non-PII erasure receipts, OTP challenges, and support-ticket fallback requests
CREATE TABLE IF NOT EXISTS public.customer_erasure_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  erasure_ref TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp_otp', 'support_ticket', 'retention_dry_run_only')),
  reason TEXT,
  requested_by UUID,
  customers_anonymized INTEGER NOT NULL DEFAULT 0,
  network_consents_deleted INTEGER NOT NULL DEFAULT 0,
  sessions_scrubbed INTEGER NOT NULL DEFAULT 0,
  outbox_cancelled INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.customer_erasure_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_erasure_receipts FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customer_erasure_receipts TO service_role;

CREATE TABLE IF NOT EXISTS public.customer_erasure_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_erasure_challenges_hash
  ON public.customer_erasure_challenges (phone_hash, created_at DESC);

ALTER TABLE public.customer_erasure_challenges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_erasure_challenges FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customer_erasure_challenges TO service_role;

CREATE TABLE IF NOT EXISTS public.customer_erasure_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_ref TEXT NOT NULL UNIQUE,
  phone_hash TEXT NOT NULL,
  phone_enc TEXT,
  phone_last4 CHAR(4),
  requester_note TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'verified_erased', 'rejected')),
  resolved_by UUID,
  resolved_at TIMESTAMPTZ,
  resolution_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_erasure_requests_status
  ON public.customer_erasure_requests (status, created_at DESC);

ALTER TABLE public.customer_erasure_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_erasure_requests FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customer_erasure_requests TO service_role;

-- 6. Atomic global erasure RPC (handles unbackfilled rows, backup table, tombstones & accounting preservation)
CREATE OR REPLACE FUNCTION public.erase_customer_everywhere(
  p_phone_hash TEXT,
  p_normalized_phone TEXT,
  p_erasure_ref TEXT,
  p_channel TEXT,
  p_reason TEXT DEFAULT NULL,
  p_requested_by UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_norm_phone TEXT := NULL;
  v_cust_count INTEGER := 0;
  v_backup_count INTEGER := 0;
  v_net_count INTEGER := 0;
  v_sess_closed_count INTEGER := 0;
  v_sess_open_flagged INTEGER := 0;
  v_outbox_count INTEGER := 0;
BEGIN
  IF p_phone_hash IS NULL OR length(p_phone_hash) < 32 THEN
    RAISE EXCEPTION 'Invalid phone hash';
  END IF;

  IF p_normalized_phone IS NOT NULL THEN
    v_norm_phone := public.normalize_phone_e164(p_normalized_phone);
    IF v_norm_phone IS NULL THEN
      RAISE EXCEPTION 'Invalid normalized phone';
    END IF;
  END IF;

  -- Record permanent opt-out tombstones across every affected hotel + network + global erasure
  INSERT INTO public.customer_opt_out_tombstones (scope, hotel_id, phone_hash, opted_out_at)
  SELECT DISTINCT 'hotel', h_id, p_phone_hash, v_now
  FROM (
    SELECT c.hotel_id AS h_id
    FROM public.customers AS c
    WHERE c.hotel_id IS NOT NULL
      AND c.deleted_at IS NULL
      AND (
        c.phone_hash = p_phone_hash
        OR (c.phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(c.phone) = v_norm_phone)
      )
    UNION
    SELECT u.hotel_id AS h_id
    FROM public.whatsapp_unsubscribe_links AS u
    WHERE u.hotel_id IS NOT NULL
      AND (
        u.phone_hash = p_phone_hash
        OR (u.phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(u.normalized_phone) = v_norm_phone)
      )
    UNION
    SELECT s.hotel_id AS h_id
    FROM public.table_sessions AS s
    WHERE s.hotel_id IS NOT NULL
      AND (
        s.customer_phone_hash = p_phone_hash
        OR (s.customer_phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(s.customer_phone) = v_norm_phone)
      )
  ) AS affected_hotels
  WHERE h_id IS NOT NULL
  ON CONFLICT (hotel_id, phone_hash) WHERE scope = 'hotel' DO NOTHING;

  -- Capture hotel IDs from pre-phase4 backup table if present
  IF to_regclass('public.customers_pre_phase4_backup') IS NOT NULL AND v_norm_phone IS NOT NULL THEN
    EXECUTE $sql$
      INSERT INTO public.customer_opt_out_tombstones (scope, hotel_id, phone_hash, opted_out_at)
      SELECT DISTINCT 'hotel', b.hotel_id, $1, $2
      FROM public.customers_pre_phase4_backup AS b
      WHERE b.hotel_id IS NOT NULL
        AND public.normalize_phone_e164(b.phone) = $3
      ON CONFLICT (hotel_id, phone_hash) WHERE scope = 'hotel' DO NOTHING
    $sql$ USING p_phone_hash, v_now, v_norm_phone;
  END IF;

  INSERT INTO public.customer_opt_out_tombstones (scope, hotel_id, phone_hash, opted_out_at)
  VALUES ('network', NULL, p_phone_hash, v_now)
  ON CONFLICT (phone_hash) WHERE scope = 'network' DO NOTHING;

  INSERT INTO public.customer_opt_out_tombstones (scope, hotel_id, phone_hash, opted_out_at)
  VALUES ('global_erasure', NULL, p_phone_hash, v_now)
  ON CONFLICT (phone_hash) WHERE scope = 'global_erasure' DO NOTHING;

  -- Cancel pending/queued promo recipients (both backfilled & unbackfilled) & clear outbox encrypted phones
  WITH cancelled_rec AS (
    UPDATE public.whatsapp_promotion_recipients
    SET status = 'skipped_opt_out',
        skip_reason = 'erased_by_customer_request',
        customer_name = NULL,
        normalized_phone = NULL,
        updated_at = v_now
    WHERE status IN ('pending', 'queued')
      AND (
        phone_hash = p_phone_hash
        OR (phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(normalized_phone) = v_norm_phone)
      )
    RETURNING outbox_id
  ),
  matched_outbox AS (
    SELECT outbox_id AS id FROM cancelled_rec WHERE outbox_id IS NOT NULL
    UNION
    SELECT o.id
    FROM public.whatsapp_outbox AS o
    JOIN public.table_sessions AS s ON s.id = o.session_id
    WHERE s.status IN ('closed', 'cancelled')
      AND (
        s.customer_phone_hash = p_phone_hash
        OR (s.customer_phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(s.customer_phone) = v_norm_phone)
      )
  )
  UPDATE public.whatsapp_outbox
  SET status = CASE WHEN status = 'pending' THEN 'skipped' ELSE status END,
      last_error = CASE WHEN status = 'pending' THEN 'erased_by_customer_request' ELSE last_error END,
      recipient_phone_enc = NULL,
      updated_at = v_now
  WHERE id IN (SELECT id FROM matched_outbox);
  GET DIAGNOSTICS v_outbox_count = ROW_COUNT;

  -- Scrub plaintext customer_name / phone snapshots on remaining promo recipient rows
  UPDATE public.whatsapp_promotion_recipients
  SET customer_name = NULL,
      normalized_phone = NULL,
      updated_at = v_now
  WHERE (
      phone_hash = p_phone_hash
      OR (phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(normalized_phone) = v_norm_phone)
    )
    AND (customer_name IS NOT NULL OR normalized_phone IS NOT NULL);

  -- Anonymize customers across all hotels (backfilled + unbackfilled)
  UPDATE public.customers
  SET name = NULL,
      phone = NULL,
      phone_enc = NULL,
      phone_last4 = NULL,
      phone_hash = NULL,
      whatsapp_opt_in = false,
      whatsapp_opt_out = true,
      whatsapp_opt_out_at = COALESCE(whatsapp_opt_out_at, v_now),
      deleted_at = v_now
  WHERE deleted_at IS NULL
    AND (
      phone_hash = p_phone_hash
      OR (phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(phone) = v_norm_phone)
    );
  GET DIAGNOSTICS v_cust_count = ROW_COUNT;

  -- Purge matching rows in pre-Phase4 backup table if present
  IF to_regclass('public.customers_pre_phase4_backup') IS NOT NULL AND v_norm_phone IS NOT NULL THEN
    EXECUTE 'DELETE FROM public.customers_pre_phase4_backup WHERE public.normalize_phone_e164(phone) = $1'
      USING v_norm_phone;
    GET DIAGNOSTICS v_backup_count = ROW_COUNT;
  END IF;

  -- Remove unsubscribe links (backfilled + unbackfilled)
  DELETE FROM public.whatsapp_unsubscribe_links
  WHERE phone_hash = p_phone_hash
     OR (phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(normalized_phone) = v_norm_phone);

  -- Closed/cancelled sessions: clear phone immediately while preserving GST / financial / order_number columns
  UPDATE public.table_sessions
  SET customer_phone = NULL,
      customer_phone_hash = NULL,
      erase_phone_on_close = false
  WHERE status IN ('closed', 'cancelled')
    AND (
      customer_phone_hash = p_phone_hash
      OR (customer_phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(customer_phone) = v_norm_phone)
    );
  GET DIAGNOSTICS v_sess_closed_count = ROW_COUNT;

  -- Open/payment_pending/active sessions: flag for immediate wipe once order closes or cancels
  UPDATE public.table_sessions
  SET erase_phone_on_close = true
  WHERE status NOT IN ('closed', 'cancelled')
    AND (
      customer_phone_hash = p_phone_hash
      OR (customer_phone_hash IS NULL AND v_norm_phone IS NOT NULL AND public.normalize_phone_e164(customer_phone) = v_norm_phone)
    );
  GET DIAGNOSTICS v_sess_open_flagged = ROW_COUNT;

  -- Mark open erasure support tickets resolved and wipe encrypted phone
  UPDATE public.customer_erasure_requests
  SET status = 'verified_erased',
      phone_enc = NULL,
      phone_last4 = NULL,
      resolved_by = COALESCE(resolved_by, p_requested_by),
      resolved_at = COALESCE(resolved_at, v_now),
      resolution_note = COALESCE(p_reason, resolution_note)
  WHERE phone_hash = p_phone_hash
    AND status = 'open';

  -- Also clear network_consents if table exists (Phase 4+)
  IF to_regclass('public.network_consents') IS NOT NULL THEN
    EXECUTE 'DELETE FROM public.network_consents WHERE phone_hash = $1' USING p_phone_hash;
    GET DIAGNOSTICS v_net_count = ROW_COUNT;
  END IF;

  INSERT INTO public.customer_erasure_receipts (
    erasure_ref, channel, reason, requested_by,
    customers_anonymized, network_consents_deleted, sessions_scrubbed, outbox_cancelled
  )
  VALUES (
    p_erasure_ref, p_channel, p_reason, p_requested_by,
    v_cust_count + v_backup_count, v_net_count, v_sess_closed_count, v_outbox_count
  );

  RETURN jsonb_build_object(
    'customersAnonymized', v_cust_count,
    'backupRowsDeleted', v_backup_count,
    'networkConsentsDeleted', v_net_count,
    'closedSessionsScrubbed', v_sess_closed_count,
    'openSessionsFlagged', v_sess_open_flagged,
    'outboxCancelled', v_outbox_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.erase_customer_everywhere(TEXT, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.erase_customer_everywhere(TEXT, TEXT, TEXT, TEXT, TEXT, UUID) TO service_role;

COMMIT;
