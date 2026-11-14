ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS order_type TEXT NOT NULL DEFAULT 'dine_in';
ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS customer_address TEXT;
ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS delivery_partner_name TEXT;
ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS delivery_partner_phone TEXT;
ALTER TABLE table_sessions ADD COLUMN IF NOT EXISTS external_order_id TEXT;

UPDATE table_sessions SET order_type = 'dine_in' WHERE order_type IS NULL;
ALTER TABLE table_sessions ALTER COLUMN order_type SET DEFAULT 'dine_in';
ALTER TABLE table_sessions ALTER COLUMN order_type SET NOT NULL;

ALTER TABLE table_sessions DROP CONSTRAINT IF EXISTS table_sessions_order_type_check;
ALTER TABLE table_sessions ADD CONSTRAINT table_sessions_order_type_check
  CHECK (order_type IN ('dine_in', 'takeaway', 'delivery', 'zomato', 'swiggy', 'direct')) NOT VALID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_table_sessions_external_order_unique
  ON table_sessions (hotel_id, order_type, external_order_id)
  WHERE external_order_id IS NOT NULL AND btrim(external_order_id) <> '';
