-- Migration: 20261231_whatsapp_phase1_connect.sql
BEGIN;

-- 1. Single authoritative mode column + Mode A Connect fields + template cache + pause switch on hotels
ALTER TABLE public.hotels
  ADD COLUMN IF NOT EXISTS whatsapp_provider_type TEXT NOT NULL DEFAULT 'platform',
  ADD COLUMN IF NOT EXISTS whatsapp_waba_id TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_phone_number_id TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_access_token_enc TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_registration_pin_enc TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_connection_status TEXT NOT NULL DEFAULT 'disconnected',
  ADD COLUMN IF NOT EXISTS whatsapp_connection_error TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_display_phone TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_verified_name TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_quality_rating TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_templates_status JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS whatsapp_paused BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS whatsapp_last_registered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS whatsapp_connected_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.hotels'::regclass
      AND conname = 'hotels_whatsapp_provider_type_check'
  ) THEN
    ALTER TABLE public.hotels
      ADD CONSTRAINT hotels_whatsapp_provider_type_check
      CHECK (whatsapp_provider_type IN ('platform', 'custom'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.hotels'::regclass
      AND conname = 'hotels_whatsapp_connection_status_check'
  ) THEN
    ALTER TABLE public.hotels
      ADD CONSTRAINT hotels_whatsapp_connection_status_check
      CHECK (whatsapp_connection_status IN ('disconnected', 'connected', 'needs_pin', 'error'));
  END IF;
END $$;

-- Enforce one hotel per Meta WhatsApp Phone Number ID
CREATE UNIQUE INDEX IF NOT EXISTS idx_hotels_whatsapp_phone_number_id_unique
  ON public.hotels (whatsapp_phone_number_id)
  WHERE whatsapp_phone_number_id IS NOT NULL;

-- 2. Platform Mode B availability flag + explicit promo pricing requirement (no auto-default promo rate)
ALTER TABLE public.platform_settings
  ADD COLUMN IF NOT EXISTS whatsapp_connected BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS whatsapp_promo_rate NUMERIC(10,2);

-- 3. Preserve whatsapp_logs on hotel deletion (nullable hotel_id + ON DELETE SET NULL + snapshot)
ALTER TABLE public.whatsapp_logs
  ADD COLUMN IF NOT EXISTS hotel_name_snapshot TEXT,
  ADD COLUMN IF NOT EXISTS message_category TEXT NOT NULL DEFAULT 'bill';

ALTER TABLE public.whatsapp_logs
  ALTER COLUMN hotel_id DROP NOT NULL;

UPDATE public.whatsapp_logs wl
SET hotel_name_snapshot = h.name
FROM public.hotels h
WHERE wl.hotel_id = h.id
  AND wl.hotel_name_snapshot IS NULL;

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
      AND c.contype = 'f'
      AND c.confrelid = 'public.hotels'::regclass
  LOOP
    EXECUTE format('ALTER TABLE public.whatsapp_logs DROP CONSTRAINT IF EXISTS %I;', con.conname);
  END LOOP;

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
  ADD CONSTRAINT whatsapp_logs_hotel_id_fkey
  FOREIGN KEY (hotel_id) REFERENCES public.hotels(id) ON DELETE SET NULL;

ALTER TABLE public.whatsapp_logs
  ADD CONSTRAINT whatsapp_logs_status_check
  CHECK (status IN ('accepted', 'sent', 'delivered', 'failed', 'skipped'));

ALTER TABLE public.whatsapp_logs
  DROP CONSTRAINT IF EXISTS whatsapp_logs_message_category_check;

ALTER TABLE public.whatsapp_logs
  ADD CONSTRAINT whatsapp_logs_message_category_check
  CHECK (message_category IN ('bill', 'promotion', 'owner_event', 'test'));

COMMIT;
