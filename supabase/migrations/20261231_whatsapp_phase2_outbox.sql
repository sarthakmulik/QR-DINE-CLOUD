BEGIN;

CREATE TABLE IF NOT EXISTS public.whatsapp_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id UUID REFERENCES public.hotels(id) ON DELETE SET NULL,
  hotel_name_snapshot TEXT,
  session_id UUID REFERENCES public.table_sessions(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  job_type TEXT NOT NULL CHECK (job_type IN ('bill', 'promotion', 'owner_event')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'skipped', 'unknown_needs_review')),
  recipient_phone_enc TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_at TIMESTAMPTZ,
  dispatch_started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  last_error TEXT,
  provider_message_id TEXT,
  whatsapp_log_id UUID REFERENCES public.whatsapp_logs(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Strictly one bill job per session at the database level
CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_outbox_one_bill_per_session
  ON public.whatsapp_outbox (session_id)
  WHERE job_type = 'bill' AND session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_whatsapp_outbox_due
  ON public.whatsapp_outbox (next_run_at, created_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_whatsapp_outbox_stale_processing
  ON public.whatsapp_outbox (locked_at)
  WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_whatsapp_outbox_hotel_created
  ON public.whatsapp_outbox (hotel_id, created_at DESC);

ALTER TABLE public.whatsapp_logs
  ADD COLUMN IF NOT EXISTS outbox_id UUID REFERENCES public.whatsapp_outbox(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_whatsapp_logs_outbox_id
  ON public.whatsapp_logs (outbox_id)
  WHERE outbox_id IS NOT NULL;

ALTER TABLE public.whatsapp_outbox ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.whatsapp_outbox FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_outbox TO service_role;

-- Recover stale "processing" rows:
-- - crashed BEFORE HTTP call (dispatch_started_at IS NULL) -> requeue (up to max_attempts)
-- - crashed DURING HTTP call (dispatch_started_at IS NOT NULL) -> unknown_needs_review (NEVER auto-resend)
CREATE OR REPLACE FUNCTION public.recover_stale_whatsapp_outbox(
  p_stale_after_seconds INTEGER DEFAULT 180
)
RETURNS TABLE (outbox_id UUID, action_taken TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cutoff TIMESTAMPTZ := NOW() - make_interval(secs => GREATEST(COALESCE(p_stale_after_seconds, 180), 30));
  v_row public.whatsapp_outbox%ROWTYPE;
BEGIN
  FOR v_row IN
    SELECT o.*
    FROM public.whatsapp_outbox AS o
    WHERE o.status = 'processing'
      AND o.locked_at IS NOT NULL
      AND o.locked_at < v_cutoff
    ORDER BY o.locked_at ASC
    FOR UPDATE OF o SKIP LOCKED
  LOOP
    IF v_row.dispatch_started_at IS NOT NULL THEN
      UPDATE public.whatsapp_outbox AS o
      SET
        status = 'unknown_needs_review',
        locked_at = NULL,
        last_error = 'Send timed out mid-request; not retried automatically to avoid duplicate customer messages.',
        updated_at = NOW()
      WHERE o.id = v_row.id;

      outbox_id := v_row.id;
      action_taken := 'marked_unknown';
      RETURN NEXT;
    ELSIF v_row.attempts >= v_row.max_attempts THEN
      UPDATE public.whatsapp_outbox AS o
      SET
        status = 'failed',
        locked_at = NULL,
        last_error = COALESCE(o.last_error, 'Exceeded maximum pre-dispatch attempts.'),
        updated_at = NOW()
      WHERE o.id = v_row.id;

      outbox_id := v_row.id;
      action_taken := 'failed_max_attempts';
      RETURN NEXT;
    ELSE
      UPDATE public.whatsapp_outbox AS o
      SET
        status = 'pending',
        locked_at = NULL,
        next_run_at = NOW() + INTERVAL '30 seconds',
        last_error = 'Recovered stale worker lock prior to HTTP dispatch.',
        updated_at = NOW()
      WHERE o.id = v_row.id;

      outbox_id := v_row.id;
      action_taken := 'requeued';
      RETURN NEXT;
    END IF;
  END LOOP;
END;
$$;

-- Atomically claim due pending jobs using FOR UPDATE SKIP LOCKED
CREATE OR REPLACE FUNCTION public.claim_whatsapp_outbox(
  p_limit INTEGER DEFAULT 20,
  p_job_types TEXT[] DEFAULT NULL
)
RETURNS SETOF public.whatsapp_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH picked AS (
    SELECT o.id
    FROM public.whatsapp_outbox AS o
    WHERE o.status = 'pending'
      AND o.next_run_at <= NOW()
      AND (p_job_types IS NULL OR o.job_type = ANY(p_job_types))
    ORDER BY o.next_run_at ASC, o.created_at ASC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100)
    FOR UPDATE OF o SKIP LOCKED
  )
  UPDATE public.whatsapp_outbox AS o
  SET
    status = 'processing',
    locked_at = NOW(),
    dispatch_started_at = NULL,
    attempts = o.attempts + 1,
    updated_at = NOW()
  FROM picked
  WHERE o.id = picked.id
  RETURNING o.*;
END;
$$;

-- Mark exact moment external Meta HTTP call starts (prevents ambiguous crash retries)
CREATE OR REPLACE FUNCTION public.mark_whatsapp_outbox_dispatch_started(
  p_outbox_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.whatsapp_outbox
  SET
    dispatch_started_at = COALESCE(dispatch_started_at, NOW()),
    updated_at = NOW()
  WHERE id = p_outbox_id
    AND status = 'processing';

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.recover_stale_whatsapp_outbox(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recover_stale_whatsapp_outbox(INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.claim_whatsapp_outbox(INTEGER, TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_whatsapp_outbox(INTEGER, TEXT[]) TO service_role;

REVOKE ALL ON FUNCTION public.mark_whatsapp_outbox_dispatch_started(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_whatsapp_outbox_dispatch_started(UUID) TO service_role;

COMMIT;
