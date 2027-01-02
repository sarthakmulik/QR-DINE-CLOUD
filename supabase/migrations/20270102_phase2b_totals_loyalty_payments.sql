BEGIN;

-- 1. Optimistic version + once-per-session loyalty claim timestamp on table_sessions
ALTER TABLE public.table_sessions
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS loyalty_processed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_table_sessions_loyalty_processed
  ON public.table_sessions (hotel_id, id)
  WHERE loyalty_processed_at IS NULL;

-- Bump table_sessions.version on EVERY update (webhooks, kitchen, staff, force-close, coupons, etc.)
CREATE OR REPLACE FUNCTION public.bump_table_sessions_version_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.version := COALESCE(OLD.version, 1) + 1;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_table_sessions_bump_version ON public.table_sessions;
CREATE TRIGGER trg_table_sessions_bump_version
  BEFORE UPDATE ON public.table_sessions
  FOR EACH ROW
  EXECUTE FUNCTION public.bump_table_sessions_version_fn();

REVOKE ALL ON FUNCTION public.bump_table_sessions_version_fn() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bump_table_sessions_version_fn() TO service_role;

-- 2. Campaign double-send idempotency key on whatsapp_promotions
ALTER TABLE public.whatsapp_promotions
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_promotions_unique_idempotency
  ON public.whatsapp_promotions (hotel_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 3. Atomic order-number assignment (locks session row first; never burns daily sequence when already set)
CREATE OR REPLACE FUNCTION public.assign_session_order_number_atomic(
  p_session_id UUID
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session public.table_sessions%ROWTYPE;
  v_num INTEGER;
BEGIN
  SELECT * INTO v_session
  FROM public.table_sessions
  WHERE id = p_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SESSION_NOT_FOUND';
  END IF;

  IF v_session.order_number IS NOT NULL THEN
    RETURN v_session.order_number;
  END IF;

  v_num := public.generate_daily_order_number(v_session.hotel_id);

  UPDATE public.table_sessions
  SET order_number = v_num
  WHERE id = p_session_id;

  RETURN v_num;
END;
$$;

REVOKE ALL ON FUNCTION public.assign_session_order_number_atomic(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assign_session_order_number_atomic(UUID) TO service_role;

-- 4. Update submit_dine_order_idempotent: count customer_count once per session (1) & assign order number after winning insert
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
        discount_percent,
        version
      )
      VALUES (
        p_hotel_id,
        CASE WHEN v_is_virtual THEN NULL ELSE v_table.id END,
        p_table_number,
        'open',
        CASE WHEN v_is_virtual THEN 'takeaway' ELSE 'dine_in' END,
        NULL,
        1,
        0,
        0,
        0,
        0,
        NULLIF(p_customer_name, ''),
        NULLIF(p_customer_phone, ''),
        NULLIF(p_customer_phone_hash, ''),
        COALESCE(p_loyalty_discount_percent, 0),
        1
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

    IF v_created AND v_is_virtual THEN
      PERFORM public.assign_session_order_number_atomic(v_session.id);
      SELECT * INTO v_session FROM public.table_sessions WHERE id = v_session.id;
    END IF;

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

    -- Count each session strictly once (do not increment customer_count on repeat orders)
    UPDATE public.table_sessions
    SET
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

-- 5. Atomic coupon apply/clear + totals calculation under row lock (trigger bumps version)
CREATE OR REPLACE FUNCTION public.apply_session_coupon_atomic(
  p_session_id UUID,
  p_hotel_id UUID,
  p_coupon_code TEXT
)
RETURNS TABLE (
  outcome TEXT,
  http_status INTEGER,
  error_message TEXT,
  session_row JSONB,
  items_rows JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session public.table_sessions%ROWTYPE;
  v_hotel public.hotels%ROWTYPE;
  v_clean_code TEXT := NULLIF(UPPER(BTRIM(COALESCE(p_coupon_code, ''))), '');
  v_discount_percent NUMERIC := 0;
  v_coupon_min_bill NUMERIC;
  v_subtotal NUMERIC;
  v_discount_amount NUMERIC;
  v_taxable NUMERIC;
  v_tax_amount NUMERIC;
  v_total NUMERIC;
  v_items_json JSONB;
BEGIN
  SELECT * INTO v_session
  FROM public.table_sessions
  WHERE id = p_session_id AND hotel_id = p_hotel_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::TEXT, 404, 'Session not found'::TEXT, NULL::JSONB, NULL::JSONB;
    RETURN;
  END IF;

  IF v_session.status = 'closed' THEN
    RETURN QUERY SELECT 'closed'::TEXT, 400, 'Session is already closed'::TEXT, NULL::JSONB, NULL::JSONB;
    RETURN;
  END IF;

  IF v_session.verified_payment_id IS NOT NULL OR COALESCE(v_session.paid_amount_paise, 0) > 0 THEN
    RETURN QUERY SELECT 'already_paid'::TEXT, 409, 'Cannot change coupon after online payment has been recorded.'::TEXT, NULL::JSONB, NULL::JSONB;
    RETURN;
  END IF;

  SELECT * INTO v_hotel FROM public.hotels WHERE id = p_hotel_id;

  SELECT COALESCE(SUM(price * quantity), 0)
  INTO v_subtotal
  FROM public.session_items
  WHERE session_id = p_session_id;

  IF v_clean_code IS NOT NULL THEN
    SELECT discount_percent, min_bill
    INTO v_discount_percent, v_coupon_min_bill
    FROM public.coupons
    WHERE hotel_id = p_hotel_id
      AND code = v_clean_code
      AND is_active = true
    LIMIT 1;

    IF NOT FOUND THEN
      RETURN QUERY SELECT 'invalid_coupon'::TEXT, 400, 'Invalid or inactive coupon code.'::TEXT, NULL::JSONB, NULL::JSONB;
      RETURN;
    END IF;

    IF v_subtotal < COALESCE(v_coupon_min_bill, 0) THEN
      RETURN QUERY SELECT 'min_bill_not_met'::TEXT, 400, ('Coupon requires a minimum order value of ₹' || v_coupon_min_bill::TEXT || '.')::TEXT, NULL::JSONB, NULL::JSONB;
      RETURN;
    END IF;
  ELSE
    v_discount_percent := 0;
  END IF;

  v_discount_amount := ROUND((v_subtotal * (COALESCE(v_discount_percent, 0) / 100.0))::NUMERIC, 2);
  v_taxable := GREATEST(0, v_subtotal - v_discount_amount);
  v_tax_amount := ROUND((v_taxable * (COALESCE(v_hotel.tax_rate, 5) / 100.0))::NUMERIC, 2);
  v_total := ROUND((v_taxable + v_tax_amount)::NUMERIC, 2);

  UPDATE public.table_sessions
  SET
    subtotal = v_subtotal,
    coupon_code = v_clean_code,
    discount_percent = COALESCE(v_discount_percent, 0),
    discount_amount = v_discount_amount,
    tax_amount = v_tax_amount,
    total = v_total
  WHERE id = p_session_id
  RETURNING * INTO v_session;

  SELECT COALESCE(jsonb_agg(to_jsonb(si) ORDER BY si.added_at ASC), '[]'::JSONB)
  INTO v_items_json
  FROM public.session_items si
  WHERE si.session_id = p_session_id;

  RETURN QUERY SELECT 'ok'::TEXT, 200, NULL::TEXT, to_jsonb(v_session), v_items_json;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_session_coupon_atomic(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_session_coupon_atomic(UUID, UUID, TEXT) TO service_role;

-- 6. Atomic loyalty checkout credit (counted strictly once per session; preserves existing name and opt-in columns)
CREATE OR REPLACE FUNCTION public.process_loyalty_checkout_atomic(
  p_session_id UUID,
  p_hotel_id UUID,
  p_phone TEXT,
  p_phone_enc TEXT,
  p_phone_hash TEXT,
  p_phone_last4 TEXT,
  p_discount_applied NUMERIC,
  p_total_spent NUMERIC,
  p_current_month TEXT DEFAULT NULL
)
RETURNS TABLE (claimed BOOLEAN, updated BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_claimed_session UUID;
  v_tombstoned BOOLEAN;
  v_month TEXT := COALESCE(NULLIF(p_current_month, ''), to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM'));
  v_spent NUMERIC := GREATEST(0, COALESCE(p_total_spent, 0));
  v_legacy public.customers%ROWTYPE;
  v_next_monthly INTEGER;
  v_next_cycle INTEGER;
BEGIN
  IF p_session_id IS NULL OR p_hotel_id IS NULL OR NULLIF(p_phone_hash, '') IS NULL THEN
    RETURN QUERY SELECT false, false;
    RETURN;
  END IF;

  UPDATE public.table_sessions
  SET loyalty_processed_at = clock_timestamp()
  WHERE id = p_session_id
    AND hotel_id = p_hotel_id
    AND loyalty_processed_at IS NULL
  RETURNING id INTO v_claimed_session;

  IF v_claimed_session IS NULL THEN
    RETURN QUERY SELECT false, false;
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.customer_opt_out_tombstones t
    WHERE t.phone_hash = p_phone_hash
      AND (t.scope = 'global_erasure' OR (t.scope = 'hotel' AND t.hotel_id = p_hotel_id))
  ) INTO v_tombstoned;

  IF v_tombstoned THEN
    RETURN QUERY SELECT true, false;
    RETURN;
  END IF;

  SELECT * INTO v_legacy
  FROM public.customers
  WHERE hotel_id = p_hotel_id
    AND deleted_at IS NULL
    AND phone_hash IS NULL
    AND phone = p_phone
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    v_next_monthly := CASE
      WHEN v_legacy.current_month = v_month THEN COALESCE(v_legacy.monthly_visits, 0)
      ELSE 0
    END + 1;
    v_next_cycle := COALESCE(v_legacy.cycle_visits, 0) + 1;

    IF p_discount_applied = 20 AND v_next_monthly >= 10 THEN
      v_next_monthly := 0;
    ELSIF p_discount_applied = 5 THEN
      v_next_cycle := 0;
    END IF;

    UPDATE public.customers
    SET
      phone = p_phone,
      phone_enc = p_phone_enc,
      phone_hash = p_phone_hash,
      phone_last4 = p_phone_last4,
      cycle_visits = v_next_cycle,
      monthly_visits = v_next_monthly,
      current_month = v_month,
      total_visits = COALESCE(total_visits, 0) + 1,
      total_spent = COALESCE(total_spent, 0) + v_spent,
      last_visit_date = clock_timestamp()
    WHERE id = v_legacy.id;

    RETURN QUERY SELECT true, true;
    RETURN;
  END IF;

  INSERT INTO public.customers (
    hotel_id,
    phone,
    phone_enc,
    phone_hash,
    phone_last4,
    name,
    cycle_visits,
    monthly_visits,
    current_month,
    total_visits,
    total_spent,
    last_visit_date
  )
  VALUES (
    p_hotel_id,
    p_phone,
    p_phone_enc,
    p_phone_hash,
    p_phone_last4,
    NULL,
    CASE WHEN p_discount_applied = 5 THEN 0 ELSE 1 END,
    1,
    v_month,
    1,
    v_spent,
    clock_timestamp()
  )
  ON CONFLICT (hotel_id, phone_hash) WHERE deleted_at IS NULL AND phone_hash IS NOT NULL
  DO UPDATE SET
    phone = EXCLUDED.phone,
    phone_enc = EXCLUDED.phone_enc,
    phone_hash = EXCLUDED.phone_hash,
    phone_last4 = EXCLUDED.phone_last4,
    cycle_visits = CASE
      WHEN p_discount_applied = 5 THEN 0
      ELSE COALESCE(public.customers.cycle_visits, 0) + 1
    END,
    monthly_visits = CASE
      WHEN p_discount_applied = 20 AND (
        (CASE WHEN public.customers.current_month = v_month THEN COALESCE(public.customers.monthly_visits, 0) ELSE 0 END) + 1
      ) >= 10 THEN 0
      ELSE (CASE WHEN public.customers.current_month = v_month THEN COALESCE(public.customers.monthly_visits, 0) ELSE 0 END) + 1
    END,
    current_month = v_month,
    total_visits = COALESCE(public.customers.total_visits, 0) + 1,
    total_spent = COALESCE(public.customers.total_spent, 0) + v_spent,
    last_visit_date = clock_timestamp();

  RETURN QUERY SELECT true, true;
END;
$$;

REVOKE ALL ON FUNCTION public.process_loyalty_checkout_atomic(UUID, UUID, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_loyalty_checkout_atomic(UUID, UUID, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, TEXT) TO service_role;

COMMIT;
