-- Forward fixes for two defects in the applied history.
--
-- 1. identity.assert_decision_integrity() (0008) used "old" and "neu" as SQL
--    aliases inside a PL/pgSQL trigger. "old" collides with the special OLD
--    record, and with the default plpgsql.variable_conflict = error PostgreSQL
--    raises SQLSTATE 42702 ("column reference old.org_id is ambiguous") for any
--    correction decision. The body below is unchanged except for the aliases.
--
-- 2. identity.assert_case_sources_case_open() (0011) locks the matching state
--    row with FOR SHARE. A transaction that inserts a source and then updates
--    the case state must upgrade to FOR NO KEY UPDATE, so two concurrent such
--    transactions can deadlock. FOR NO KEY UPDATE takes the stronger lock up
--    front: source inserters serialize per case and the upgrade cycle is gone.
--
-- 0001-0011 are applied history and must not be edited.

-- ---------------------------------------------------------------------------
-- Decision integrity: unambiguous correction aliases
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION identity.assert_decision_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  v_cases     integer;
  v_sources   integer;
  v_bad       integer;
BEGIN
  SELECT count(*) INTO v_cases
  FROM identity.review_decision_cases dc
  WHERE dc.org_id = NEW.org_id AND dc.decision_id = NEW.decision_id;

  SELECT count(*) INTO v_sources
  FROM identity.review_decision_sources ds
  WHERE ds.org_id = NEW.org_id AND ds.decision_id = NEW.decision_id;

  IF v_cases = 0 OR v_sources = 0 THEN
    RAISE EXCEPTION 'decision % has no sources or no cases', NEW.decision_id
      USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM identity.review_decision_cases dc
    WHERE dc.org_id = NEW.org_id AND dc.decision_id = NEW.decision_id
      AND dc.case_id = NEW.case_id
  ) THEN
    RAISE EXCEPTION 'decision % does not list its primary case',
      NEW.decision_id USING ERRCODE = '23514';
  END IF;

  -- Every source belongs to a case of this decision, and that case proposes a
  -- customer source.
  IF EXISTS (
    SELECT 1 FROM identity.review_decision_sources ds
    WHERE ds.org_id = NEW.org_id AND ds.decision_id = NEW.decision_id
      AND NOT EXISTS (
        SELECT 1
        FROM identity.review_decision_cases dc
        JOIN identity.review_case_sources cs
          ON cs.org_id = dc.org_id AND cs.case_id = dc.case_id
        JOIN identity.identity_sources src
          ON src.org_id = cs.org_id AND src.source_id = cs.source_id
        WHERE dc.org_id = NEW.org_id
          AND dc.decision_id = NEW.decision_id
          AND cs.source_id = ds.source_id
          AND src.entity_type = 'customer'
      )
  ) THEN
    RAISE EXCEPTION 'decision % has a source outside its customer-only cases',
      NEW.decision_id USING ERRCODE = '23514';
  END IF;

  -- confirm_same: exactly one target, equal to the header.
  IF NEW.decision_type = 'confirm_same' THEN
    IF NEW.target_customer_id IS NULL THEN
      RAISE EXCEPTION 'confirm_same decision % has no header target customer',
        NEW.decision_id USING ERRCODE = '23514';
    END IF;

    SELECT count(*) INTO v_bad
    FROM identity.review_decision_sources ds
    WHERE ds.org_id = NEW.org_id AND ds.decision_id = NEW.decision_id
      AND ds.target_customer_id IS DISTINCT FROM NEW.target_customer_id;
    IF v_bad > 0 THEN
      RAISE EXCEPTION 'confirm_same decision % has a source target different from its header',
        NEW.decision_id USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Coverage: all sources of every case must be in the decision, except a
  -- partial confirm_same, whose exact partition is checked by the partial
  -- trigger.
  IF NEW.decision_type <> 'confirm_same'
     OR NOT EXISTS (
       SELECT 1 FROM identity.review_case_state s
       JOIN identity.review_decision_cases dc
         ON dc.org_id = s.org_id AND dc.case_id = s.case_id
       WHERE dc.decision_id = NEW.decision_id
         AND s.status = 'partially_resolved'
         AND s.effective_decision_id = NEW.decision_id
     )
  THEN
    IF EXISTS (
      SELECT 1
      FROM identity.review_decision_cases dc
      JOIN identity.review_case_sources cs
        ON cs.org_id = dc.org_id AND cs.case_id = dc.case_id
      WHERE dc.org_id = NEW.org_id AND dc.decision_id = NEW.decision_id
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_decision_sources ds
          WHERE ds.org_id = NEW.org_id
            AND ds.decision_id = NEW.decision_id
            AND ds.source_id = cs.source_id
        )
    ) THEN
      RAISE EXCEPTION 'decision % does not cover every case source',
        NEW.decision_id USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Correction: exactly the superseded source and case sets.
  IF NEW.decision_type = 'correct_assignments' THEN
    IF NEW.supersedes_decision_id IS NULL THEN
      RAISE EXCEPTION 'correction % has no superseded decision', NEW.decision_id
        USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
      SELECT 1 FROM identity.review_decision_sources prev_source
      WHERE prev_source.org_id = NEW.org_id
        AND prev_source.decision_id = NEW.supersedes_decision_id
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_decision_sources next_source
          WHERE next_source.org_id = prev_source.org_id
            AND next_source.decision_id = NEW.decision_id
            AND next_source.source_id = prev_source.source_id
        )
    ) OR EXISTS (
      SELECT 1 FROM identity.review_decision_sources next_source
      WHERE next_source.org_id = NEW.org_id AND next_source.decision_id = NEW.decision_id
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_decision_sources prev_source
          WHERE prev_source.org_id = next_source.org_id
            AND prev_source.decision_id = NEW.supersedes_decision_id
            AND prev_source.source_id = next_source.source_id
        )
    ) THEN
      RAISE EXCEPTION 'correction % does not exactly cover the superseded sources',
        NEW.decision_id USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
      SELECT 1 FROM identity.review_decision_cases prev_case
      WHERE prev_case.org_id = NEW.org_id
        AND prev_case.decision_id = NEW.supersedes_decision_id
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_decision_cases next_case
          WHERE next_case.org_id = prev_case.org_id
            AND next_case.decision_id = NEW.decision_id
            AND next_case.case_id = prev_case.case_id
        )
    ) OR EXISTS (
      SELECT 1 FROM identity.review_decision_cases next_case
      WHERE next_case.org_id = NEW.org_id AND next_case.decision_id = NEW.decision_id
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_decision_cases prev_case
          WHERE prev_case.org_id = next_case.org_id
            AND prev_case.decision_id = NEW.supersedes_decision_id
            AND prev_case.case_id = next_case.case_id
        )
    ) THEN
      RAISE EXCEPTION 'correction % does not exactly cover the superseded cases',
        NEW.decision_id USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- Case-source open guard: take FOR NO KEY UPDATE instead of FOR SHARE
-- ---------------------------------------------------------------------------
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
  FOR NO KEY UPDATE;

  IF v_status IS NULL
     OR v_status NOT IN ('pending', 'in_review') THEN
    RAISE EXCEPTION 'case % is not open for new sources', NEW.case_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION identity.assert_decision_integrity() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_case_sources_case_open() FROM PUBLIC;
