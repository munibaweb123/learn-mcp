-- Order-item identity.
--
-- A surrogate key lets a manual item exist without a source line, while
-- imported items keep their exact registry relationship. 0016 is immutable:
-- its validator wrapper is replaced here; the migration itself is untouched.

ALTER TABLE sales.order_items
  ADD COLUMN order_item_id BIGINT GENERATED ALWAYS AS IDENTITY;

-- The old primary key was (org_id, order_id, source_line_id); no table
-- references it, so it can be replaced by the surrogate key. It must go before
-- source_line_id can become nullable: PostgreSQL refuses to drop NOT NULL from
-- a primary-key column (42P16).
ALTER TABLE sales.order_items
  DROP CONSTRAINT order_items_pkey;

ALTER TABLE sales.order_items
  ALTER COLUMN source_line_id DROP NOT NULL;

ALTER TABLE sales.order_items
  ADD CONSTRAINT order_items_pkey PRIMARY KEY (org_id, order_item_id);

-- A manual item has no source line, so the old unconditional unique
-- constraint becomes partial. Imported duplicates are still rejected.
ALTER TABLE sales.order_items
  DROP CONSTRAINT order_items_source_line_key;

CREATE UNIQUE INDEX order_items_source_line_key
  ON sales.order_items (org_id, source_line_id)
  WHERE source_line_id IS NOT NULL;

-- The primary key no longer serves order lookups.
CREATE INDEX order_items_order_idx
  ON sales.order_items (org_id, order_id);

-- An item must agree with its parent order: manual orders hold only manual
-- items, and imported orders only imported ones.
CREATE FUNCTION sales.assert_order_item_origin()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
  v_origin text;
BEGIN
  SELECT o.origin INTO v_origin
  FROM sales.orders o
  WHERE o.org_id = NEW.org_id AND o.order_id = NEW.order_id;

  IF v_origin IS NULL THEN
    RAISE EXCEPTION 'order item has no parent order'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.source_line_id IS NULL AND v_origin <> 'manual' THEN
    RAISE EXCEPTION 'a manual order item requires a manual order'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.source_line_id IS NOT NULL AND v_origin <> 'imported' THEN
    RAISE EXCEPTION 'an imported order item requires an imported order'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER order_items_origin
  BEFORE INSERT OR UPDATE ON sales.order_items
  FOR EACH ROW
  EXECUTE FUNCTION sales.assert_order_item_origin();

-- Origin is fixed at creation, so a parent cannot become inconsistent with
-- its items later.
CREATE FUNCTION sales.orders_origin_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.origin IS DISTINCT FROM OLD.origin THEN
    RAISE EXCEPTION 'an order origin cannot change'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER orders_origin_immutable
  BEFORE UPDATE ON sales.orders
  FOR EACH ROW
  EXECUTE FUNCTION sales.orders_origin_immutable();

-- 0016's validator assumed a non-null source line. Manual items skip it; the
-- foreign keys and the origin trigger validate them instead.
CREATE OR REPLACE FUNCTION sales.assert_source_line_disposition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.source_line_id IS NOT NULL THEN
    PERFORM sales.check_source_line_disposition(NEW.org_id, NEW.source_line_id);
  END IF;

  IF TG_OP = 'DELETE'
     OR (TG_OP = 'UPDATE'
       AND (OLD.org_id, OLD.source_line_id) IS DISTINCT FROM (NEW.org_id, NEW.source_line_id)) THEN
    IF OLD.source_line_id IS NOT NULL THEN
      PERFORM sales.check_source_line_disposition(OLD.org_id, OLD.source_line_id);
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION sales.assert_source_line_disposition() FROM PUBLIC;
