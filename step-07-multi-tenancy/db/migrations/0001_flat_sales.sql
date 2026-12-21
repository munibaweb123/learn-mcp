-- A messy sales spreadsheet, loaded once into a staging schema.
-- This is deliberately not normalized yet: the same customer and product
-- facts repeat on every order line, and a few product cells hold several
-- products. Later migrations walk this data through 1NF, 2NF and 3NF.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_id BIGSERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_name TEXT NOT NULL,
  product_category TEXT NOT NULL,
  unit_price NUMERIC(12, 2) NOT NULL CHECK (unit_price >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0)
);

-- A year of order lines. Every row repeats the customer's details and the
-- product's category and catalog price.
WITH months AS (
  SELECT generate_series(
    DATE '2026-01-01',
    DATE '2026-12-01',
    INTERVAL '1 month'
  )::date AS month_start
),
customers AS (
  SELECT *
  FROM (VALUES
    ('C001', 'Ayesha Khan', 'ayesha.khan@example.com', 'Karachi'),
    ('C002', 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Lahore'),
    ('C003', 'Sana Malik', 'sana.malik@example.com', 'Islamabad'),
    ('C004', 'Usman Raza', 'usman.raza@example.com', 'Karachi')
  ) AS c(customer_id, customer_name, customer_email, customer_city)
),
products AS (
  SELECT *
  FROM (VALUES
    ('P001', 'Desk Lamp', 'Lighting', 4500.00),
    ('P002', 'Notebook', 'Office', 350.00),
    ('P003', 'Office Chair', 'Furniture', 18500.00),
    ('P004', 'USB Cable', 'Electronics', 900.00),
    ('P005', 'Water Bottle', 'Lifestyle', 1200.00)
  ) AS p(product_id, product_name, product_category, unit_price)
)
INSERT INTO staging.flat_sales (
  org_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  product_category,
  unit_price,
  quantity
)
SELECT
  'demo-company',
  'ORD-' || to_char(m.month_start, 'YYYYMM') || '-' || c.customer_id || '-' || p.product_id,
  m.month_start + ((row_number() OVER (ORDER BY m.month_start, c.customer_id, p.product_id) % 27)::int),
  c.customer_name,
  c.customer_email,
  c.customer_city,
  p.product_name,
  p.product_category,
  p.unit_price,
  1 + (EXTRACT(MONTH FROM m.month_start)::int % 3)
FROM months m
CROSS JOIN customers c
CROSS JOIN products p;

-- These rows intentionally break 1NF: one cell holds several products (and
-- categories). They give the 1NF migration something real to split.
INSERT INTO staging.flat_sales (
  org_id,
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  product_category,
  unit_price,
  quantity
) VALUES
  (
    'demo-company', 'ORD-MULTI-001', DATE '2026-03-15',
    'Ayesha Khan', 'ayesha.khan@example.com', 'Karachi',
    'Desk Lamp, Notebook', 'Lighting, Office', 4850.00, 2
  ),
  (
    'demo-company', 'ORD-MULTI-002', DATE '2026-08-04',
    'Bilal Ahmed', 'bilal.ahmed@example.com', 'Lahore',
    'USB Cable, Water Bottle', 'Electronics, Lifestyle', 2100.00, 1
  );
