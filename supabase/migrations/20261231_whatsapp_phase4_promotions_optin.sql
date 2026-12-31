BEGIN;

-- 1. Feature flags (strictly OFF by default)
ALTER TABLE public.platform_settings
  ADD COLUMN IF NOT EXISTS whatsapp_promotions_feature_enabled BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE public.hotels
  ADD COLUMN IF NOT EXISTS whatsapp_promotions_enabled BOOLEAN NOT NULL DEFAULT false;

-- 2. Ensure customers table exists and back up ALL existing rows BEFORE touching phones or adding columns
CREATE TABLE IF NOT EXISTS public.customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
  phone VARCHAR(20) NOT NULL,
  name VARCHAR(255),
  cycle_visits INT DEFAULT 0,
  monthly_visits INT DEFAULT 0,
  current_month VARCHAR(7),
  total_visits INT DEFAULT 0,
  total_spent DECIMAL(10,2) DEFAULT 0.00,
  last_visit_date TIMESTAMPTZ DEFAULT NOW(),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (hotel_id, phone)
);

CREATE TABLE IF NOT EXISTS public.customers_pre_phase4_backup (
  LIKE public.customers INCLUDING DEFAULTS,
  backed_up_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.customers_pre_phase4_backup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customers_pre_phase4_backup FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customers_pre_phase4_backup TO service_role;

INSERT INTO public.customers_pre_phase4_backup
SELECT c.*, NOW()
FROM public.customers AS c
WHERE NOT EXISTS (SELECT 1 FROM public.customers_pre_phase4_backup);

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS whatsapp_opt_in BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS whatsapp_opt_in_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS whatsapp_opt_in_source TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_opt_out BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS whatsapp_opt_out_at TIMESTAMPTZ;

ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customers FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customers TO service_role;

-- 3. Canonical E.164 normalization helper (matches TypeScript normalizePhone identically, including leading 0)
CREATE OR REPLACE FUNCTION public.normalize_phone_e164(p_raw TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cleaned TEXT;
  v_has_plus BOOLEAN;
  v_digits TEXT;
BEGIN
  v_cleaned := regexp_replace(COALESCE(p_raw, ''), '[^0-9+]', '', 'g');
  v_has_plus := (LEFT(v_cleaned, 1) = '+');

  IF v_has_plus THEN
    v_digits := regexp_replace(SUBSTRING(v_cleaned FROM 2), '[^0-9]', '', 'g');
  ELSE
    v_digits := regexp_replace(regexp_replace(v_cleaned, '[^0-9]', '', 'g'), '^0+', '');
  END IF;

  IF length(v_digits) < 10 OR length(v_digits) > 15 THEN
    RETURN NULL;
  END IF;

  IF NOT v_has_plus AND length(v_digits) = 10 THEN
    RETURN '+91' || v_digits;
  END IF;

  RETURN '+' || v_digits;
END;
$$;

REVOKE ALL ON FUNCTION public.normalize_phone_e164(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.normalize_phone_e164(TEXT) TO service_role;

-- Safely merge colliding format duplicates before normalizing customers.phone
DO $$
DECLARE
  grp RECORD;
  v_keep_id UUID;
BEGIN
  FOR grp IN
    SELECT
      hotel_id,
      public.normalize_phone_e164(phone) AS norm_phone
    FROM public.customers
    WHERE public.normalize_phone_e164(phone) IS NOT NULL
    GROUP BY hotel_id, public.normalize_phone_e164(phone)
    HAVING COUNT(*) > 1
  LOOP
    SELECT id INTO v_keep_id
    FROM public.customers
    WHERE hotel_id = grp.hotel_id
      AND public.normalize_phone_e164(phone) = grp.norm_phone
    ORDER BY (phone = grp.norm_phone) DESC, last_visit_date DESC NULLS LAST, created_at ASC, id ASC
    LIMIT 1;

    UPDATE public.customers k
    SET
      name = COALESCE(k.name, agg.any_name),
      cycle_visits = agg.max_cycle,
      monthly_visits = agg.max_monthly,
      total_visits = agg.sum_visits,
      total_spent = agg.sum_spent,
      last_visit_date = COALESCE(agg.max_visit, k.last_visit_date),
      whatsapp_opt_out = agg.any_opt_out,
      whatsapp_opt_out_at = CASE WHEN agg.any_opt_out THEN COALESCE(k.whatsapp_opt_out_at, agg.max_opt_out_at, NOW()) ELSE NULL END,
      whatsapp_opt_in = (agg.any_opt_in AND NOT agg.any_opt_out),
      whatsapp_opt_in_at = CASE WHEN (agg.any_opt_in AND NOT agg.any_opt_out) THEN COALESCE(k.whatsapp_opt_in_at, agg.max_opt_in_at) ELSE NULL END
    FROM (
      SELECT
        MAX(name) AS any_name,
        MAX(COALESCE(cycle_visits, 0)) AS max_cycle,
        MAX(COALESCE(monthly_visits, 0)) AS max_monthly,
        SUM(COALESCE(total_visits, 0)) AS sum_visits,
        SUM(COALESCE(total_spent, 0)) AS sum_spent,
        MAX(last_visit_date) AS max_visit,
        BOOL_OR(whatsapp_opt_out) AS any_opt_out,
        MAX(whatsapp_opt_out_at) AS max_opt_out_at,
        BOOL_OR(whatsapp_opt_in) AS any_opt_in,
        MAX(whatsapp_opt_in_at) AS max_opt_in_at
      FROM public.customers
      WHERE hotel_id = grp.hotel_id
        AND public.normalize_phone_e164(phone) = grp.norm_phone
    ) agg
    WHERE k.id = v_keep_id;

    DELETE FROM public.customers
    WHERE hotel_id = grp.hotel_id
      AND public.normalize_phone_e164(phone) = grp.norm_phone
      AND id <> v_keep_id;
  END LOOP;

  UPDATE public.customers
  SET phone = public.normalize_phone_e164(phone)
  WHERE public.normalize_phone_e164(phone) IS NOT NULL
    AND phone IS DISTINCT FROM public.normalize_phone_e164(phone);
END $$;

CREATE INDEX IF NOT EXISTS idx_customers_promo_eligible
  ON public.customers (hotel_id, whatsapp_opt_in, whatsapp_opt_out)
  WHERE whatsapp_opt_in = true AND whatsapp_opt_out = false;

-- 4. Opaque random-ID unsubscribe tokens (phone numbers NEVER appear in URLs)
CREATE TABLE IF NOT EXISTS public.whatsapp_unsubscribe_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token TEXT NOT NULL UNIQUE,
  hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
  hotel_name_snapshot TEXT NOT NULL,
  normalized_phone TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  UNIQUE (hotel_id, normalized_phone)
);

-- 5. Promotional campaigns (valid_until is a DATE)
CREATE TABLE IF NOT EXISTS public.whatsapp_promotions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id UUID REFERENCES public.hotels(id) ON DELETE SET NULL,
  hotel_name_snapshot TEXT NOT NULL,
  title TEXT NOT NULL,
  coupon_code TEXT NOT NULL,
  valid_until DATE NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('all_opted_in', 'repeat_2_plus', 'inactive_30_days')),
  status TEXT NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('draft', 'scheduled', 'processing', 'completed', 'cancelled')),
  scheduled_for TIMESTAMPTZ NOT NULL,
  total_eligible INTEGER NOT NULL DEFAULT 0,
  total_queued INTEGER NOT NULL DEFAULT 0,
  total_sent INTEGER NOT NULL DEFAULT 0,
  total_failed INTEGER NOT NULL DEFAULT 0,
  total_skipped INTEGER NOT NULL DEFAULT 0,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_promotions_hotel_created
  ON public.whatsapp_promotions (hotel_id, created_at DESC);

-- 6. Per-recipient promotional ledger + weekly cap tracking
-- Quiet-hours deferrals remain status = 'pending' and reschedule next_run_at (never skipped).
CREATE TABLE IF NOT EXISTS public.whatsapp_promotion_recipients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  promotion_id UUID NOT NULL REFERENCES public.whatsapp_promotions(id) ON DELETE CASCADE,
  hotel_id UUID REFERENCES public.hotels(id) ON DELETE SET NULL,
  customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  normalized_phone TEXT NOT NULL,
  customer_name TEXT,
  unsubscribe_link_id UUID REFERENCES public.whatsapp_unsubscribe_links(id) ON DELETE SET NULL,
  outbox_id UUID REFERENCES public.whatsapp_outbox(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (
      status IN (
        'pending',
        'queued',
        'accepted',
        'failed',
        'skipped_opt_out',
        'skipped_weekly_cap'
      )
    ),
  skip_reason TEXT,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (promotion_id, normalized_phone)
);

CREATE INDEX IF NOT EXISTS idx_promo_recipients_weekly_cap
  ON public.whatsapp_promotion_recipients (hotel_id, normalized_phone, sent_at DESC)
  WHERE status IN ('queued', 'accepted') AND sent_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_promo_recipients_outbox
  ON public.whatsapp_promotion_recipients (outbox_id)
  WHERE outbox_id IS NOT NULL;

ALTER TABLE public.whatsapp_unsubscribe_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_promotions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_promotion_recipients ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.whatsapp_unsubscribe_links FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_unsubscribe_links TO service_role;

REVOKE ALL ON TABLE public.whatsapp_promotions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_promotions TO service_role;

REVOKE ALL ON TABLE public.whatsapp_promotion_recipients FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_promotion_recipients TO service_role;

-- 7. Atomic weekly cap (max 2 / customer / 7 days), consent, & 10:00-20:00 IST rescheduling guard
CREATE OR REPLACE FUNCTION public.claim_promotion_weekly_slot(
  p_recipient_id UUID
)
RETURNS TABLE (allowed BOOLEAN, skip_reason TEXT, reschedule_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rec public.whatsapp_promotion_recipients%ROWTYPE;
  v_opt_in BOOLEAN := false;
  v_opt_out BOOLEAN := false;
  v_ist_now TIMESTAMP;
  v_ist_hour INTEGER;
  v_next_10am TIMESTAMPTZ;
  v_recent_count INTEGER := 0;
BEGIN
  SELECT * INTO v_rec
  FROM public.whatsapp_promotion_recipients
  WHERE id = p_recipient_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'recipient_not_found'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF v_rec.hotel_id IS NULL THEN
    UPDATE public.whatsapp_promotion_recipients
    SET status = 'skipped_opt_out', skip_reason = 'hotel_missing', updated_at = NOW()
    WHERE id = v_rec.id;
    RETURN QUERY SELECT false, 'hotel_missing'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  -- Serialize concurrent promo sends to the same (hotel_id, normalized_phone)
  PERFORM pg_advisory_xact_lock(hashtext(v_rec.hotel_id::text || ':' || v_rec.normalized_phone));

  -- Check 10:00-20:00 IST window; outside hours keep recipient 'pending' and reschedule outbox to next 10:00 IST
  v_ist_now := NOW() AT TIME ZONE 'Asia/Kolkata';
  v_ist_hour := EXTRACT(HOUR FROM v_ist_now)::INTEGER;
  IF v_ist_hour < 10 OR v_ist_hour >= 20 THEN
    IF v_ist_hour < 10 THEN
      v_next_10am := ((v_ist_now::DATE + TIME '10:00:00') AT TIME ZONE 'Asia/Kolkata');
    ELSE
      v_next_10am := (((v_ist_now::DATE + 1) + TIME '10:00:00') AT TIME ZONE 'Asia/Kolkata');
    END IF;

    UPDATE public.whatsapp_promotion_recipients
    SET
      status = 'pending',
      skip_reason = 'Rescheduled for next 10:00 IST window',
      updated_at = NOW()
    WHERE id = v_rec.id;

    IF v_rec.outbox_id IS NOT NULL THEN
      UPDATE public.whatsapp_outbox
      SET
        status = 'pending',
        locked_at = NULL,
        dispatch_started_at = NULL,
        next_run_at = v_next_10am,
        attempts = GREATEST(0, attempts - 1),
        last_error = 'Deferred until 10:00 IST window',
        updated_at = NOW()
      WHERE id = v_rec.outbox_id;
    END IF;

    RETURN QUERY SELECT false, 'rescheduled_quiet_hours'::TEXT, v_next_10am;
    RETURN;
  END IF;

  -- Re-check customer consent & permanent opt-out
  SELECT
    COALESCE(BOOL_OR(whatsapp_opt_in), false),
    COALESCE(BOOL_OR(whatsapp_opt_out), false)
  INTO v_opt_in, v_opt_out
  FROM public.customers
  WHERE hotel_id = v_rec.hotel_id
    AND phone = v_rec.normalized_phone;

  IF v_opt_out OR NOT v_opt_in THEN
    UPDATE public.whatsapp_promotion_recipients
    SET
      status = 'skipped_opt_out',
      skip_reason = CASE WHEN v_opt_out THEN 'Customer opted out' ELSE 'Customer has not opted in' END,
      updated_at = NOW()
    WHERE id = v_rec.id;
    RETURN QUERY SELECT false, 'opted_out_or_unconsented'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  -- Enforce strict max 2 promotion messages per customer per rolling 7 days
  SELECT COUNT(*)::INTEGER INTO v_recent_count
  FROM public.whatsapp_promotion_recipients
  WHERE hotel_id = v_rec.hotel_id
    AND normalized_phone = v_rec.normalized_phone
    AND id <> v_rec.id
    AND status IN ('queued', 'accepted')
    AND sent_at IS NOT NULL
    AND sent_at >= NOW() - INTERVAL '7 days';

  IF v_recent_count >= 2 THEN
    UPDATE public.whatsapp_promotion_recipients
    SET
      status = 'skipped_weekly_cap',
      skip_reason = 'Weekly limit reached (2 promotions per 7 days)',
      updated_at = NOW()
    WHERE id = v_rec.id;
    RETURN QUERY SELECT false, 'weekly_cap_reached'::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  UPDATE public.whatsapp_promotion_recipients
  SET
    status = 'queued',
    sent_at = NOW(),
    skip_reason = NULL,
    updated_at = NOW()
  WHERE id = v_rec.id;

  RETURN QUERY SELECT true, NULL::TEXT, NULL::TIMESTAMPTZ;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_promotion_weekly_slot(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_promotion_weekly_slot(UUID) TO service_role;

COMMIT;
