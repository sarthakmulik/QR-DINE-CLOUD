BEGIN;

-- 1. Order idempotency ledger (stores session_id + status + request_hash only; never duplicates PII/session/item rows)
CREATE TABLE IF NOT EXISTS public.order_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('dine', 'quick_service', 'staff')),
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  session_id UUID REFERENCES public.table_sessions(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'processing'
    CHECK (status IN ('processing', 'completed', 'failed')),
  response_status INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_order_submissions_unique_key
  ON public.order_submissions (hotel_id, scope, idempotency_key);

CREATE INDEX IF NOT EXISTS idx_order_submissions_created_at
  ON public.order_submissions (created_at);

ALTER TABLE public.order_submissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.order_submissions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.order_submissions TO service_role;

-- 2. Scheduled batch cleanup for expired idempotency rows (invoked by cron, never inside order path)
CREATE OR REPLACE FUNCTION public.cleanup_old_order_submissions(
  p_retention_hours INTEGER DEFAULT 24,
  p_batch_size INTEGER DEFAULT 500
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted INTEGER := 0;
  v_cutoff TIMESTAMPTZ := clock_timestamp() - (GREATEST(1, COALESCE(p_retention_hours, 24)) * INTERVAL '1 hour');
  v_limit INTEGER := LEAST(5000, GREATEST(1, COALESCE(p_batch_size, 500)));
BEGIN
  WITH doomed AS (
    SELECT id
    FROM public.order_submissions
    WHERE created_at < v_cutoff
    ORDER BY created_at ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.order_submissions o
  USING doomed d
  WHERE o.id = d.id;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_old_order_submissions(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_old_order_submissions(INTEGER, INTEGER) TO service_role;

-- 3. Shared in-transaction idempotency claim, request_hash check, stale processing takeover, and replay resolution
CREATE OR REPLACE FUNCTION public._claim_order_idempotency(
  p_hotel_id UUID,
  p_scope TEXT,
  p_idempotency_key TEXT,
  p_request_hash TEXT,
  p_stale_seconds INTEGER DEFAULT 60
)
RETURNS TABLE (
  action TEXT,
  submission_id UUID,
  response_status INTEGER,
  session_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_sub_id UUID;
  v_existing public.order_submissions%ROWTYPE;
  v_stale_after INTERVAL := GREATEST(5, COALESCE(p_stale_seconds, 60)) * INTERVAL '1 second';
BEGIN
  IF p_idempotency_key IS NULL OR BTRIM(p_idempotency_key) = '' THEN
    RETURN QUERY SELECT 'proceed'::TEXT, NULL::UUID, NULL::INTEGER, NULL::UUID;
    RETURN;
  END IF;

  INSERT INTO public.order_submissions (
    hotel_id,
    scope,
    idempotency_key,
    request_hash,
    status,
    created_at,
    updated_at
  )
  VALUES (
    p_hotel_id,
    p_scope,
    p_idempotency_key,
    COALESCE(p_request_hash, ''),
    'processing',
    v_now,
    v_now
  )
  ON CONFLICT (hotel_id, scope, idempotency_key) DO NOTHING
  RETURNING id INTO v_sub_id;

  IF v_sub_id IS NOT NULL THEN
    RETURN QUERY SELECT 'proceed'::TEXT, v_sub_id, NULL::INTEGER, NULL::UUID;
    RETURN;
  END IF;

  SELECT *
  INTO v_existing
  FROM public.order_submissions
  WHERE hotel_id = p_hotel_id
    AND scope = p_scope
    AND idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF NOT FOUND THEN
    -- Previous holder rolled back or deleted row on early rejection; claim now.
    BEGIN
      INSERT INTO public.order_submissions (
        hotel_id,
        scope,
        idempotency_key,
        request_hash,
        status,
        created_at,
        updated_at
      )
      VALUES (
        p_hotel_id,
        p_scope,
        p_idempotency_key,
        COALESCE(p_request_hash, ''),
        'processing',
        v_now,
        v_now
      )
      RETURNING id INTO v_sub_id;

      RETURN QUERY SELECT 'proceed'::TEXT, v_sub_id, NULL::INTEGER, NULL::UUID;
      RETURN;
    EXCEPTION WHEN unique_violation THEN
      SELECT *
      INTO v_existing
      FROM public.order_submissions
      WHERE hotel_id = p_hotel_id
        AND scope = p_scope
        AND idempotency_key = p_idempotency_key
      FOR UPDATE;
    END;
  END IF;

  IF v_existing.request_hash <> COALESCE(p_request_hash, '') THEN
    RETURN QUERY SELECT
      'hash_mismatch'::TEXT,
      v_existing.id,
      409,
      v_existing.session_id;
    RETURN;
  END IF;

  IF v_existing.status = 'completed' THEN
    RETURN QUERY SELECT
      'replayed'::TEXT,
      v_existing.id,
      COALESCE(v_existing.response_status, 200),
      v_existing.session_id;
    RETURN;
  END IF;

  IF v_existing.status = 'processing' AND v_existing.updated_at >= (v_now - v_stale_after) THEN
    RETURN QUERY SELECT
      'in_progress'::TEXT,
      v_existing.id,
      409,
      v_existing.session_id;
    RETURN;
  END IF;

  -- Take over stale 'processing' (> stale threshold) or prior 'failed' row
  UPDATE public.order_submissions
  SET
    status = 'processing',
    updated_at = v_now
  WHERE id = v_existing.id;

  RETURN QUERY SELECT 'proceed'::TEXT, v_existing.id, NULL::INTEGER, v_existing.session_id;
END;
$$;

REVOKE ALL ON FUNCTION public._claim_order_idempotency(UUID, TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._claim_order_idempotency(UUID, TEXT, TEXT, TEXT, INTEGER) TO service_role;

-- 4. Transactional dine-in / virtual-takeaway order submit + idempotency completion
CREATE OR REPLACE FUNCTION public.submit_dine_order_idempotent(
  p_hotel_id UUID,
  p_table_number INTEGER,
  p_expected_session_id UUID,
  p_customer_name TEXT,
  p_customer_phone TEXT,
  p_customer_phone_hash TEXT,
  p_loyalty_discount_percent NUMERIC,
  p_items JSONB,
  p_idempotency_key TEXT,
  p_request_hash TEXT,
  p_stale_seconds INTEGER DEFAULT 60
)
RETURNS TABLE (
  outcome TEXT,
  http_status INTEGER,
  payload JSONB,
  session_row JSONB,
  items_rows JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_claim RECORD;
  v_now TIMESTAMPTZ := clock_timestamp();
  v_is_virtual BOOLEAN := (p_table_number >= 900000);
  v_hotel public.hotels%ROWTYPE;
  v_table public.restaurant_tables%ROWTYPE;
  v_session public.table_sessions%ROWTYPE;
  v_created BOOLEAN := false;
  v_assigned_order_num INTEGER;
  v_effective_discount NUMERIC;
  v_item JSONB;
  v_menu_item_id UUID;
  v_name TEXT;
  v_price NUMERIC;
  v_qty INTEGER;
  v_existing_item_id UUID;
  v_existing_qty INTEGER;
  v_existing_added_at TIMESTAMPTZ;
  v_subtotal NUMERIC;
  v_coupon_min_bill NUMERIC;
  v_coupon_active BOOLEAN;
  v_coupon_code TEXT;
  v_discount_percent NUMERIC;
  v_discount_amount NUMERIC;
  v_taxable NUMERIC;
  v_tax_amount NUMERIC;
  v_total NUMERIC;
  v_items_json JSONB;
  v_session_json JSONB;
BEGIN
  SELECT * INTO v_claim
  FROM public._claim_order_idempotency(
    p_hotel_id, 'dine', p_idempotency_key, p_request_hash, p_stale_seconds
  );

  IF v_claim.action = 'hash_mismatch' THEN
    RETURN QUERY SELECT
      'hash_mismatch'::TEXT,
      409,
      jsonb_build_object('error', 'idempotency_payload_mismatch', 'message', 'Idempotency key reused with a different order.'),
      NULL::JSONB,
      NULL::JSONB;
    RETURN;
  END IF;

  IF v_claim.action = 'in_progress' THEN
    RETURN QUERY SELECT
      'in_progress'::TEXT,
      409,
      jsonb_build_object('error', 'order_in_progress', 'message', 'Order is currently being processed. Please wait.'),
      NULL::JSONB,
      NULL::JSONB;
    RETURN;
  END IF;

  IF v_claim.action = 'replayed' THEN
    IF v_claim.session_id IS NOT NULL THEN
      SELECT * INTO v_session
      FROM public.table_sessions
      WHERE id = v_claim.session_id AND hotel_id = p_hotel_id;

      IF FOUND THEN
        SELECT COALESCE(jsonb_agg(to_jsonb(si) ORDER BY si.added_at ASC), '[]'::JSONB)
        INTO v_items_json
        FROM public.session_items si
        WHERE si.session_id = v_session.id;

        RETURN QUERY SELECT
          'replayed'::TEXT,
          COALESCE(v_claim.response_status, 200),
          jsonb_build_object('replayed', true),
          to_jsonb(v_session),
          v_items_json;
        RETURN;
      END IF;
    END IF;

    RETURN QUERY SELECT
      'replayed_missing'::TEXT,
      404,
      jsonb_build_object('error', 'session_closed', 'message', 'Your session could not be found.'),
      NULL::JSONB,
      NULL::JSONB;
    RETURN;
  END IF;

  SELECT * INTO v_hotel FROM public.hotels WHERE id = p_hotel_id;
  IF NOT FOUND THEN
    IF v_claim.submission_id IS NOT NULL THEN
      DELETE FROM public.order_submissions WHERE id = v_claim.submission_id;
    END IF;
    RETURN QUERY SELECT 'hotel_not_found'::TEXT, 404, jsonb_build_object('error', 'Restaurant not found'), NULL::JSONB, NULL::JSONB;
    RETURN;
  END IF;

  IF v_hotel.status IN ('paused', 'suspended') THEN
    IF v_claim.submission_id IS NOT NULL THEN
      DELETE FROM public.order_submissions WHERE id = v_claim.submission_id;
    END IF;
    RETURN QUERY SELECT 'paused'::TEXT, 403, jsonb_build_object('error', 'This restaurant is currently not accepting orders.'), NULL::JSONB, NULL::JSONB;
    RETURN;
  END IF;

  IF NOT v_is_virtual THEN
    SELECT * INTO v_table
    FROM public.restaurant_tables
    WHERE hotel_id = p_hotel_id AND table_number = p_table_number
    FOR UPDATE;

    IF NOT FOUND THEN
      BEGIN
        INSERT INTO public.restaurant_tables (hotel_id, table_number, label)
        VALUES (p_hotel_id, p_table_number, 'Table ' || p_table_number)
        RETURNING * INTO v_table;
      EXCEPTION WHEN unique_violation THEN
        SELECT * INTO v_table
        FROM public.restaurant_tables
        WHERE hotel_id = p_hotel_id AND table_number = p_table_number
        FOR UPDATE;
      END;
    END IF;

    IF v_table.current_session_id IS NOT NULL THEN
      SELECT * INTO v_session
      FROM public.table_sessions
      WHERE id = v_table.current_session_id
      FOR UPDATE;
      IF NOT FOUND OR v_session.status IN ('closed', 'cancelled') THEN
        v_session.id := NULL;
      END IF;
    END IF;
  ELSE
    SELECT * INTO v_session
    FROM public.table_sessions
    WHERE hotel_id = p_hotel_id
      AND table_number = p_table_number
      AND status NOT IN ('closed', 'cancelled')
    ORDER BY start_time DESC
    LIMIT 1
    FOR UPDATE;
  END IF;

  IF p_expected_session_id IS NOT NULL AND (v_session.id IS NULL OR v_session.id <> p_expected_session_id) THEN
    IF v_claim.submission_id IS NOT NULL THEN
      DELETE FROM public.order_submissions WHERE id = v_claim.submission_id;
    END IF;
    RETURN QUERY SELECT
      'session_closed'::TEXT,
      403,
      jsonb_build_object('error', 'session_closed', 'message', 'Your session has closed. Please scan the QR code again.'),
      NULL::JSONB,
      NULL::JSONB;
    RETURN;
  END IF;

  IF v_session.id IS NOT NULL AND v_session.status IN ('checkout_initiated', 'bill_printed') THEN
    SELECT COALESCE(jsonb_agg(to_jsonb(si) ORDER BY si.added_at ASC), '[]'::JSONB)
    INTO v_items_json
    FROM public.session_items si
    WHERE si.session_id = v_session.id;

    IF v_claim.submission_id IS NOT NULL THEN
      DELETE FROM public.order_submissions WHERE id = v_claim.submission_id;
    END IF;
    RETURN QUERY SELECT
      'checkout_locked'::TEXT,
      423,
      jsonb_build_object('error', 'Your bill is being prepared. No new items can be added.'),
      to_jsonb(v_session),
      v_items_json;
    RETURN;
  END IF;

  IF v_session.id IS NULL THEN
    SELECT * INTO v_session
    FROM public.table_sessions
    WHERE hotel_id = p_hotel_id
      AND table_number = p_table_number
      AND status = 'open'
    ORDER BY start_time DESC
    LIMIT 1
    FOR UPDATE;
  END IF;

  IF v_session.id IS NULL THEN
    IF v_is_virtual THEN
      v_assigned_order_num := public.generate_daily_order_number(p_hotel_id);
    END IF;

    BEGIN
      INSERT INTO public.table_sessions (
        hotel_id,
        table_id,
        table_number,
        status,
        order_type,
        order_number,
        customer_count,
        subtotal,
        tax_amount,
        total,
        discount_amount,
        customer_name,
        customer_phone,
        customer_phone_hash,
        discount_percent
      )
      VALUES (
        p_hotel_id,
        CASE WHEN v_is_virtual THEN NULL ELSE v_table.id END,
        p_table_number,
        'open',
        CASE WHEN v_is_virtual THEN 'takeaway' ELSE 'dine_in' END,
        v_assigned_order_num,
        1,
        0,
        0,
        0,
        0,
        NULLIF(p_customer_name, ''),
        NULLIF(p_customer_phone, ''),
        NULLIF(p_customer_phone_hash, ''),
        COALESCE(p_loyalty_discount_percent, 0)
      )
      RETURNING * INTO v_session;
      v_created := true;
    EXCEPTION WHEN unique_violation THEN
      SELECT * INTO v_session
      FROM public.table_sessions
      WHERE hotel_id = p_hotel_id
        AND table_number = p_table_number
        AND status = 'open'
      LIMIT 1
      FOR UPDATE;

      IF NOT FOUND OR v_session.id IS NULL THEN
        IF v_claim.submission_id IS NOT NULL THEN
          DELETE FROM public.order_submissions WHERE id = v_claim.submission_id;
        END IF;
        RETURN QUERY SELECT
          'retry_conflict'::TEXT,
          409,
          jsonb_build_object('error', 'concurrent_session_conflict', 'message', 'Your table session changed while submitting. Please retry.'),
          NULL::JSONB,
          NULL::JSONB;
        RETURN;
      END IF;
    END;

    IF v_created AND NOT v_is_virtual AND v_table.id IS NOT NULL THEN
      UPDATE public.restaurant_tables
      SET current_session_id = v_session.id
      WHERE id = v_table.id;
    END IF;
  END IF;

  IF NOT v_created THEN
    v_effective_discount := CASE
      WHEN COALESCE(v_session.discount_percent, 0) = 0 AND COALESCE(p_loyalty_discount_percent, 0) > 0
        THEN p_loyalty_discount_percent
      ELSE COALESCE(v_session.discount_percent, 0)
    END;

    UPDATE public.table_sessions
    SET
      customer_count = COALESCE(customer_count, 0) + 1,
      customer_name = COALESCE(NULLIF(customer_name, ''), NULLIF(p_customer_name, '')),
      customer_phone = COALESCE(NULLIF(customer_phone, ''), NULLIF(p_customer_phone, '')),
      customer_phone_hash = COALESCE(NULLIF(customer_phone_hash, ''), NULLIF(p_customer_phone_hash, '')),
      discount_percent = v_effective_discount
    WHERE id = v_session.id
    RETURNING * INTO v_session;
  END IF;

  IF v_session.status NOT IN ('open', 'draft') THEN
    IF v_claim.submission_id IS NOT NULL THEN
      DELETE FROM public.order_submissions WHERE id = v_claim.submission_id;
    END IF;
    RETURN QUERY SELECT 'session_not_open'::TEXT, 423, jsonb_build_object('error', 'Your session has closed. Please scan the QR code again.'), NULL::JSONB, NULL::JSONB;
    RETURN;
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_menu_item_id := NULLIF(COALESCE(v_item->>'menu_item_id', ''), '')::UUID;
    v_name := COALESCE(v_item->>'name', '');
    v_price := (v_item->>'price')::NUMERIC;
    v_qty := (v_item->>'quantity')::INTEGER;
    v_existing_item_id := NULL;

    IF v_menu_item_id IS NOT NULL THEN
      SELECT id, quantity, added_at
      INTO v_existing_item_id, v_existing_qty, v_existing_added_at
      FROM public.session_items
      WHERE session_id = v_session.id
        AND menu_item_id = v_menu_item_id
        AND status IN ('pending', 'preparing')
      ORDER BY added_at DESC
      LIMIT 1
      FOR UPDATE;

      IF v_existing_item_id IS NOT NULL AND v_existing_added_at >= (v_now - INTERVAL '60 seconds') THEN
        UPDATE public.session_items
        SET
          quantity = LEAST(999, v_existing_qty + v_qty),
          added_at = v_now
        WHERE id = v_existing_item_id;
      ELSE
        v_existing_item_id := NULL;
      END IF;
    END IF;

    IF v_existing_item_id IS NULL THEN
      INSERT INTO public.session_items (session_id, menu_item_id, name, price, quantity)
      VALUES (v_session.id, v_menu_item_id, v_name, v_price, v_qty);
    END IF;
  END LOOP;

  SELECT COALESCE(SUM(price * quantity), 0)
  INTO v_subtotal
  FROM public.session_items
  WHERE session_id = v_session.id;

  v_discount_percent := COALESCE(v_session.discount_percent, 0);
  v_coupon_code := v_session.coupon_code;

  IF v_coupon_code IS NOT NULL THEN
    SELECT min_bill, is_active
    INTO v_coupon_min_bill, v_coupon_active
    FROM public.coupons
    WHERE hotel_id = p_hotel_id AND code = v_coupon_code
    LIMIT 1;

    IF NOT FOUND OR v_coupon_active IS DISTINCT FROM true OR v_subtotal < COALESCE(v_coupon_min_bill, 0) THEN
      v_coupon_code := NULL;
      v_discount_percent := 0;
    END IF;
  END IF;

  v_discount_amount := ROUND((v_subtotal * (v_discount_percent / 100.0))::NUMERIC, 2);
  v_taxable := GREATEST(0, v_subtotal - v_discount_amount);
  v_tax_amount := ROUND((v_taxable * (COALESCE(v_hotel.tax_rate, 5) / 100.0))::NUMERIC, 2);
  v_total := ROUND((v_taxable + v_tax_amount)::NUMERIC, 2);

  UPDATE public.table_sessions
  SET
    subtotal = v_subtotal,
    coupon_code = v_coupon_code,
    discount_percent = v_discount_percent,
    discount_amount = v_discount_amount,
    tax_amount = v_tax_amount,
    total = v_total
  WHERE id = v_session.id
  RETURNING * INTO v_session;

  SELECT COALESCE(jsonb_agg(to_jsonb(si) ORDER BY si.added_at ASC), '[]'::JSONB)
  INTO v_items_json
  FROM public.session_items si
  WHERE si.session_id = v_session.id;

  v_session_json := to_jsonb(v_session);

  IF v_claim.submission_id IS NOT NULL THEN
    UPDATE public.order_submissions
    SET
      session_id = v_session.id,
      status = 'completed',
      response_status = 200,
      updated_at = clock_timestamp()
    WHERE id = v_claim.submission_id;
  END IF;

  RETURN QUERY SELECT 'created'::TEXT, 200, jsonb_build_object('created', true), v_session_json, v_items_json;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_dine_order_idempotent(UUID, INTEGER, UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_dine_order_idempotent(UUID, INTEGER, UUID, TEXT, TEXT, TEXT, NUMERIC, JSONB, TEXT, TEXT, INTEGER) TO service_role;

-- 5. Transactional quick-service order submit + idempotency completion
CREATE OR REPLACE FUNCTION public.submit_quick_service_order_idempotent(
  p_hotel_id UUID,
  p_order_type TEXT,
  p_payment_method TEXT,
  p_customer_name TEXT,
  p_customer_phone TEXT,
  p_customer_phone_hash TEXT,
  p_items JSONB,
  p_idempotency_key TEXT,
  p_request_hash TEXT,
  p_stale_seconds INTEGER DEFAULT 60
)
RETURNS TABLE (
  outcome TEXT,
  http_status INTEGER,
  payload JSONB,
  session_row JSONB,
  items_rows JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_claim RECORD;
  v_now TIMESTAMPTZ := clock_timestamp();
  v_hotel public.hotels%ROWTYPE;
  v_session public.table_sessions%ROWTYPE;
  v_item JSONB;
  v_subtotal NUMERIC;
  v_tax_amount NUMERIC;
  v_total NUMERIC;
  v_items_json JSONB;
  v_session_json JSONB;
BEGIN
  SELECT * INTO v_claim
  FROM public._claim_order_idempotency(
    p_hotel_id, 'quick_service', p_idempotency_key, p_request_hash, p_stale_seconds
  );

  IF v_claim.action = 'hash_mismatch' THEN
    RETURN QUERY SELECT
      'hash_mismatch'::TEXT,
      409,
      jsonb_build_object('error', 'Idempotency key reused with a different order.'),
      NULL::JSONB,
      NULL::JSONB;
    RETURN;
  END IF;

  IF v_claim.action = 'in_progress' THEN
    RETURN QUERY SELECT
      'in_progress'::TEXT,
      409,
      jsonb_build_object('error', 'Order is currently being processed. Please wait.'),
      NULL::JSONB,
      NULL::JSONB;
    RETURN;
  END IF;

  IF v_claim.action = 'replayed' THEN
    IF v_claim.session_id IS NOT NULL THEN
      SELECT * INTO v_session
      FROM public.table_sessions
      WHERE id = v_claim.session_id AND hotel_id = p_hotel_id;

      IF FOUND THEN
        SELECT COALESCE(jsonb_agg(to_jsonb(si) ORDER BY si.added_at ASC), '[]'::JSONB)
        INTO v_items_json
        FROM public.session_items si
        WHERE si.session_id = v_session.id;

        RETURN QUERY SELECT
          'replayed'::TEXT,
          COALESCE(v_claim.response_status, 200),
          jsonb_build_object('replayed', true),
          to_jsonb(v_session),
          v_items_json;
        RETURN;
      END IF;
    END IF;

    RETURN QUERY SELECT
      'replayed_missing'::TEXT,
      404,
      jsonb_build_object('error', 'Order session not found'),
      NULL::JSONB,
      NULL::JSONB;
    RETURN;
  END IF;

  SELECT * INTO v_hotel FROM public.hotels WHERE id = p_hotel_id;
  IF NOT FOUND THEN
    IF v_claim.submission_id IS NOT NULL THEN
      DELETE FROM public.order_submissions WHERE id = v_claim.submission_id;
    END IF;
    RETURN QUERY SELECT 'hotel_not_found'::TEXT, 404, jsonb_build_object('error', 'Restaurant not found'), NULL::JSONB, NULL::JSONB;
    RETURN;
  END IF;

  IF v_hotel.status IN ('paused', 'suspended') THEN
    IF v_claim.submission_id IS NOT NULL THEN
      DELETE FROM public.order_submissions WHERE id = v_claim.submission_id;
    END IF;
    RETURN QUERY SELECT 'paused'::TEXT, 403, jsonb_build_object('error', 'Restaurant is currently not accepting orders'), NULL::JSONB, NULL::JSONB;
    RETURN;
  END IF;

  INSERT INTO public.table_sessions (
    hotel_id,
    status,
    payment_method,
    start_time,
    customer_count,
    subtotal,
    tax_amount,
    total,
    discount_amount,
    order_type,
    customer_name,
    customer_phone,
    customer_phone_hash
  )
  VALUES (
    p_hotel_id,
    'payment_pending',
    p_payment_method,
    v_now,
    1,
    0,
    0,
    0,
    0,
    CASE WHEN p_order_type = 'takeaway' THEN 'takeaway' ELSE 'direct' END,
    NULLIF(p_customer_name, ''),
    NULLIF(p_customer_phone, ''),
    NULLIF(p_customer_phone_hash, '')
  )
  RETURNING * INTO v_session;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    INSERT INTO public.session_items (session_id, menu_item_id, name, price, quantity)
    VALUES (
      v_session.id,
      NULLIF(COALESCE(v_item->>'menu_item_id', ''), '')::UUID,
      COALESCE(v_item->>'name', ''),
      (v_item->>'price')::NUMERIC,
      (v_item->>'quantity')::INTEGER
    );
  END LOOP;

  SELECT COALESCE(SUM(price * quantity), 0)
  INTO v_subtotal
  FROM public.session_items
  WHERE session_id = v_session.id;

  v_tax_amount := ROUND((v_subtotal * (COALESCE(v_hotel.tax_rate, 5) / 100.0))::NUMERIC, 2);
  v_total := ROUND((v_subtotal + v_tax_amount)::NUMERIC, 2);

  UPDATE public.table_sessions
  SET
    subtotal = v_subtotal,
    tax_amount = v_tax_amount,
    total = v_total
  WHERE id = v_session.id
  RETURNING * INTO v_session;

  SELECT COALESCE(jsonb_agg(to_jsonb(si) ORDER BY si.added_at ASC), '[]'::JSONB)
  INTO v_items_json
  FROM public.session_items si
  WHERE si.session_id = v_session.id;

  v_session_json := to_jsonb(v_session);

  IF v_claim.submission_id IS NOT NULL THEN
    UPDATE public.order_submissions
    SET
      session_id = v_session.id,
      status = 'completed',
      response_status = 200,
      updated_at = clock_timestamp()
    WHERE id = v_claim.submission_id;
  END IF;

  RETURN QUERY SELECT 'created'::TEXT, 200, jsonb_build_object('created', true), v_session_json, v_items_json;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_quick_service_order_idempotent(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_quick_service_order_idempotent(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, INTEGER) TO service_role;

-- 6. Transactional staff add-items submit + idempotency completion
CREATE OR REPLACE FUNCTION public.submit_staff_order_idempotent(
  p_hotel_id UUID,
  p_session_id UUID,
  p_items JSONB,
  p_idempotency_key TEXT,
  p_request_hash TEXT,
  p_stale_seconds INTEGER DEFAULT 60
)
RETURNS TABLE (
  outcome TEXT,
  http_status INTEGER,
  payload JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_claim RECORD;
  v_hotel public.hotels%ROWTYPE;
  v_session public.table_sessions%ROWTYPE;
  v_item JSONB;
  v_subtotal NUMERIC;
  v_coupon_min_bill NUMERIC;
  v_coupon_active BOOLEAN;
  v_coupon_code TEXT;
  v_discount_percent NUMERIC;
  v_discount_amount NUMERIC;
  v_taxable NUMERIC;
  v_tax_amount NUMERIC;
  v_total NUMERIC;
BEGIN
  SELECT * INTO v_claim
  FROM public._claim_order_idempotency(
    p_hotel_id, 'staff', p_idempotency_key, p_request_hash, p_stale_seconds
  );

  IF v_claim.action = 'hash_mismatch' THEN
    RETURN QUERY SELECT
      'hash_mismatch'::TEXT,
      409,
      jsonb_build_object('error', 'Idempotency key reused with a different order.');
    RETURN;
  END IF;

  IF v_claim.action = 'in_progress' THEN
    RETURN QUERY SELECT
      'in_progress'::TEXT,
      409,
      jsonb_build_object('error', 'Order is currently being processed. Please wait.');
    RETURN;
  END IF;

  IF v_claim.action = 'replayed' THEN
    RETURN QUERY SELECT
      'replayed'::TEXT,
      COALESCE(v_claim.response_status, 200),
      jsonb_build_object('success', true);
    RETURN;
  END IF;

  SELECT * INTO v_hotel FROM public.hotels WHERE id = p_hotel_id;

  SELECT * INTO v_session
  FROM public.table_sessions
  WHERE id = p_session_id AND hotel_id = p_hotel_id
  FOR UPDATE;

  IF NOT FOUND OR v_session.status IN ('closed', 'cancelled') THEN
    IF v_claim.submission_id IS NOT NULL THEN
      DELETE FROM public.order_submissions WHERE id = v_claim.submission_id;
    END IF;
    RETURN QUERY SELECT 'session_not_found'::TEXT, 404, jsonb_build_object('error', 'Active session not found');
    RETURN;
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    INSERT INTO public.session_items (session_id, menu_item_id, name, price, quantity, status)
    VALUES (
      p_session_id,
      NULLIF(COALESCE(v_item->>'menu_item_id', ''), '')::UUID,
      COALESCE(v_item->>'name', ''),
      (v_item->>'price')::NUMERIC,
      GREATEST(1, COALESCE((v_item->>'quantity')::INTEGER, 1)),
      'preparing'
    );
  END LOOP;

  SELECT COALESCE(SUM(price * quantity), 0)
  INTO v_subtotal
  FROM public.session_items
  WHERE session_id = p_session_id;

  v_discount_percent := COALESCE(v_session.discount_percent, 0);
  v_coupon_code := v_session.coupon_code;

  IF v_coupon_code IS NOT NULL THEN
    SELECT min_bill, is_active
    INTO v_coupon_min_bill, v_coupon_active
    FROM public.coupons
    WHERE hotel_id = p_hotel_id AND code = v_coupon_code
    LIMIT 1;

    IF NOT FOUND OR v_coupon_active IS DISTINCT FROM true OR v_subtotal < COALESCE(v_coupon_min_bill, 0) THEN
      v_coupon_code := NULL;
      v_discount_percent := 0;
    END IF;
  END IF;

  v_discount_amount := ROUND((v_subtotal * (v_discount_percent / 100.0))::NUMERIC, 2);
  v_taxable := GREATEST(0, v_subtotal - v_discount_amount);
  v_tax_amount := ROUND((v_taxable * (COALESCE(v_hotel.tax_rate, 5) / 100.0))::NUMERIC, 2);
  v_total := ROUND((v_taxable + v_tax_amount)::NUMERIC, 2);

  UPDATE public.table_sessions
  SET
    status = CASE WHEN status = 'payment_pending' THEN 'open' ELSE status END,
    subtotal = v_subtotal,
    coupon_code = v_coupon_code,
    discount_percent = v_discount_percent,
    discount_amount = v_discount_amount,
    tax_amount = v_tax_amount,
    total = v_total
  WHERE id = p_session_id;

  IF v_claim.submission_id IS NOT NULL THEN
    UPDATE public.order_submissions
    SET
      session_id = p_session_id,
      status = 'completed',
      response_status = 200,
      updated_at = clock_timestamp()
    WHERE id = v_claim.submission_id;
  END IF;

  RETURN QUERY SELECT 'created'::TEXT, 200, jsonb_build_object('success', true);
END;
$$;

REVOKE ALL ON FUNCTION public.submit_staff_order_idempotent(UUID, UUID, JSONB, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_staff_order_idempotent(UUID, UUID, JSONB, TEXT, TEXT, INTEGER) TO service_role;

COMMIT;
