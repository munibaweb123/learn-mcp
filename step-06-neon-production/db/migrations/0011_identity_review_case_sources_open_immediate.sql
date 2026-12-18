-- Make the case-open rule an insert-time check.
--
-- 0008 is applied and must not be edited. The original trigger was a deferred
-- constraint trigger, so it re-checked a source inserted while the case was
-- open after the case might have legitimately become partially resolved or
-- closed in the same transaction. The rule is an insert-time rule.
--
-- Taking FOR SHARE on the matching case-state row also serializes this insert
-- with a concurrent case closure: the closure updates non-key state columns,
-- which takes FOR NO KEY UPDATE and conflicts with FOR SHARE. Two source
-- insertions both hold FOR SHARE and remain concurrent.
--
-- Service obligation: lock case-state rows at L2 before any L6 source lock.
-- This trigger's lock is already held by a service transaction that follows
-- that order, so it does not invert the global lock order.

DROP TRIGGER review_case_sources_open
ON identity.review_case_sources;

CREATE OR REPLACE FUNCTION identity.assert_case_sources_case_open()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
  v_status text;
BEGIN
  SELECT s.status
  INTO v_status
  FROM identity.review_case_state AS s
  WHERE s.org_id = NEW.org_id
    AND s.case_id = NEW.case_id
  FOR SHARE;

  IF v_status IS NULL
     OR v_status NOT IN ('pending', 'in_review') THEN
    RAISE EXCEPTION 'case % is not open for new sources', NEW.case_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER review_case_sources_open
  BEFORE INSERT ON identity.review_case_sources
  FOR EACH ROW
  EXECUTE FUNCTION identity.assert_case_sources_case_open();

REVOKE EXECUTE
ON FUNCTION identity.assert_case_sources_case_open()
FROM PUBLIC;
