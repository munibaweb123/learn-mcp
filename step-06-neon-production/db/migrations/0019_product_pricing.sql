-- Product pricing is optional: no price is invented and no historical sale
-- price is copied back into the catalog.

ALTER TABLE sales.products
  ADD COLUMN current_unit_price NUMERIC(12, 2) NULL,
  ADD COLUMN price_updated_at TIMESTAMPTZ NULL;

ALTER TABLE sales.products
  ADD CONSTRAINT products_current_unit_price_check
    CHECK (current_unit_price IS NULL OR current_unit_price >= 0);

-- A price and its timestamp are set or cleared together, so the timestamp can
-- never describe a different price state.
ALTER TABLE sales.products
  ADD CONSTRAINT products_price_pair_check
    CHECK ((current_unit_price IS NULL) = (price_updated_at IS NULL));
