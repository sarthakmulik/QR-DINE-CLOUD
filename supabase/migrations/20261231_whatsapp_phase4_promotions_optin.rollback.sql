-- Revert application code before running this rollback.
-- Preserves normalized customers.phone values and customers_pre_phase4_backup safely.
BEGIN;

REVOKE ALL ON FUNCTION public.claim_promotion_weekly_slot(UUID) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION IF EXISTS public.claim_promotion_weekly_slot(UUID);

DROP TABLE IF EXISTS public.whatsapp_promotion_recipients;
DROP TABLE IF EXISTS public.whatsapp_promotions;
DROP TABLE IF EXISTS public.whatsapp_unsubscribe_links;

DROP INDEX IF EXISTS public.idx_customers_promo_eligible;

REVOKE ALL ON FUNCTION public.normalize_phone_e164(TEXT) FROM PUBLIC, anon, authenticated, service_role;
DROP FUNCTION IF EXISTS public.normalize_phone_e164(TEXT);

ALTER TABLE public.customers
  DROP COLUMN IF EXISTS whatsapp_opt_out_at,
  DROP COLUMN IF EXISTS whatsapp_opt_out,
  DROP COLUMN IF EXISTS whatsapp_opt_in_source,
  DROP COLUMN IF EXISTS whatsapp_opt_in_at,
  DROP COLUMN IF EXISTS whatsapp_opt_in;

ALTER TABLE public.hotels
  DROP COLUMN IF EXISTS whatsapp_promotions_enabled;

ALTER TABLE public.platform_settings
  DROP COLUMN IF EXISTS whatsapp_promotions_feature_enabled;

COMMIT;
