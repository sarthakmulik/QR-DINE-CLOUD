-- Rollback for 20261229_whatsapp_hardening.sql
-- IMPORTANT: Deploy the reverted application code BEFORE running this rollback,
-- and verify no 'accepted' rows remain if reverting status constraints strictly.

BEGIN;

DROP INDEX IF EXISTS public.idx_whatsapp_logs_billing;

ALTER TABLE public.whatsapp_logs
  DROP COLUMN IF EXISTS error_message,
  DROP COLUMN IF EXISTS template_name,
  DROP COLUMN IF EXISTS provider_message_id,
  DROP COLUMN IF EXISTS billable;

COMMIT;
