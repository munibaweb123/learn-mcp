-- Second Normal Form: remove partial dependencies from the intended natural
-- order-line key (order_id, product).
--
-- The 1NF tables use surrogate keys, so they formally satisfy 2NF already.
-- This migration teaches 2NF against the business key instead:
--   * order/customer attributes move to order_headers,
--   * product/category attributes move to product_catalog,
--   * the line keeps quantity and the historical unit price.
--
-- Transitive dependencies are deliberately left in place for the 3NF
-- migrations (0014-0015). For example, order_headers keeps customer details,
-- and product_catalog keeps the category with each product. This schema is a
-- teaching intermediate, not the final business model.

CREATE SCHEMA IF NOT EXISTS sales_2nf;

-- Validate the source before writing anything. Any conflict aborts the whole
-- migration, which the runner rolls back.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM staging.sales_lines
    WHERE btrim(order_id) = ''
       OR btrim(customer_name) = ''
       OR btrim(customer_email) = ''
       OR btrim(customer_city) = ''
  ) THEN
    RAISE EXCEPTION
      'Cannot build 2NF: a staging line has a blank required value';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM staging.sales_lines
    GROUP BY org_id, order_id
    HAVING COUNT(DISTINCT order_date) > 1
  ) THEN
    RAISE EXCEPTION
      'Cannot build 2NF: one order has more than one order date';
  END IF;

  -- An order has one customer. Compare normalized email identity, never the
  -- original spelling.
  IF EXISTS (
    SELECT 1
    FROM staging.sales_lines
    GROUP BY org_id, order_id
    HAVING COUNT(DISTINCT lower(btrim(customer_email))) > 1
  ) THEN
    RAISE EXCEPTION
      'Cannot build 2NF: one order has more than one customer';
  END IF;

  -- One normalized email must have one name and one city. Conflicting records
  -- are rejected, never merged. The original display values stay untouched in
  -- order_headers.
  IF EXISTS (
    SELECT 1
    FROM staging.sales_lines
    GROUP BY org_id, lower(btrim(customer_email))
    HAVING COUNT(DISTINCT btrim(customer_name)) > 1
        OR COUNT(DISTINCT btrim(customer_city)) > 1
  ) THEN
    RAISE EXCEPTION
      'Cannot build 2NF: one customer email has conflicting names or cities';
  END IF;

  -- Every line must have at least one product occurrence. Zero occurrences
  -- cannot be classified as normalized or quarantined later.
  IF EXISTS (
    SELECT 1
    FROM staging.sales_lines l
    LEFT JOIN staging.sales_line_products p
      ON p.org_id = l.org_id AND p.line_id = l.line_id
    WHERE p.line_id IS NULL
  ) THEN
    RAISE EXCEPTION
      'Cannot build 2NF: a staging line has no product occurrence';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM staging.sales_line_products
    WHERE btrim(product_name) = '' OR btrim(product_category) = ''
  ) THEN
    RAISE EXCEPTION
      'Cannot build 2NF: a staging product occurrence is blank';
  END IF;

  -- One product identity must have one category. Product identity ignores
  -- case and collapses whitespace, so "Desk  Lamp" and "desk lamp" are one.
  IF EXISTS (
    SELECT 1
    FROM staging.sales_line_products
    GROUP BY
      org_id,
      lower(btrim(regexp_replace(product_name, '[[:space:]]+', ' ', 'g')))
    HAVING COUNT(DISTINCT btrim(product_category)) > 1
  ) THEN
    RAISE EXCEPTION
      'Cannot build 2NF: one product maps to more than one category';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2NF tables
-- ---------------------------------------------------------------------------

-- Key: (org_id, order_id). Every column describes the order.
-- 3NF violation kept on purpose: order_id -> customer_email -> name, city.
CREATE TABLE sales_2nf.order_headers (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,

  CONSTRAINT order_headers_pkey PRIMARY KEY (org_id, order_id),
  CONSTRAINT order_headers_org_check CHECK (btrim(org_id) <> ''),
  CONSTRAINT order_headers_order_id_check CHECK (btrim(order_id) <> ''),
  CONSTRAINT order_headers_customer_name_check CHECK (btrim(customer_name) <> ''),
  CONSTRAINT order_headers_customer_email_check CHECK (btrim(customer_email) <> ''),
  CONSTRAINT order_headers_customer_city_check CHECK (btrim(customer_city) <> '')
);

-- Key: (org_id, order_id, source_line_id). Quantity and the price paid depend
-- on the whole line, not on the order or the product alone.
CREATE TABLE sales_2nf.order_lines (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  source_line_id BIGINT NOT NULL,
  quantity INTEGER NOT NULL,
  unit_price NUMERIC(12, 2) NOT NULL,

  CONSTRAINT order_lines_pkey
    PRIMARY KEY (org_id, order_id, source_line_id),
  -- One source line belongs to exactly one order.
  CONSTRAINT order_lines_source_line_key UNIQUE (org_id, source_line_id),
  CONSTRAINT order_lines_order_fk
    FOREIGN KEY (org_id, order_id)
    REFERENCES sales_2nf.order_headers (org_id, order_id),
  -- Provenance: the source row is never invented or renumbered.
  CONSTRAINT order_lines_source_fk
    FOREIGN KEY (org_id, source_line_id)
    REFERENCES staging.sales_lines (org_id, line_id),
  CONSTRAINT order_lines_quantity_check CHECK (quantity > 0),
  CONSTRAINT order_lines_unit_price_check CHECK (unit_price >= 0)
);

-- Key: (org_id, product_key). Every column describes the product identity.
-- The category is repeated per product on purpose: 3NF gives it its own table.
CREATE TABLE sales_2nf.product_catalog (
  org_id TEXT NOT NULL,
  product_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  product_category TEXT NOT NULL,

  CONSTRAINT product_catalog_pkey PRIMARY KEY (org_id, product_key),
  CONSTRAINT product_catalog_org_check CHECK (btrim(org_id) <> ''),
  CONSTRAINT product_catalog_display_name_check CHECK (btrim(display_name) <> ''),
  CONSTRAINT product_catalog_category_check CHECK (btrim(product_category) <> ''),
  CONSTRAINT product_catalog_product_key_check CHECK (
    product_key <> ''
    AND product_key =
      lower(btrim(regexp_replace(product_key, '[[:space:]]+', ' ', 'g')))
  )
);

-- Key: (org_id, order_id, source_line_id, product_index). One row per product
-- occurrence; the product's facts live in product_catalog.
CREATE TABLE sales_2nf.line_products (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  source_line_id BIGINT NOT NULL,
  product_index INTEGER NOT NULL,
  product_key TEXT NOT NULL,

  CONSTRAINT line_products_pkey
    PRIMARY KEY (org_id, order_id, source_line_id, product_index),
  CONSTRAINT line_products_line_fk
    FOREIGN KEY (org_id, order_id, source_line_id)
    REFERENCES sales_2nf.order_lines (org_id, order_id, source_line_id),
  CONSTRAINT line_products_catalog_fk
    FOREIGN KEY (org_id, product_key)
    REFERENCES sales_2nf.product_catalog (org_id, product_key),
  CONSTRAINT line_products_product_index_check CHECK (product_index > 0),
  CONSTRAINT line_products_product_key_check CHECK (
    product_key <> ''
    AND product_key =
      lower(btrim(regexp_replace(product_key, '[[:space:]]+', ' ', 'g')))
  )
);

-- ---------------------------------------------------------------------------
-- Move the data
-- ---------------------------------------------------------------------------

-- The guards above prove these aggregates are conflict-free. DISTINCT ON keeps
-- the choice deterministic by source line order.
INSERT INTO sales_2nf.order_headers (
  org_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city
FROM staging.sales_lines
ORDER BY org_id, order_id, line_id;

INSERT INTO sales_2nf.order_lines (
  org_id,
  order_id,
  source_line_id,
  quantity,
  unit_price
)
SELECT
  org_id,
  order_id,
  line_id,
  quantity,
  unit_price
FROM staging.sales_lines
ORDER BY org_id, line_id;

-- Display spelling is a display-only choice: the C-collated smallest trimmed
-- original wins. The source rows are not changed.
INSERT INTO sales_2nf.product_catalog (
  org_id,
  product_key,
  display_name,
  product_category
)
SELECT
  org_id,
  lower(btrim(regexp_replace(product_name, '[[:space:]]+', ' ', 'g'))) AS product_key,
  min(btrim(product_name) COLLATE "C") AS display_name,
  min(btrim(product_category) COLLATE "C") AS product_category
FROM staging.sales_line_products
GROUP BY
  org_id,
  lower(btrim(regexp_replace(product_name, '[[:space:]]+', ' ', 'g')));

INSERT INTO sales_2nf.line_products (
  org_id,
  order_id,
  source_line_id,
  product_index,
  product_key
)
SELECT
  p.org_id,
  l.order_id,
  p.line_id,
  p.product_index,
  lower(btrim(regexp_replace(p.product_name, '[[:space:]]+', ' ', 'g')))
FROM staging.sales_line_products p
JOIN staging.sales_lines l
  ON l.org_id = p.org_id AND l.line_id = p.line_id
ORDER BY p.org_id, p.line_id, p.product_index;

-- Reconcile in both directions. The inserts are set-based, but a future edit
-- or a partial source must fail loudly instead of leaving a gap or a copy.
DO $$
DECLARE
  v_source_lines BIGINT;
  v_order_lines BIGINT;
  v_missing_lines BIGINT;
  v_extra_lines BIGINT;
  v_source_products BIGINT;
  v_line_products BIGINT;
  v_missing_products BIGINT;
  v_extra_products BIGINT;
BEGIN
  SELECT COUNT(*) INTO v_source_lines FROM staging.sales_lines;
  SELECT COUNT(*) INTO v_order_lines FROM sales_2nf.order_lines;

  SELECT COUNT(*) INTO v_missing_lines
  FROM staging.sales_lines s
  WHERE NOT EXISTS (
    SELECT 1
    FROM sales_2nf.order_lines ol
    WHERE ol.org_id = s.org_id AND ol.source_line_id = s.line_id
  );

  SELECT COUNT(*) INTO v_extra_lines
  FROM sales_2nf.order_lines ol
  WHERE NOT EXISTS (
    SELECT 1
    FROM staging.sales_lines s
    WHERE s.org_id = ol.org_id AND s.line_id = ol.source_line_id
  );

  IF v_source_lines <> v_order_lines
     OR v_missing_lines <> 0
     OR v_extra_lines <> 0 THEN
    RAISE EXCEPTION
      '2NF reconciliation failed for order lines: source %, destination %, missing %, extra %',
      v_source_lines, v_order_lines, v_missing_lines, v_extra_lines;
  END IF;

  SELECT COUNT(*) INTO v_source_products FROM staging.sales_line_products;
  SELECT COUNT(*) INTO v_line_products FROM sales_2nf.line_products;

  SELECT COUNT(*) INTO v_missing_products
  FROM staging.sales_line_products p
  WHERE NOT EXISTS (
    SELECT 1
    FROM sales_2nf.line_products lp
    WHERE lp.org_id = p.org_id
      AND lp.source_line_id = p.line_id
      AND lp.product_index = p.product_index
  );

  SELECT COUNT(*) INTO v_extra_products
  FROM sales_2nf.line_products lp
  WHERE NOT EXISTS (
    SELECT 1
    FROM staging.sales_line_products p
    WHERE p.org_id = lp.org_id
      AND p.line_id = lp.source_line_id
      AND p.product_index = lp.product_index
  );

  IF v_source_products <> v_line_products
     OR v_missing_products <> 0
     OR v_extra_products <> 0 THEN
    RAISE EXCEPTION
      '2NF reconciliation failed for product occurrences: source %, destination %, missing %, extra %',
      v_source_products, v_line_products, v_missing_products, v_extra_products;
  END IF;
END $$;
