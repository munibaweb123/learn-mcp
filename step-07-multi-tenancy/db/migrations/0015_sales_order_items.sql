-- Order items, source-line disposition and quarantine.
--
-- 0014 produced the 3NF reference entities and order headers. This migration
-- turns each 2NF source line into exactly one final disposition:
--   * one product occurrence  -> one sales.order_items row;
--   * more than one occurrence -> one sales.unallocated_order_lines row;
--   * zero occurrences         -> abort; a line cannot be sold or quarantined
--                                 without a product.
--
-- The historical unit_price stays on order_items: it is the price at the time
-- of sale, not the product's current catalog fact. Multi-product lines are
-- quarantined whole, never split, so no price or quantity is invented.
--
-- Every key starts with org_id. RLS is Step 06 work.

-- Validate the 2NF/3NF source before writing anything.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM sales_2nf.order_lines ol
    LEFT JOIN sales.orders o
      ON o.org_id = ol.org_id AND o.order_id = ol.order_id
    WHERE o.order_id IS NULL
  ) THEN
    RAISE EXCEPTION
      'Cannot build order items: a 2NF line has no 3NF order header';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM sales_2nf.order_lines ol
    WHERE NOT EXISTS (
      SELECT 1
      FROM sales_2nf.line_products lp
      WHERE lp.org_id = ol.org_id
        AND lp.order_id = ol.order_id
        AND lp.source_line_id = ol.source_line_id
    )
  ) THEN
    RAISE EXCEPTION
      'Cannot build order items: a 2NF line has no product occurrence';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM sales_2nf.line_products lp
    LEFT JOIN sales.products p
      ON p.org_id = lp.org_id AND p.name_key = lp.product_key
    WHERE p.product_id IS NULL
  ) THEN
    RAISE EXCEPTION
      'Cannot build order items: a product occurrence has no 3NF product';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

-- One disposition per source line. The composite primary key prevents two
-- dispositions; the unique key is the target of the child foreign keys.
CREATE TABLE sales.source_line_registry (
  org_id TEXT NOT NULL,
  source_line_id BIGINT NOT NULL,
  disposition TEXT NOT NULL,

  CONSTRAINT source_line_registry_pkey
    PRIMARY KEY (org_id, source_line_id),
  CONSTRAINT source_line_registry_disposition_key
    UNIQUE (org_id, source_line_id, disposition),
  CONSTRAINT source_line_registry_source_fk
    FOREIGN KEY (org_id, source_line_id)
    REFERENCES staging.sales_lines (org_id, line_id)
    ON DELETE RESTRICT,
  CONSTRAINT source_line_registry_org_check CHECK (btrim(org_id) <> ''),
  CONSTRAINT source_line_registry_disposition_check
    CHECK (disposition IN ('normalized', 'quarantined'))
);

-- A normalized line keeps its historical sale facts. The registry foreign key
-- repeats the disposition, so this table can only hold normalized lines.
CREATE TABLE sales.order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  source_line_id BIGINT NOT NULL,
  product_id BIGINT NOT NULL,
  quantity INTEGER NOT NULL,
  unit_price NUMERIC(12, 2) NOT NULL,
  disposition TEXT NOT NULL DEFAULT 'normalized',

  CONSTRAINT order_items_pkey
    PRIMARY KEY (org_id, order_id, source_line_id),
  CONSTRAINT order_items_source_line_key
    UNIQUE (org_id, source_line_id),
  CONSTRAINT order_items_order_fk
    FOREIGN KEY (org_id, order_id)
    REFERENCES sales.orders (org_id, order_id)
    ON DELETE RESTRICT,
  CONSTRAINT order_items_product_fk
    FOREIGN KEY (org_id, product_id)
    REFERENCES sales.products (org_id, product_id)
    ON DELETE RESTRICT,
  CONSTRAINT order_items_registry_fk
    FOREIGN KEY (org_id, source_line_id, disposition)
    REFERENCES sales.source_line_registry (org_id, source_line_id, disposition)
    ON DELETE RESTRICT,
  CONSTRAINT order_items_org_check CHECK (btrim(org_id) <> ''),
  CONSTRAINT order_items_quantity_check CHECK (quantity > 0),
  CONSTRAINT order_items_unit_price_check CHECK (unit_price >= 0),
  CONSTRAINT order_items_disposition_check CHECK (disposition = 'normalized')
);

CREATE INDEX order_items_product_idx
  ON sales.order_items (org_id, product_id);

-- A multi-product line is quarantined whole. Product occurrences stay in
-- staging and sales_2nf; nothing is split or copied here.
CREATE TABLE sales.unallocated_order_lines (
  org_id TEXT NOT NULL,
  source_line_id BIGINT NOT NULL,
  order_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  disposition TEXT NOT NULL DEFAULT 'quarantined',
  quarantined_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT unallocated_order_lines_pkey
    PRIMARY KEY (org_id, source_line_id),
  CONSTRAINT unallocated_order_lines_order_fk
    FOREIGN KEY (org_id, order_id)
    REFERENCES sales.orders (org_id, order_id)
    ON DELETE RESTRICT,
  CONSTRAINT unallocated_order_lines_registry_fk
    FOREIGN KEY (org_id, source_line_id, disposition)
    REFERENCES sales.source_line_registry (org_id, source_line_id, disposition)
    ON DELETE RESTRICT,
  CONSTRAINT unallocated_order_lines_org_check CHECK (btrim(org_id) <> ''),
  CONSTRAINT unallocated_order_lines_reason_check
    CHECK (reason IN ('multi_product_line')),
  CONSTRAINT unallocated_order_lines_disposition_check
    CHECK (disposition = 'quarantined')
);

CREATE INDEX unallocated_order_lines_order_idx
  ON sales.unallocated_order_lines (org_id, order_id);

-- ---------------------------------------------------------------------------
-- Move the data
-- ---------------------------------------------------------------------------

-- One product occurrence -> normalized; more than one -> quarantined. Zero is
-- impossible here because the validation block aborted the migration.
INSERT INTO sales.source_line_registry (org_id, source_line_id, disposition)
SELECT
  ol.org_id,
  ol.source_line_id,
  CASE
    WHEN COUNT(lp.product_index) = 1 THEN 'normalized'
    ELSE 'quarantined'
  END
FROM sales_2nf.order_lines ol
JOIN sales_2nf.line_products lp
  ON lp.org_id = ol.org_id
 AND lp.order_id = ol.order_id
 AND lp.source_line_id = ol.source_line_id
GROUP BY ol.org_id, ol.source_line_id
ORDER BY ol.org_id, ol.source_line_id;

INSERT INTO sales.order_items (
  org_id,
  order_id,
  source_line_id,
  product_id,
  quantity,
  unit_price,
  disposition
)
SELECT
  ol.org_id,
  ol.order_id,
  ol.source_line_id,
  p.product_id,
  ol.quantity,
  ol.unit_price,
  'normalized'
FROM sales_2nf.order_lines ol
JOIN sales_2nf.line_products lp
  ON lp.org_id = ol.org_id
 AND lp.order_id = ol.order_id
 AND lp.source_line_id = ol.source_line_id
JOIN sales.products p
  ON p.org_id = lp.org_id AND p.name_key = lp.product_key
WHERE 1 = (
  SELECT COUNT(*)
  FROM sales_2nf.line_products lp2
  WHERE lp2.org_id = ol.org_id
    AND lp2.order_id = ol.order_id
    AND lp2.source_line_id = ol.source_line_id
)
ORDER BY ol.org_id, ol.order_id, ol.source_line_id;

INSERT INTO sales.unallocated_order_lines (
  org_id,
  source_line_id,
  order_id,
  reason,
  disposition
)
SELECT
  ol.org_id,
  ol.source_line_id,
  ol.order_id,
  'multi_product_line',
  'quarantined'
FROM sales_2nf.order_lines ol
WHERE (
  SELECT COUNT(*)
  FROM sales_2nf.line_products lp
  WHERE lp.org_id = ol.org_id
    AND lp.order_id = ol.order_id
    AND lp.source_line_id = ol.source_line_id
) > 1
ORDER BY ol.org_id, ol.source_line_id;

-- Reconcile source lines to final dispositions in both directions.
DO $$
DECLARE
  v_source BIGINT;
  v_registry BIGINT;
  v_items BIGINT;
  v_quarantine BIGINT;
  v_missing BIGINT;
  v_extra BIGINT;
  v_bad BIGINT;
  v_items_quantity BIGINT;
  v_quarantine_quantity BIGINT;
  v_source_quantity BIGINT;
BEGIN
  SELECT COUNT(*) INTO v_source FROM sales_2nf.order_lines;
  SELECT COUNT(*) INTO v_registry FROM sales.source_line_registry;
  SELECT COUNT(*) INTO v_items FROM sales.order_items;
  SELECT COUNT(*) INTO v_quarantine FROM sales.unallocated_order_lines;

  SELECT COUNT(*) INTO v_missing
  FROM sales_2nf.order_lines ol
  WHERE NOT EXISTS (
    SELECT 1 FROM sales.source_line_registry r
    WHERE r.org_id = ol.org_id AND r.source_line_id = ol.source_line_id
  );
  SELECT COUNT(*) INTO v_extra
  FROM sales.source_line_registry r
  WHERE NOT EXISTS (
    SELECT 1 FROM sales_2nf.order_lines ol
    WHERE ol.org_id = r.org_id AND ol.source_line_id = r.source_line_id
  );

  IF v_source <> v_registry OR v_missing <> 0 OR v_extra <> 0 THEN
    RAISE EXCEPTION
      'Disposition reconciliation failed for registry: source %, registry %, missing %, extra %',
      v_source, v_registry, v_missing, v_extra;
  END IF;

  IF v_items + v_quarantine <> v_registry THEN
    RAISE EXCEPTION
      'Disposition reconciliation failed: % items + % quarantined <> % registry',
      v_items, v_quarantine, v_registry;
  END IF;

  SELECT COUNT(*) INTO v_bad
  FROM sales.source_line_registry r
  LEFT JOIN sales.order_items i
    ON i.org_id = r.org_id AND i.source_line_id = r.source_line_id
  LEFT JOIN sales.unallocated_order_lines u
    ON u.org_id = r.org_id AND u.source_line_id = r.source_line_id
  WHERE (r.disposition = 'normalized' AND (i.source_line_id IS NULL OR u.source_line_id IS NOT NULL))
     OR (r.disposition = 'quarantined' AND (u.source_line_id IS NULL OR i.source_line_id IS NOT NULL));
  IF v_bad <> 0 THEN
    RAISE EXCEPTION
      'Disposition reconciliation failed: % registry rows lack their matching child', v_bad;
  END IF;

  SELECT COUNT(*) INTO v_bad
  FROM sales.order_items i
  JOIN sales_2nf.order_lines ol
    ON ol.org_id = i.org_id AND ol.source_line_id = i.source_line_id
  WHERE i.quantity <> ol.quantity
     OR i.unit_price <> ol.unit_price;
  IF v_bad <> 0 THEN
    RAISE EXCEPTION
      'Disposition reconciliation failed: % order items changed quantity or sale price', v_bad;
  END IF;

  SELECT COALESCE(SUM(quantity), 0) INTO v_items_quantity
  FROM sales.order_items;
  SELECT COALESCE(SUM(ol.quantity), 0) INTO v_quarantine_quantity
  FROM sales.unallocated_order_lines u
  JOIN sales_2nf.order_lines ol
    ON ol.org_id = u.org_id AND ol.source_line_id = u.source_line_id;
  SELECT COALESCE(SUM(quantity), 0) INTO v_source_quantity
  FROM sales_2nf.order_lines;

  IF v_items_quantity + v_quarantine_quantity <> v_source_quantity THEN
    RAISE EXCEPTION
      'Disposition reconciliation failed: % + % <> % total quantity',
      v_items_quantity, v_quarantine_quantity, v_source_quantity;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Exactly-once enforcement for later changes
-- ---------------------------------------------------------------------------

-- Raises unless one source line has the disposition its product count requires
-- and exactly one matching child.
CREATE FUNCTION sales.check_source_line_disposition(
  p_org_id TEXT,
  p_source_line_id BIGINT
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
  v_products BIGINT;
  v_disposition TEXT;
  v_items BIGINT;
  v_quarantine BIGINT;
  v_source_order_id TEXT;
  v_expected_product_id BIGINT;
  v_item_order_id TEXT;
  v_item_product_id BIGINT;
  v_quarantine_order_id TEXT;
BEGIN
  -- A line that the 2NF model no longer owns must have no leftover
  -- disposition or child. Otherwise a caller could delete the 2NF line and
  -- leave an orphan behind.
  IF NOT EXISTS (
    SELECT 1
    FROM sales_2nf.order_lines ol
    WHERE ol.org_id = p_org_id AND ol.source_line_id = p_source_line_id
  ) THEN
    IF EXISTS (
      SELECT 1 FROM sales.source_line_registry r
      WHERE r.org_id = p_org_id AND r.source_line_id = p_source_line_id
    ) OR EXISTS (
      SELECT 1 FROM sales.order_items i
      WHERE i.org_id = p_org_id AND i.source_line_id = p_source_line_id
    ) OR EXISTS (
      SELECT 1 FROM sales.unallocated_order_lines u
      WHERE u.org_id = p_org_id AND u.source_line_id = p_source_line_id
    ) THEN
      RAISE EXCEPTION
        'source line %.% has a disposition without a 2NF line',
        p_org_id, p_source_line_id
        USING ERRCODE = '23514';
    END IF;
    RETURN;
  END IF;

  SELECT ol.order_id INTO v_source_order_id
  FROM sales_2nf.order_lines ol
  WHERE ol.org_id = p_org_id AND ol.source_line_id = p_source_line_id;

  SELECT COUNT(*) INTO v_products
  FROM sales_2nf.line_products lp
  WHERE lp.org_id = p_org_id AND lp.source_line_id = p_source_line_id;

  -- A single-product line has exactly one 3NF product. A missing mapping is
  -- an integrity error, not something to guess around.
  IF v_products = 1 THEN
    SELECT p.product_id INTO v_expected_product_id
    FROM sales_2nf.line_products lp
    JOIN sales.products p
      ON p.org_id = lp.org_id AND p.name_key = lp.product_key
    WHERE lp.org_id = p_org_id AND lp.source_line_id = p_source_line_id;
  END IF;

  SELECT r.disposition INTO v_disposition
  FROM sales.source_line_registry r
  WHERE r.org_id = p_org_id AND r.source_line_id = p_source_line_id;

  SELECT COUNT(*) INTO v_items
  FROM sales.order_items i
  WHERE i.org_id = p_org_id AND i.source_line_id = p_source_line_id;

  SELECT COUNT(*) INTO v_quarantine
  FROM sales.unallocated_order_lines u
  WHERE u.org_id = p_org_id AND u.source_line_id = p_source_line_id;

  SELECT i.order_id, i.product_id
  INTO v_item_order_id, v_item_product_id
  FROM sales.order_items i
  WHERE i.org_id = p_org_id AND i.source_line_id = p_source_line_id
  LIMIT 1;

  SELECT u.order_id INTO v_quarantine_order_id
  FROM sales.unallocated_order_lines u
  WHERE u.org_id = p_org_id AND u.source_line_id = p_source_line_id
  LIMIT 1;

  IF v_disposition IS NULL THEN
    RAISE EXCEPTION 'source line %.% has no disposition', p_org_id, p_source_line_id
      USING ERRCODE = '23514';
  END IF;

  IF v_products = 0 THEN
    RAISE EXCEPTION 'source line %.% has no product occurrence', p_org_id, p_source_line_id
      USING ERRCODE = '23514';
  END IF;

  IF v_products = 1 AND v_disposition <> 'normalized' THEN
    RAISE EXCEPTION 'source line %.% must be normalized', p_org_id, p_source_line_id
      USING ERRCODE = '23514';
  END IF;

  IF v_products > 1 AND v_disposition <> 'quarantined' THEN
    RAISE EXCEPTION 'source line %.% must be quarantined', p_org_id, p_source_line_id
      USING ERRCODE = '23514';
  END IF;

  IF v_disposition = 'normalized' AND (v_items <> 1 OR v_quarantine <> 0) THEN
    RAISE EXCEPTION 'source line %.% has the wrong normalized children', p_org_id, p_source_line_id
      USING ERRCODE = '23514';
  END IF;

  IF v_disposition = 'quarantined' AND (v_quarantine <> 1 OR v_items <> 0) THEN
    RAISE EXCEPTION 'source line %.% has the wrong quarantined children', p_org_id, p_source_line_id
      USING ERRCODE = '23514';
  END IF;

  IF v_products = 1 AND v_expected_product_id IS NULL THEN
    RAISE EXCEPTION 'source line %.% has no 3NF product', p_org_id, p_source_line_id
      USING ERRCODE = '23514';
  END IF;

  -- A child must point at the same order and product as its source line. The
  -- foreign keys only prove those rows exist somewhere in the organization.
  IF v_items = 1
     AND (v_item_order_id IS DISTINCT FROM v_source_order_id
       OR v_item_product_id IS DISTINCT FROM v_expected_product_id) THEN
    RAISE EXCEPTION
      'source line %.% has an order item pointing at the wrong order or product',
      p_org_id, p_source_line_id
      USING ERRCODE = '23514';
  END IF;

  IF v_quarantine = 1 AND v_quarantine_order_id IS DISTINCT FROM v_source_order_id THEN
    RAISE EXCEPTION
      'source line %.% has a quarantine row pointing at the wrong order',
      p_org_id, p_source_line_id
      USING ERRCODE = '23514';
  END IF;
END;
$$;

-- Validates OLD and NEW when a key changes.
CREATE FUNCTION sales.assert_source_line_disposition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM sales.check_source_line_disposition(NEW.org_id, NEW.source_line_id);
  END IF;

  IF TG_OP = 'DELETE'
     OR (TG_OP = 'UPDATE'
       AND (OLD.org_id, OLD.source_line_id) IS DISTINCT FROM (NEW.org_id, NEW.source_line_id)) THEN
    PERFORM sales.check_source_line_disposition(OLD.org_id, OLD.source_line_id);
  END IF;

  RETURN NULL;
END;
$$;

-- The staging tables use line_id rather than source_line_id.
CREATE FUNCTION sales.assert_staging_line_disposition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM sales.check_source_line_disposition(NEW.org_id, NEW.line_id);
  END IF;

  IF TG_OP = 'DELETE'
     OR (TG_OP = 'UPDATE'
       AND (OLD.org_id, OLD.line_id) IS DISTINCT FROM (NEW.org_id, NEW.line_id)) THEN
    PERFORM sales.check_source_line_disposition(OLD.org_id, OLD.line_id);
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER source_line_registry_disposition
  AFTER INSERT OR UPDATE OR DELETE ON sales.source_line_registry
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION sales.assert_source_line_disposition();

CREATE CONSTRAINT TRIGGER order_lines_disposition
  AFTER INSERT OR UPDATE OR DELETE ON sales_2nf.order_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION sales.assert_source_line_disposition();

CREATE CONSTRAINT TRIGGER order_items_disposition
  AFTER INSERT OR UPDATE OR DELETE ON sales.order_items
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION sales.assert_source_line_disposition();

CREATE CONSTRAINT TRIGGER unallocated_order_lines_disposition
  AFTER INSERT OR UPDATE OR DELETE ON sales.unallocated_order_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION sales.assert_source_line_disposition();

CREATE CONSTRAINT TRIGGER staging_sales_lines_disposition
  AFTER INSERT OR UPDATE OR DELETE ON staging.sales_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION sales.assert_staging_line_disposition();

CREATE CONSTRAINT TRIGGER staging_sales_line_products_disposition
  AFTER INSERT OR UPDATE OR DELETE ON staging.sales_line_products
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION sales.assert_staging_line_disposition();
