BEGIN;

-- 1. Extend table_sessions with payment binding, payment window, and cancellation source
ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS razorpay_order_id TEXT;
ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS phonepe_transaction_id TEXT;
ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS expected_payment_amount_paise INTEGER;
ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS paid_amount_paise INTEGER;
ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS verified_payment_id TEXT;
ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS payment_started_at TIMESTAMPTZ;
ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS cancelled_by TEXT;

ALTER TABLE table_sessions DROP CONSTRAINT IF EXISTS table_sessions_cancelled_by_check;
ALTER TABLE table_sessions ADD CONSTRAINT table_sessions_cancelled_by_check
  CHECK (cancelled_by IS NULL OR cancelled_by IN ('auto_cleanup', 'staff', 'system'));

CREATE UNIQUE INDEX IF NOT EXISTS idx_table_sessions_verified_payment_id_unique
  ON table_sessions (verified_payment_id)
  WHERE verified_payment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_table_sessions_razorpay_order
  ON table_sessions (razorpay_order_id)
  WHERE razorpay_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_table_sessions_phonepe_txn
  ON table_sessions (phonepe_transaction_id)
  WHERE phonepe_transaction_id IS NOT NULL;

-- 2. Durable ledger of all gateway payment attempts, mismatches, and refunds
-- Survives session deletion (session_id -> NULL) and blocks deleting hotels that have payment records.
CREATE TABLE IF NOT EXISTS payment_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id UUID NOT NULL REFERENCES hotels(id) ON DELETE RESTRICT,
  session_id UUID REFERENCES table_sessions(id) ON DELETE SET NULL,
  gateway TEXT NOT NULL CHECK (gateway IN ('razorpay', 'phonepe')),
  gateway_order_id TEXT NOT NULL,
  gateway_payment_id TEXT,
  expected_amount_paise INTEGER NOT NULL CHECK (expected_amount_paise > 0),
  paid_amount_paise INTEGER CHECK (paid_amount_paise IS NULL OR paid_amount_paise >= 0),
  status TEXT NOT NULL DEFAULT 'initiated'
    CHECK (status IN (
      'initiated',
      'authorized',
      'captured',
      'settled',
      'refund_required',
      'mismatch_pending',
      'resolved',
      'failed',
      'expired'
    )),
  issue_type TEXT
    CHECK (issue_type IS NULL OR issue_type IN (
      'duplicate_payment',
      'underpayment',
      'overpayment',
      'cancelled_order',
      'amount_mismatch'
    )),
  issue_description TEXT,
  balance_collected_paise INTEGER CHECK (balance_collected_paise IS NULL OR balance_collected_paise >= 0),
  balance_collection_method TEXT
    CHECK (balance_collection_method IS NULL OR balance_collection_method IN ('Cash', 'UPI', 'Card', 'Waived')),
  resolution_note TEXT,
  resolved_by UUID,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at TIMESTAMPTZ
);

-- Allow multiple payment rows on the same gateway order:
-- only one un-paid ('initiated') row per (gateway, gateway_order_id),
-- while each distinct (gateway, gateway_payment_id) has its own unique row.
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_attempts_open_order_unique
  ON payment_attempts (gateway, gateway_order_id)
  WHERE gateway_payment_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_attempts_gateway_payment_unique
  ON payment_attempts (gateway, gateway_payment_id)
  WHERE gateway_payment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_attempts_gateway_order
  ON payment_attempts (gateway, gateway_order_id);

CREATE INDEX IF NOT EXISTS idx_payment_attempts_session
  ON payment_attempts (session_id, created_at DESC)
  WHERE session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_attempts_hotel_unresolved
  ON payment_attempts (hotel_id, created_at DESC)
  WHERE status IN ('refund_required', 'mismatch_pending');

-- 3. RLS enabled on payment_attempts with no public/client access
ALTER TABLE payment_attempts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role only" ON payment_attempts;
CREATE POLICY "Service role only" ON payment_attempts
  FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

COMMIT;
