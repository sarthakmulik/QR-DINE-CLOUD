BEGIN;

-- Rollback behavior for Phase 3:
-- 1. Keep public.whatsapp_custom_offer_templates intact as historical template/approval records.
-- 2. Keep public.whatsapp_promotions.coupon_code nullable: promotions created without a coupon
--    code retain historical title, discount_text / meta history safely, and UI renders "—" when null.
-- 3. Drop only the forward-link columns from whatsapp_promotions so pre-Phase-3 campaign logic ignores custom templates.

DROP INDEX IF EXISTS public.idx_whatsapp_promotions_custom_template;
ALTER TABLE public.whatsapp_promotions
  DROP COLUMN IF EXISTS custom_template_id,
  DROP COLUMN IF EXISTS meta_template_name;

COMMIT;
