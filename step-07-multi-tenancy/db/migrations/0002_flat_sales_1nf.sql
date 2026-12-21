-- First Normal Form: one value per cell.
--
-- The raw spreadsheet stays in staging.flat_sales. The product list moves to
-- its own child table, while the order-line facts (quantity, price, customer)
-- stay on one parent row. A line with two products therefore has one parent and
-- two children, not two copies of the quantity or price.

-- Fail before writing anything if a product list and category list do not line
-- up, or if either list contains an empty value.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM staging.flat_sales f
    WHERE cardinality(string_to_array(f.product_name, ',')) <>
          cardinality(string_to_array(f.product_category, ','))
       OR EXISTS (
         SELECT 1
         FROM unnest(string_to_array(f.product_name, ',')) AS product(value)
         WHERE btrim(product.value) = ''
       )
       OR EXISTS (
         SELECT 1
         FROM unnest(string_to_array(f.product_category, ',')) AS category(value)
         WHERE btrim(category.value) = ''
       )
  ) THEN
    RAISE EXCEPTION
      'Cannot apply 1NF: a source row has mismatched or empty product/category values';
  END IF;
END $$;

CREATE TABLE staging.sales_lines (
  org_id TEXT NOT NULL,
  line_id BIGINT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  unit_price NUMERIC(12, 2) NOT NULL CHECK (unit_price >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  CONSTRAINT sales_lines_pkey PRIMARY KEY (org_id, line_id)
);

CREATE TABLE staging.sales_line_products (
  org_id TEXT NOT NULL,
  line_id BIGINT NOT NULL,
  product_index INTEGER NOT NULL CHECK (product_index > 0),
  product_name TEXT NOT NULL CHECK (btrim(product_name) <> ''),
  product_category TEXT NOT NULL CHECK (btrim(product_category) <> ''),
  CONSTRAINT sales_line_products_pkey
    PRIMARY KEY (org_id, line_id, product_index),
  CONSTRAINT sales_line_products_parent_fk
    FOREIGN KEY (org_id, line_id)
    REFERENCES staging.sales_lines (org_id, line_id)
);

INSERT INTO staging.sales_lines (
  org_id,
  line_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  unit_price,
  quantity
)
SELECT
  org_id,
  row_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  unit_price,
  quantity
FROM staging.flat_sales;

WITH split_products AS (
  SELECT
    f.org_id,
    f.row_id AS line_id,
    product.product_index::integer AS product_index,
    btrim(product.product_name) AS product_name,
    btrim(category.product_category) AS product_category
  FROM staging.flat_sales f
  CROSS JOIN LATERAL regexp_split_to_table(f.product_name, ',')
    WITH ORDINALITY AS product(product_name, product_index)
  LEFT JOIN LATERAL regexp_split_to_table(f.product_category, ',')
    WITH ORDINALITY AS category(product_category, product_index)
    ON category.product_index = product.product_index
)
INSERT INTO staging.sales_line_products (
  org_id,
  line_id,
  product_index,
  product_name,
  product_category
)
SELECT
  org_id,
  line_id,
  product_index,
  product_name,
  product_category
FROM split_products;
