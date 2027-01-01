BEGIN;

-- 1. Import job audit & proof-of-consent header (never dropped on rollback)
CREATE TABLE IF NOT EXISTS public.customer_import_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id UUID NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
  uploaded_by UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  file_format TEXT NOT NULL CHECK (file_format IN ('csv', 'xlsx')),
  status TEXT NOT NULL DEFAULT 'processing'
    CHECK (status IN ('processing', 'completed', 'failed')),
  total_rows INTEGER NOT NULL,
  inserted_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  consented_count INTEGER NOT NULL DEFAULT 0,
  skipped_opt_out_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  declaration_accepted BOOLEAN NOT NULL DEFAULT false,
  declaration_version TEXT,
  declaration_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  UNIQUE (hotel_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_customer_import_jobs_hotel
  ON public.customer_import_jobs (hotel_id, created_at DESC);

ALTER TABLE public.customer_import_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_import_jobs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customer_import_jobs TO service_role;

-- 2. Consent provenance columns on public.customers (never dropped on rollback)
-- Active active-consent only: paper_form, website_form, verbal_in_store (billing receipts excluded)
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS import_consent_date DATE,
  ADD COLUMN IF NOT EXISTS import_consent_method TEXT
    CHECK (import_consent_method IN ('paper_form', 'website_form', 'verbal_in_store')),
  ADD COLUMN IF NOT EXISTS import_declaration_accepted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS import_declaration_by UUID,
  ADD COLUMN IF NOT EXISTS import_job_id UUID REFERENCES public.customer_import_jobs(id) ON DELETE SET NULL;

COMMIT;
