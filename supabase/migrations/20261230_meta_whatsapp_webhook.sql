BEGIN;

-- 1. Allow 'delivered' alongside 'accepted', 'sent', and 'failed' on whatsapp_logs
DO $$
DECLARE
  con RECORD;
BEGIN
  FOR con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'whatsapp_logs'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.whatsapp_logs DROP CONSTRAINT IF EXISTS %I;', con.conname);
  END LOOP;
END $$;

ALTER TABLE public.whatsapp_logs
  ADD CONSTRAINT whatsapp_logs_status_check
  CHECK (status IN ('accepted', 'sent', 'delivered', 'failed'));

-- 2. Store sending Meta phone_number_id and last webhook timestamp on whatsapp_logs
ALTER TABLE public.whatsapp_logs
  ADD COLUMN IF NOT EXISTS phone_number_id TEXT,
  ADD COLUMN IF NOT EXISTS status_updated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_whatsapp_logs_msg_phone
  ON public.whatsapp_logs (provider_message_id, phone_number_id)
  WHERE provider_message_id IS NOT NULL;

-- 3. Staging/dedup table so webhooks arriving before whatsapp_logs insert are never lost,
--    and terminal 'delivered' status is preserved monotonically across retries/out-of-order events.
CREATE TABLE IF NOT EXISTS public.whatsapp_webhook_events (
  provider_message_id TEXT NOT NULL,
  phone_number_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('delivered', 'failed')),
  error_message TEXT,
  event_timestamp BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider_message_id, phone_number_id)
);

ALTER TABLE public.whatsapp_webhook_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.whatsapp_webhook_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_webhook_events TO service_role;

COMMIT;
