-- Revert application code before running this rollback.
BEGIN;

REVOKE ALL ON FUNCTION public.mark_whatsapp_outbox_dispatch_started(UUID) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION IF EXISTS public.mark_whatsapp_outbox_dispatch_started(UUID);

REVOKE ALL ON FUNCTION public.claim_whatsapp_outbox(INTEGER, TEXT[]) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION IF EXISTS public.claim_whatsapp_outbox(INTEGER, TEXT[]);

REVOKE ALL ON FUNCTION public.recover_stale_whatsapp_outbox(INTEGER) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION IF EXISTS public.recover_stale_whatsapp_outbox(INTEGER);

DROP INDEX IF EXISTS public.idx_whatsapp_logs_outbox_id;
ALTER TABLE public.whatsapp_logs DROP COLUMN IF EXISTS outbox_id;

DROP TABLE IF EXISTS public.whatsapp_outbox;

COMMIT;
