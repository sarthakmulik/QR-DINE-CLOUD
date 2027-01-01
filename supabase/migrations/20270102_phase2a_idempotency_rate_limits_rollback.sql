-- Deploy order: revert application code before running this rollback SQL
-- so API routes do not call removed RPCs or table columns.

BEGIN;

DROP FUNCTION IF EXISTS public.submit_staff_order_idempotent(UUID, UUID, JSONB, TEXT, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.submit_quick_service_order_idempotent(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.submit_dine_order_idempotent(UUID, INTEGER, UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, TEXT, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public._claim_order_idempotency(UUID, TEXT, TEXT, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.cleanup_old_order_submissions(INTEGER, INTEGER);

DROP INDEX IF EXISTS public.idx_order_submissions_created_at;
DROP INDEX IF EXISTS public.idx_order_submissions_unique_key;
DROP TABLE IF EXISTS public.order_submissions;

COMMIT;
