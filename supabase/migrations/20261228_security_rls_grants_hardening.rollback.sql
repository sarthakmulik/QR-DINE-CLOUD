-- Safe partial rollback for 20261228_security_rls_grants_hardening.sql
-- IMPORTANT: Revert the Phase 5 application code BEFORE running this rollback
-- so callers do not fail when consume_rate_limit / record_login_failure_atomic are dropped.
-- This rollback intentionally does NOT reopen anon/authenticated access to any table, view, or internal RPC.

BEGIN;

-- 1. Guarantee service_role retains full access on schema, tables, sequences, and functions
GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO service_role;

ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES GRANT ALL ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES GRANT ALL ON FUNCTIONS TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO service_role;

-- 2. Drop the two Phase 5 rate-limit RPCs (only after Phase 5 app code is reverted)
DROP FUNCTION IF EXISTS public.consume_rate_limit(TEXT, INTEGER, INTEGER);
DROP FUNCTION IF EXISTS public.record_login_failure_atomic(TEXT, INTEGER, INTEGER, INTEGER);

COMMIT;
