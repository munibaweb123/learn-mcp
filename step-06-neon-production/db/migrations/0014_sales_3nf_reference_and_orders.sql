-- Third Normal Form: reference entities and order headers.
--
-- 0013 removed partial dependencies into sales_2nf but deliberately left
-- transitive ones: order headers still repeated customer details, and each
-- product still carried its category name. This migration gives every fact one
-- home:
--   * customers: who bought, one row per normalized email per company;
--   * categories: the kind of product, one row per normalized name;
--   * products: what was sold, pointing at its category;
--   * orders: when and by whom, pointing at its customer.
--
-- The sale itself (quantity and the historical unit price) belongs to
-- sales.order_items in 0015, as does the quarantine of multi-product lines.
--
-- Every key starts with org_id and every foreign key carries org_id on both
-- sides. The organization lives in D1 (Better Auth), so org_id has no database
-- foreign key here. RLS is Step 06 work.

CREATE SCHEMA IF NOT EXISTS sales;

-- Validate the 2NF source before writing anything. Any conflict aborts the
-- whole migration, which the runner rolls back.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM sales_2nf.order_headers
    WHERE btrim(customer_email) = ''
       OR btrim(customer_name) = ''
       OR btrim(customer_city) = ''
  ) THEN
    RAISE EXCEPTION
      'Cannot build 3NF: a 2NF order header has a blank customer value';
  END IF;

  -- One normalized email must describe one customer. Never merge a conflict.
  IF EXISTS (
    SELECT 1
    FROM sales_2nf.order_headers
    GROUP BY org_id, lower(btrim(customer_email))
    HAVING COUNT(DISTINCT btrim(customer_name)) > 1
        OR COUNT(DISTINCT btrim(customer_city)) > 1
  ) THEN
    RAISE EXCEPTION
      'Cannot build 3NF: one customer email has conflicting names or cities';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM sales_2nf.product_catalog
    WHERE btrim(product_key) = ''
       OR btrim(display_name) = ''
       OR btrim(product_category) = ''
  ) THEN
    RAISE EXCEPTION
      'Cannot build 3NF: a 2NF product has a blank required value';
  END IF;

  -- Defensive: 0013's primary key already allows one category per product.
  IF EXISTS (
    SELECT 1
    FROM sales_2nf.product_catalog
    GROUP BY org_id, product_key
    HAVING COUNT(DISTINCT lower(btrim(regexp_replace(product_category, '[[:space:]]+', ' ', 'g')))) > 1
  ) THEN
    RAISE EXCEPTION
      'Cannot build 3NF: one product maps to more than one category';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3NF tables
-- ---------------------------------------------------------------------------

-- A customer is identified by normalized email inside one company. The original
-- name and city are display values; a conflict was rejected above.
CREATE TABLE sales.customers (
  org_id TEXT NOT NULL,
  customer_id BIGINT GENERATED ALWAYS AS IDENTITY,
  email_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  city TEXT NOT NULL,

  CONSTRAINT customers_pkey PRIMARY KEY (org_id, customer_id),
  CONSTRAINT customers_email_key UNIQUE (org_id, email_key),
  CONSTRAINT customers_org_check CHECK (btrim(org_id) <> ''),
  CONSTRAINT customers_email_key_check CHECK (
    email_key <> ''
    AND email_key = lower(btrim(email_key))
    AND position('@' IN email_key) > 1
    AND email_key !~ '[[:space:]]'
  ),
  CONSTRAINT customers_display_name_check CHECK (btrim(display_name) <> ''),
  CONSTRAINT customers_city_check CHECK (btrim(city) <> '')
);

CREATE TABLE sales.categories (
  org_id TEXT NOT NULL,
  category_id BIGINT GENERATED ALWAYS AS IDENTITY,
  name_key TEXT NOT NULL,
  display_name TEXT NOT NULL,

  CONSTRAINT categories_pkey PRIMARY KEY (org_id, category_id),
  CONSTRAINT categories_name_key UNIQUE (org_id, name_key),
  CONSTRAINT categories_org_check CHECK (btrim(org_id) <> ''),
  CONSTRAINT categories_name_key_check CHECK (
    name_key <> ''
    AND name_key =
      lower(btrim(regexp_replace(name_key, '[[:space:]]+', ' ', 'g')))
  ),
  CONSTRAINT categories_display_name_check CHECK (btrim(display_name) <> '')
);

CREATE TABLE sales.products (
  org_id TEXT NOT NULL,
  product_id BIGINT GENERATED ALWAYS AS IDENTITY,
  name_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  category_id BIGINT NOT NULL,

  CONSTRAINT products_pkey PRIMARY KEY (org_id, product_id),
  CONSTRAINT products_name_key UNIQUE (org_id, name_key),
  CONSTRAINT products_category_fk
    FOREIGN KEY (org_id, category_id)
    REFERENCES sales.categories (org_id, category_id)
    ON DELETE RESTRICT,
  CONSTRAINT products_org_check CHECK (btrim(org_id) <> ''),
  CONSTRAINT products_name_key_check CHECK (
    name_key <> ''
    AND name_key =
      lower(btrim(regexp_replace(name_key, '[[:space:]]+', ' ', 'g')))
  ),
  CONSTRAINT products_display_name_check CHECK (btrim(display_name) <> '')
);

CREATE INDEX products_category_idx
  ON sales.products (org_id, category_id);

-- An order keeps only header facts. Its items arrive in 0015, so an order may
-- legitimately have zero items when its source line is quarantined.
CREATE TABLE sales.orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  customer_id BIGINT NOT NULL,

  CONSTRAINT orders_pkey PRIMARY KEY (org_id, order_id),
  CONSTRAINT orders_customer_fk
    FOREIGN KEY (org_id, customer_id)
    REFERENCES sales.customers (org_id, customer_id)
    ON DELETE RESTRICT,
  CONSTRAINT orders_org_check CHECK (btrim(org_id) <> ''),
  CONSTRAINT orders_order_id_check CHECK (btrim(order_id) <> '')
);

CREATE INDEX orders_customer_idx
  ON sales.orders (org_id, customer_id);

-- ---------------------------------------------------------------------------
-- Move the data
-- ---------------------------------------------------------------------------

INSERT INTO sales.customers (org_id, email_key, display_name, city)
SELECT
  org_id,
  lower(btrim(customer_email)) AS email_key,
  min(btrim(customer_name) COLLATE "C") AS display_name,
  min(btrim(customer_city) COLLATE "C") AS city
FROM sales_2nf.order_headers
GROUP BY org_id, lower(btrim(customer_email))
ORDER BY org_id, email_key;

INSERT INTO sales.categories (org_id, name_key, display_name)
SELECT
  org_id,
  lower(btrim(regexp_replace(product_category, '[[:space:]]+', ' ', 'g'))) AS name_key,
  min(btrim(product_category) COLLATE "C") AS display_name
FROM sales_2nf.product_catalog
GROUP BY
  org_id,
  lower(btrim(regexp_replace(product_category, '[[:space:]]+', ' ', 'g')))
ORDER BY org_id, name_key;

INSERT INTO sales.products (org_id, name_key, display_name, category_id)
SELECT
  pc.org_id,
  pc.product_key,
  pc.display_name,
  c.category_id
FROM sales_2nf.product_catalog pc
JOIN sales.categories c
  ON c.org_id = pc.org_id
 AND c.name_key =
     lower(btrim(regexp_replace(pc.product_category, '[[:space:]]+', ' ', 'g')))
ORDER BY pc.org_id, pc.product_key;

INSERT INTO sales.orders (org_id, order_id, order_date, customer_id)
SELECT
  h.org_id,
  h.order_id,
  h.order_date,
  c.customer_id
FROM sales_2nf.order_headers h
JOIN sales.customers c
  ON c.org_id = h.org_id
 AND c.email_key = lower(btrim(h.customer_email))
ORDER BY h.org_id, h.order_id;

-- Reconcile source and destination in both directions.
DO $$
DECLARE
  v_source BIGINT;
  v_destination BIGINT;
  v_missing BIGINT;
  v_extra BIGINT;
  v_bad BIGINT;
BEGIN
  SELECT COUNT(*) INTO v_source
  FROM (
    SELECT DISTINCT org_id, lower(btrim(customer_email))
    FROM sales_2nf.order_headers
  ) s;
  SELECT COUNT(*) INTO v_destination FROM sales.customers;

  SELECT COUNT(*) INTO v_missing
  FROM sales_2nf.order_headers h
  WHERE NOT EXISTS (
    SELECT 1 FROM sales.customers c
    WHERE c.org_id = h.org_id
      AND c.email_key = lower(btrim(h.customer_email))
  );
  SELECT COUNT(*) INTO v_extra
  FROM sales.customers c
  WHERE NOT EXISTS (
    SELECT 1 FROM sales_2nf.order_headers h
    WHERE h.org_id = c.org_id
      AND lower(btrim(h.customer_email)) = c.email_key
  );

  IF v_source <> v_destination OR v_missing <> 0 OR v_extra <> 0 THEN
    RAISE EXCEPTION
      '3NF reconciliation failed for customers: source %, destination %, missing %, extra %',
      v_source, v_destination, v_missing, v_extra;
  END IF;

  SELECT COUNT(*) INTO v_source
  FROM (
    SELECT DISTINCT
      org_id,
      lower(btrim(regexp_replace(product_category, '[[:space:]]+', ' ', 'g')))
    FROM sales_2nf.product_catalog
  ) s;
  SELECT COUNT(*) INTO v_destination FROM sales.categories;

  SELECT COUNT(*) INTO v_missing
  FROM sales_2nf.product_catalog pc
  WHERE NOT EXISTS (
    SELECT 1 FROM sales.categories c
    WHERE c.org_id = pc.org_id
      AND c.name_key =
          lower(btrim(regexp_replace(pc.product_category, '[[:space:]]+', ' ', 'g')))
  );
  SELECT COUNT(*) INTO v_extra
  FROM sales.categories c
  WHERE NOT EXISTS (
    SELECT 1 FROM sales_2nf.product_catalog pc
    WHERE pc.org_id = c.org_id
      AND lower(btrim(regexp_replace(pc.product_category, '[[:space:]]+', ' ', 'g'))) = c.name_key
  );

  IF v_source <> v_destination OR v_missing <> 0 OR v_extra <> 0 THEN
    RAISE EXCEPTION
      '3NF reconciliation failed for categories: source %, destination %, missing %, extra %',
      v_source, v_destination, v_missing, v_extra;
  END IF;

  SELECT COUNT(*) INTO v_source FROM sales_2nf.product_catalog;
  SELECT COUNT(*) INTO v_destination FROM sales.products;

  SELECT COUNT(*) INTO v_missing
  FROM sales_2nf.product_catalog pc
  WHERE NOT EXISTS (
    SELECT 1 FROM sales.products p
    WHERE p.org_id = pc.org_id AND p.name_key = pc.product_key
  );
  SELECT COUNT(*) INTO v_extra
  FROM sales.products p
  WHERE NOT EXISTS (
    SELECT 1 FROM sales_2nf.product_catalog pc
    WHERE pc.org_id = p.org_id AND pc.product_key = p.name_key
  );

  IF v_source <> v_destination OR v_missing <> 0 OR v_extra <> 0 THEN
    RAISE EXCEPTION
      '3NF reconciliation failed for products: source %, destination %, missing %, extra %',
      v_source, v_destination, v_missing, v_extra;
  END IF;

  SELECT COUNT(*) INTO v_source FROM sales_2nf.order_headers;
  SELECT COUNT(*) INTO v_destination FROM sales.orders;

  SELECT COUNT(*) INTO v_missing
  FROM sales_2nf.order_headers h
  WHERE NOT EXISTS (
    SELECT 1 FROM sales.orders o
    WHERE o.org_id = h.org_id AND o.order_id = h.order_id
  );
  SELECT COUNT(*) INTO v_extra
  FROM sales.orders o
  WHERE NOT EXISTS (
    SELECT 1 FROM sales_2nf.order_headers h
    WHERE h.org_id = o.org_id AND h.order_id = o.order_id
  );

  IF v_source <> v_destination OR v_missing <> 0 OR v_extra <> 0 THEN
    RAISE EXCEPTION
      '3NF reconciliation failed for orders: source %, destination %, missing %, extra %',
      v_source, v_destination, v_missing, v_extra;
  END IF;

  SELECT COUNT(*) INTO v_bad
  FROM sales.orders o
  JOIN sales_2nf.order_headers h
    ON h.org_id = o.org_id AND h.order_id = o.order_id
  WHERE o.order_date <> h.order_date;
  IF v_bad <> 0 THEN
    RAISE EXCEPTION '3NF reconciliation failed: % orders have the wrong order date', v_bad;
  END IF;

  SELECT COUNT(*) INTO v_bad
  FROM sales.orders o
  JOIN sales_2nf.order_headers h
    ON h.org_id = o.org_id AND h.order_id = o.order_id
  JOIN sales.customers c
    ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  WHERE c.email_key <> lower(btrim(h.customer_email));
  IF v_bad <> 0 THEN
    RAISE EXCEPTION '3NF reconciliation failed: % orders point at the wrong customer', v_bad;
  END IF;

  SELECT COUNT(*) INTO v_bad
  FROM sales.products p
  JOIN sales_2nf.product_catalog pc
    ON pc.org_id = p.org_id AND pc.product_key = p.name_key
  JOIN sales.categories c
    ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE c.name_key <>
        lower(btrim(regexp_replace(pc.product_category, '[[:space:]]+', ' ', 'g')));
  IF v_bad <> 0 THEN
    RAISE EXCEPTION '3NF reconciliation failed: % products point at the wrong category', v_bad;
  END IF;
END $$;
