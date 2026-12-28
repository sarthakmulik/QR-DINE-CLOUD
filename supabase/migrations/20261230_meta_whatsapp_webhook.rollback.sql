-- Rollback for 20261230_meta_whatsapp_webhook.sql
-- Revert application code before running this rollback.
BEGIN;

DROP TABLE IF EXISTS public.whatsapp_webhook_events;

DROP INDEX IF EXISTS public.idx_whatsapp_logs_msg_phone;

ALTER TABLE public.whatsapp_logs
  DROP COLUMN IF EXISTS status_updated_at,
  DROP COLUMN IF EXISTS phone_number_id;

-- Normalize any 'delivered' rows back to 'accepted' before tightening CHECK constraint
UPDATE public.whatsapp_logs
SET status = 'accepted'
WHERE status = 'delivered';

ALTER TABLE public.whatsapp_logs
  DROP CONSTRAINT IF EXISTS whatsapp_logs_status_check;

ALTER TABLE public.whatsapp_logs
  ADD CONSTRAINT whatsapp_logs_status_check
  CHECK (status IN ('accepted', 'sent', 'failed'));

COMMIT;
