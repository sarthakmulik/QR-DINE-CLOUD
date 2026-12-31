-- Rollback for 20261231_whatsapp_phase1_connect.sql
-- Revert application code before running this rollback.
-- Preserves whatsapp_logs deletion protection (nullable hotel_id, ON DELETE SET NULL, and hotel_name_snapshot).
BEGIN;

-- Normalize any Phase 1 'skipped' rows before restoring the previous status check constraint
UPDATE public.whatsapp_logs
SET status = 'failed',
    error_message = COALESCE(error_message, 'Skipped (normalized during Phase 1 rollback)')
WHERE status = 'skipped';

ALTER TABLE public.whatsapp_logs
  DROP CONSTRAINT IF EXISTS whatsapp_logs_status_check;

ALTER TABLE public.whatsapp_logs
  ADD CONSTRAINT whatsapp_logs_status_check
  CHECK (status IN ('accepted', 'sent', 'delivered', 'failed'));

ALTER TABLE public.whatsapp_logs
  DROP CONSTRAINT IF EXISTS whatsapp_logs_message_category_check,
  DROP COLUMN IF EXISTS message_category;

ALTER TABLE public.platform_settings
  DROP COLUMN IF EXISTS whatsapp_promo_rate,
  DROP COLUMN IF EXISTS whatsapp_connected;

DROP INDEX IF EXISTS public.idx_hotels_whatsapp_phone_number_id_unique;

ALTER TABLE public.hotels
  DROP CONSTRAINT IF EXISTS hotels_whatsapp_connection_status_check,
  DROP CONSTRAINT IF EXISTS hotels_whatsapp_provider_type_check,
  DROP COLUMN IF EXISTS whatsapp_connected_at,
  DROP COLUMN IF EXISTS whatsapp_last_registered_at,
  DROP COLUMN IF EXISTS whatsapp_paused,
  DROP COLUMN IF EXISTS whatsapp_templates_status,
  DROP COLUMN IF EXISTS whatsapp_quality_rating,
  DROP COLUMN IF EXISTS whatsapp_verified_name,
  DROP COLUMN IF EXISTS whatsapp_display_phone,
  DROP COLUMN IF EXISTS whatsapp_connection_error,
  DROP COLUMN IF EXISTS whatsapp_connection_status,
  DROP COLUMN IF EXISTS whatsapp_registration_pin_enc,
  DROP COLUMN IF EXISTS whatsapp_access_token_enc,
  DROP COLUMN IF EXISTS whatsapp_phone_number_id,
  DROP COLUMN IF EXISTS whatsapp_waba_id;

COMMIT;
