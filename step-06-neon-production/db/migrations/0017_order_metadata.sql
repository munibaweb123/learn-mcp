-- Order metadata: when the order was recorded, where it came from, and the
-- currency its amounts were recorded in. Amounts are never converted.

ALTER TABLE sales.orders
  ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN origin TEXT NOT NULL DEFAULT 'imported',
  ADD COLUMN currency TEXT NOT NULL DEFAULT 'PKR';

ALTER TABLE sales.orders
  ADD CONSTRAINT orders_origin_check
    CHECK (origin IN ('manual', 'imported')),
  ADD CONSTRAINT orders_currency_check
    CHECK (currency ~ '^[A-Z]{3}$'),
  -- New manual orders use a UUID string; imported orders keep their existing
  -- TEXT identifiers untouched.
  ADD CONSTRAINT orders_manual_order_id_check
    CHECK (
      origin <> 'manual'
      OR order_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    );

-- Cursor pagination for list tools.
CREATE INDEX orders_org_created_idx
  ON sales.orders (org_id, created_at DESC, order_id);
