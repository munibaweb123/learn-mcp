-- Forward fix for the customer-only trigger introduced in 0005.
--
-- 0005 has already been applied to the test branch, so it must not be edited.
-- This migration only replaces the trigger function; the trigger itself keeps
-- pointing at the new definition.
--
-- The original function treated "no source row for this organization" the same
-- as "a product source", which masked two more precise errors:
--   * a NULL org_id/source_id became 23514 instead of the NOT NULL 23502;
--   * a cross-tenant source reference became 23514 instead of the composite
--     foreign key's 23503.
-- A missing row is a referential problem, not a customer-only problem.

CREATE OR REPLACE FUNCTION identity.review_case_sources_customer_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  source_entity_type text;
BEGIN
  -- Let the NOT NULL constraints report missing tenant/source columns.
  IF NEW.org_id IS NULL OR NEW.source_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT s.entity_type
  INTO source_entity_type
  FROM identity.identity_sources s
  WHERE s.org_id = NEW.org_id
    AND s.source_id = NEW.source_id;

  -- No row: return and let the composite foreign key raise 23503.
  -- Customer: allowed. Product: rejected here.
  IF source_entity_type = 'product' THEN
    RAISE EXCEPTION 'review case sources must be customer identity sources'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
