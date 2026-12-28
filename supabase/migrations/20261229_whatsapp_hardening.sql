BEGIN;

-- 1. Reproducibly define whatsapp_logs (previously created outside repo migrations)
CREATE TABLE IF NOT EXISTS public.whatsapp_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id UUID REFERENCES public.hotels(id) ON DELETE CASCADE,
  session_id UUID REFERENCES public.table_sessions(id) ON DELETE SET NULL,
  provider_type TEXT NOT NULL DEFAULT 'platform' CHECK (provider_type IN ('platform', 'custom')),
  status TEXT NOT NULL DEFAULT 'failed',
  billable BOOLEAN NOT NULL DEFAULT false,
  provider_message_id TEXT,
  template_name TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Upgrade existing live whatsapp_logs table without breaking currently deployed code
ALTER TABLE public.whatsapp_logs
  ADD COLUMN IF NOT EXISTS billable BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS provider_message_id TEXT,
  ADD COLUMN IF NOT EXISTS template_name TEXT,
  ADD COLUMN IF NOT EXISTS error_message TEXT;

-- Preserve billing continuity for legacy customer bills already logged with session_id
UPDATE public.whatsapp_logs
SET billable = true
WHERE session_id IS NOT NULL
  AND provider_type = 'platform'
  AND status IN ('accepted', 'sent')
  AND billable = false;

-- Do NOT drop customer_phone yet (currently deployed code still inserts it during rollout).
-- Ensure it is nullable so new code that omits customer_phone can write before a later cleanup drops it.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'whatsapp_logs'
      AND column_name = 'customer_phone'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE public.whatsapp_logs ALTER COLUMN customer_phone DROP NOT NULL;
  END IF;
END $$;

-- Update any status CHECK constraint to allow 'accepted' alongside historical 'sent' and 'failed'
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
  CHECK (status IN ('accepted', 'sent', 'failed'));

CREATE INDEX IF NOT EXISTS idx_whatsapp_logs_billing
  ON public.whatsapp_logs (hotel_id, provider_type, billable, status, created_at);

-- 3. Enforce RLS and service_role-only privileges (no anon/authenticated access)
ALTER TABLE public.whatsapp_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.whatsapp_logs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_logs TO service_role;

COMMIT;
