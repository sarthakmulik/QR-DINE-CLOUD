BEGIN;

DROP TRIGGER IF EXISTS trg_table_sessions_erase_phone_on_close ON public.table_sessions;
DROP FUNCTION IF EXISTS public.table_sessions_erase_phone_on_close_fn();
DROP FUNCTION IF EXISTS public.erase_customer_everywhere(TEXT, TEXT, TEXT, TEXT, TEXT, UUID);

-- Ephemeral OTP challenges only. NEVER drop customer_opt_out_tombstones,
-- customer_erasure_receipts, or customer_erasure_requests in rollback!
DROP TABLE IF EXISTS public.customer_erasure_challenges;

DROP INDEX IF EXISTS public.idx_table_sessions_phone_hash;
ALTER TABLE public.table_sessions
  DROP COLUMN IF EXISTS erase_phone_on_close,
  DROP COLUMN IF EXISTS customer_phone_hash;

DROP INDEX IF EXISTS public.idx_promo_recipients_hotel_hash_sent;
ALTER TABLE public.whatsapp_promotion_recipients DROP COLUMN IF EXISTS phone_hash;

DROP INDEX IF EXISTS public.idx_unsub_unique_network_hash;
DROP INDEX IF EXISTS public.idx_unsub_unique_hotel_hash;
ALTER TABLE public.whatsapp_unsubscribe_links
  DROP COLUMN IF EXISTS phone_last4,
  DROP COLUMN IF EXISTS phone_hash,
  DROP COLUMN IF EXISTS phone_enc,
  DROP COLUMN IF EXISTS scope;

DROP INDEX IF EXISTS public.idx_customers_unique_active_hotel_hash;
DROP INDEX IF EXISTS public.idx_customers_phone_hash_global;
DROP INDEX IF EXISTS public.idx_customers_hotel_last4;
DROP INDEX IF EXISTS public.idx_customers_hotel_phone_hash;
ALTER TABLE public.customers
  DROP COLUMN IF EXISTS deleted_at,
  DROP COLUMN IF EXISTS source,
  DROP COLUMN IF EXISTS phone_last4,
  DROP COLUMN IF EXISTS phone_hash,
  DROP COLUMN IF EXISTS phone_enc;

COMMIT;
