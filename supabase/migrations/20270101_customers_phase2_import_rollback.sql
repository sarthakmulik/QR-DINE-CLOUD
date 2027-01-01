BEGIN;

-- Per Phase 2 policy, customer_import_jobs and customers consent provenance columns
-- (import_consent_date, import_consent_method, import_declaration_accepted_at,
-- import_declaration_by, import_job_id) MUST be retained even on application rollback
-- so proof of consent is never lost.

SELECT 1;

COMMIT;
