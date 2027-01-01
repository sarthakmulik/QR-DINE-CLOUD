BEGIN;

-- 1. Custom offer templates created by Own-WhatsApp (Mode A) hotels
CREATE TABLE IF NOT EXISTS public.whatsapp_custom_offer_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
  created_by UUID NOT NULL,
  title TEXT NOT NULL,
  message_text TEXT NOT NULL,
  discount_text TEXT NOT NULL,
  coupon_code TEXT,
  valid_until DATE NOT NULL,
  compiled_body TEXT NOT NULL,
  meta_waba_id TEXT NOT NULL,
  meta_template_name TEXT NOT NULL,
  meta_template_id TEXT,
  meta_category TEXT NOT NULL DEFAULT 'MARKETING',
  meta_language TEXT NOT NULL DEFAULT 'en',
  meta_status TEXT NOT NULL DEFAULT 'DRAFT'
    CHECK (meta_status IN ('DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED', 'ERROR')),
  meta_rejection_reason TEXT,
  submitted_at TIMESTAMPTZ,
  status_checked_at TIMESTAMPTZ,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (hotel_id, meta_template_name)
);

CREATE INDEX IF NOT EXISTS idx_custom_offers_hotel_status
  ON public.whatsapp_custom_offer_templates (hotel_id, meta_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_custom_offers_waba_template
  ON public.whatsapp_custom_offer_templates (meta_waba_id, meta_template_name);

CREATE INDEX IF NOT EXISTS idx_custom_offers_pending_sync
  ON public.whatsapp_custom_offer_templates (status_checked_at ASC NULLS FIRST)
  WHERE meta_status = 'PENDING';

ALTER TABLE public.whatsapp_custom_offer_templates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.whatsapp_custom_offer_templates FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.whatsapp_custom_offer_templates TO service_role;

-- 2. Extend whatsapp_promotions for approved custom offer templates & optional coupon_code
ALTER TABLE public.whatsapp_promotions
  ALTER COLUMN coupon_code DROP NOT NULL;

ALTER TABLE public.whatsapp_promotions
  ADD COLUMN IF NOT EXISTS discount_text TEXT,
  ADD COLUMN IF NOT EXISTS custom_template_id UUID REFERENCES public.whatsapp_custom_offer_templates(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS meta_template_name TEXT;

CREATE INDEX IF NOT EXISTS idx_whatsapp_promotions_custom_template
  ON public.whatsapp_promotions (custom_template_id)
  WHERE custom_template_id IS NOT NULL;

COMMIT;
