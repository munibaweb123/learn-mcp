-- Forward-only correction: staging and 2NF product occurrences must agree.
--
-- 0015 is already applied and must not be edited. Its validator counted
-- sales_2nf.line_products, so a staging-only product change never changed the
-- count it checked. This migration replaces that one function, keeping every
-- 0015/P1.319 check (disposition, exactly one child, OLD/NEW identity, item
-- order/product, quarantine order) and adding an exact bidirectional
-- occurrence-set comparison against staging.
--
-- A validation function never writes. A staging change must therefore be
-- accompanied by the matching 2NF, registry and child corrections in the same
-- transaction, or the deferred check aborts the commit.

CREATE OR REPLACE FUNCTION sales.check_source_line_disposition(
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

  -- Staging is the raw evidence and 2NF is the normalized model. Compare the
  -- exact occurrence sets, both directions: (product_index, normalized name)
  -- against (product_index, product_key). Equal row counts are not enough,
  -- because an UPDATE can change identity without changing the count.
  IF EXISTS (
    SELECT 1
    FROM (
      SELECT p.org_id, p.line_id, p.product_index,
             lower(btrim(regexp_replace(p.product_name, '[[:space:]]+', ' ', 'g')))
      FROM staging.sales_line_products p
      WHERE p.org_id = p_org_id AND p.line_id = p_source_line_id
      EXCEPT
      SELECT lp.org_id, lp.source_line_id, lp.product_index, lp.product_key
      FROM sales_2nf.line_products lp
      WHERE lp.org_id = p_org_id AND lp.source_line_id = p_source_line_id
    ) staging_only
  ) OR EXISTS (
    SELECT 1
    FROM (
      SELECT lp.org_id, lp.source_line_id, lp.product_index, lp.product_key
      FROM sales_2nf.line_products lp
      WHERE lp.org_id = p_org_id AND lp.source_line_id = p_source_line_id
      EXCEPT
      SELECT p.org_id, p.line_id, p.product_index,
             lower(btrim(regexp_replace(p.product_name, '[[:space:]]+', ' ', 'g')))
      FROM staging.sales_line_products p
      WHERE p.org_id = p_org_id AND p.line_id = p_source_line_id
    ) two_nf_only
  ) THEN
    RAISE EXCEPTION
      'source line %.% has different staging and 2NF product occurrences',
      p_org_id, p_source_line_id
      USING ERRCODE = '23514';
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
