BEGIN;

-- 1. Record / drop permissive public & authenticated policies by exact name
DROP POLICY IF EXISTS "Allow all access to staff_attendance via service role" ON public.staff_attendance;
DROP POLICY IF EXISTS "Allow authenticated read for customers" ON public.customers;

DROP POLICY IF EXISTS "Public select coupons" ON public.coupons;
DROP POLICY IF EXISTS "Hotel owner CRUD coupons" ON public.coupons;

DROP POLICY IF EXISTS "Public insert feedback" ON public.feedback;
DROP POLICY IF EXISTS "Hotel owner select feedback" ON public.feedback;

DROP POLICY IF EXISTS "Public insert waiter_requests" ON public.waiter_requests;
DROP POLICY IF EXISTS "Staff CRUD waiter_requests" ON public.waiter_requests;

DROP POLICY IF EXISTS "Hotel update policy" ON public.hotels;
DROP POLICY IF EXISTS "Hotel select policy" ON public.hotels;

-- Ensure RLS is enabled on tenant/customer tables
ALTER TABLE IF EXISTS public.hotels ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.staff_attendance ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.coupons ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.waiter_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.table_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.session_items ENABLE ROW LEVEL SECURITY;

-- 2. Revoke direct table, view, sequence, and function privileges from PUBLIC/anon/authenticated
--    AND explicitly restore full privileges for service_role
DO $$
BEGIN
  IF to_regclass('public.hotel_daily_revenue') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON public.hotel_daily_revenue FROM PUBLIC, anon, authenticated;';
    EXECUTE 'GRANT ALL ON public.hotel_daily_revenue TO service_role;';
  END IF;
END $$;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated;

GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO service_role;

-- 3. Default privileges (both global and schema-scoped for the creating role)
--    Overrides PostgreSQL's global default PUBLIC execute grant on new functions
--    while preserving service_role access on future objects.
ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;

ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES GRANT ALL ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES GRANT ALL ON FUNCTIONS TO service_role;

ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO service_role;

-- 4. Atomic DB-backed rate-limit RPCs (service_role only, hardened search_path)
CREATE OR REPLACE FUNCTION public.consume_rate_limit(
  p_key TEXT,
  p_max_attempts INTEGER,
  p_window_ms INTEGER
)
RETURNS TABLE (allowed BOOLEAN, remaining INTEGER, retry_after_seconds INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_until TIMESTAMPTZ := v_now + (p_window_ms * INTERVAL '1 millisecond');
  v_row public.rate_limits%ROWTYPE;
BEGIN
  INSERT INTO public.rate_limits (key, attempts, lock_until)
  VALUES (p_key, 1, v_until)
  ON CONFLICT (key) DO UPDATE
  SET
    attempts = CASE
      WHEN public.rate_limits.lock_until IS NULL OR public.rate_limits.lock_until <= v_now THEN 1
      WHEN public.rate_limits.attempts > p_max_attempts THEN public.rate_limits.attempts
      ELSE public.rate_limits.attempts + 1
    END,
    lock_until = CASE
      WHEN public.rate_limits.lock_until IS NULL OR public.rate_limits.lock_until <= v_now THEN v_until
      ELSE public.rate_limits.lock_until
    END
  RETURNING * INTO v_row;

  IF v_row.attempts > p_max_attempts THEN
    RETURN QUERY SELECT
      false,
      0,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_row.lock_until - v_now)))::INTEGER);
  ELSE
    RETURN QUERY SELECT
      true,
      GREATEST(0, p_max_attempts - v_row.attempts),
      0;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_login_failure_atomic(
  p_key TEXT,
  p_max_attempts INTEGER,
  p_window_ms INTEGER,
  p_lockout_ms INTEGER
)
RETURNS TABLE (allowed BOOLEAN, remaining INTEGER, retry_after_seconds INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_window_until TIMESTAMPTZ := v_now + (p_window_ms * INTERVAL '1 millisecond');
  v_lock_until TIMESTAMPTZ := v_now + (p_lockout_ms * INTERVAL '1 millisecond');
  v_row public.rate_limits%ROWTYPE;
BEGIN
  INSERT INTO public.rate_limits (key, attempts, lock_until)
  VALUES (
    p_key,
    1,
    CASE WHEN 1 >= p_max_attempts THEN v_lock_until ELSE v_window_until END
  )
  ON CONFLICT (key) DO UPDATE
  SET
    attempts = CASE
      WHEN public.rate_limits.lock_until IS NULL OR public.rate_limits.lock_until <= v_now THEN 1
      WHEN public.rate_limits.attempts >= p_max_attempts THEN public.rate_limits.attempts
      ELSE public.rate_limits.attempts + 1
    END,
    lock_until = CASE
      WHEN public.rate_limits.lock_until IS NULL OR public.rate_limits.lock_until <= v_now
        THEN CASE WHEN 1 >= p_max_attempts THEN v_lock_until ELSE v_window_until END
      WHEN public.rate_limits.attempts >= p_max_attempts
        THEN public.rate_limits.lock_until
      WHEN public.rate_limits.attempts + 1 >= p_max_attempts
        THEN v_lock_until
      ELSE public.rate_limits.lock_until
    END
  RETURNING * INTO v_row;

  IF v_row.attempts >= p_max_attempts AND v_row.lock_until IS NOT NULL AND v_row.lock_until > v_now THEN
    RETURN QUERY SELECT
      false,
      0,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_row.lock_until - v_now)))::INTEGER);
  ELSE
    RETURN QUERY SELECT
      true,
      GREATEST(0, p_max_attempts - v_row.attempts),
      0;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_rate_limit(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_rate_limit(TEXT, INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.record_login_failure_atomic(TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_login_failure_atomic(TEXT, INTEGER, INTEGER, INTEGER) TO service_role;

-- 5. Enforce SET search_path = public, pg_temp on every SECURITY DEFINER function in public
DO $$
DECLARE
  fn RECORD;
  has_search_path BOOLEAN;
BEGIN
  FOR fn IN
    SELECT p.oid, n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args, p.proconfig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef = true
  LOOP
    has_search_path := false;
    IF fn.proconfig IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1 FROM unnest(fn.proconfig) cfg WHERE cfg LIKE 'search_path=%'
      ) INTO has_search_path;
    END IF;

    IF NOT has_search_path THEN
      EXECUTE format(
        'ALTER FUNCTION %I.%I(%s) SET search_path = public, pg_temp;',
        fn.nspname,
        fn.proname,
        fn.args
      );
    END IF;
  END LOOP;
END $$;

COMMIT;
