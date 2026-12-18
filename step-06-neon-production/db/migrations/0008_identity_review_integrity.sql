-- Cross-table integrity and concurrency protections for the identity review
-- workflow.
--
-- This migration adds only validation triggers and append-only guards. It does
-- not lock rows, take advisory locks or write data from a validation function.
-- Serialization stays in the service transaction with the approved order:
--   L0 idempotency reservation, L1 per-org advisory lock, L2 case state,
--   L3 superseded decision, L4 customers, L5 merge state (P6 only),
--   L6 source-keyed rows, L7 merge/reversal (P6 only).
-- P1 never acquires L5 or L7.
--
-- Deferred constraint triggers validate the committed state. They do not
-- serialize concurrent transactions; row locks, expected versions and unique
-- indexes do. Every function is SECURITY INVOKER, fixes its search_path and
-- schema-qualifies every reference.
--
-- 0008 runs before 0010. It must not reference review_case_sources.entity_type,
-- review_case_sources_customer_source_fk, or the customer-only trigger
-- function, because 0010 introduces or removes them later.

-- ---------------------------------------------------------------------------
-- Idempotency and decision final-state consistency
-- ---------------------------------------------------------------------------
CREATE FUNCTION identity.assert_idempotency_final()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  v_status text;
BEGIN
  -- Read the current row. The deferred INSERT event still carries the original
  -- in_progress NEW record even when a later UPDATE finalized the reservation.
  SELECT k.status INTO v_status
  FROM identity.idempotency_keys k
  WHERE k.org_id = NEW.org_id AND k.key_digest = NEW.key_digest;

  IF v_status IS NULL THEN
    RAISE EXCEPTION 'idempotency reservation disappeared before commit'
      USING ERRCODE = '23514';
  END IF;

  IF v_status = 'in_progress' THEN
    RAISE EXCEPTION 'idempotency reservation is still in_progress at commit'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER idempotency_keys_final_at_commit
  AFTER INSERT OR UPDATE ON identity.idempotency_keys
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION identity.assert_idempotency_final();

CREATE FUNCTION identity.assert_decision_reservation_succeeded()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  v_status text;
BEGIN
  SELECT k.status INTO v_status
  FROM identity.idempotency_keys k
  WHERE k.org_id = NEW.org_id
    AND k.key_digest = NEW.idempotency_key_digest;

  IF v_status IS DISTINCT FROM 'succeeded' THEN
    RAISE EXCEPTION
      'decision % requires a succeeded idempotency reservation', NEW.decision_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER review_decisions_reservation_succeeded
  AFTER INSERT ON identity.review_decisions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION identity.assert_decision_reservation_succeeded();

-- ---------------------------------------------------------------------------
-- Case-state existence: covers case INSERT, state DELETE and state UPDATE
-- ---------------------------------------------------------------------------
-- For a key UPDATE both OLD and NEW cases are checked against the final
-- transaction state. A delete followed by a valid replacement passes; a bare
-- delete or a key move that abandons the old case fails at commit.
CREATE FUNCTION identity.assert_case_state_coverage()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  v_old_org   text;
  v_old_case  bigint;
  v_new_org   text;
  v_new_case  bigint;
  v_count     integer;
BEGIN
  IF TG_TABLE_NAME = 'review_cases' THEN
    v_new_org := NEW.org_id;
    v_new_case := NEW.case_id;
  ELSIF TG_OP = 'DELETE' THEN
    v_old_org := OLD.org_id;
    v_old_case := OLD.case_id;
  ELSE
    v_old_org := OLD.org_id;
    v_old_case := OLD.case_id;
    v_new_org := NEW.org_id;
    v_new_case := NEW.case_id;
  END IF;

  IF v_old_case IS NOT NULL THEN
    SELECT count(*) INTO v_count
    FROM identity.review_case_state s
    WHERE s.org_id = v_old_org AND s.case_id = v_old_case;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'case % must keep exactly one state row', v_old_case
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF v_new_case IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM identity.review_cases c
      WHERE c.org_id = v_new_org AND c.case_id = v_new_case
    ) THEN
      RAISE EXCEPTION 'case % does not exist', v_new_case
        USING ERRCODE = '23514';
    END IF;

    SELECT count(*) INTO v_count
    FROM identity.review_case_state s
    WHERE s.org_id = v_new_org AND s.case_id = v_new_case;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'case % must have exactly one state row', v_new_case
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER review_cases_have_state
  AFTER INSERT ON identity.review_cases
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION identity.assert_case_state_coverage();

CREATE CONSTRAINT TRIGGER review_case_state_coverage
  AFTER UPDATE OR DELETE ON identity.review_case_state
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION identity.assert_case_state_coverage();

-- ---------------------------------------------------------------------------
-- Case state must match its effective decision
-- ---------------------------------------------------------------------------
CREATE FUNCTION identity.assert_case_state_consistency()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  v_type      text;
  v_target    bigint;
  v_expected  text;
  v_missing   integer;
BEGIN
  IF NEW.effective_decision_id IS NULL THEN
    RETURN NULL; -- the CHECK already limits this to pending/in_review
  END IF;

  SELECT d.decision_type, d.target_customer_id
  INTO v_type, v_target
  FROM identity.review_decisions d
  WHERE d.org_id = NEW.org_id AND d.decision_id = NEW.effective_decision_id;

  v_expected := CASE NEW.status
    WHEN 'partially_resolved' THEN 'confirm_same'
    WHEN 'confirmed' THEN 'confirm_same'
    WHEN 'confirmed_distinct' THEN 'confirm_distinct'
    WHEN 'no_merge' THEN 'no_merge'
    WHEN 'rejected' THEN 'reject_candidate'
    WHEN 'corrected' THEN 'correct_assignments'
    ELSE NULL
  END;

  IF v_expected IS NULL OR v_type IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION
      'case state % status does not match its effective decision type',
      NEW.case_id
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1 FROM identity.review_decisions s
    WHERE s.org_id = NEW.org_id
      AND s.supersedes_decision_id = NEW.effective_decision_id
  ) THEN
    RAISE EXCEPTION 'case state % references a superseded decision', NEW.case_id
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'confirmed' THEN
    SELECT count(*) INTO v_missing
    FROM identity.review_case_sources cs
    WHERE cs.org_id = NEW.org_id AND cs.case_id = NEW.case_id
      AND NOT EXISTS (
        SELECT 1 FROM identity.review_decision_sources ds
        WHERE ds.org_id = NEW.org_id
          AND ds.decision_id = NEW.effective_decision_id
          AND ds.source_id = cs.source_id
          AND ds.target_customer_id IS NOT DISTINCT FROM v_target
      );
    IF v_missing > 0 THEN
      RAISE EXCEPTION 'confirmed case % has sources outside its decision',
        NEW.case_id USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER review_case_state_consistency
  AFTER INSERT OR UPDATE ON identity.review_case_state
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION identity.assert_case_state_consistency();

-- ---------------------------------------------------------------------------
-- Superseded decisions must leave every projection
-- ---------------------------------------------------------------------------
CREATE FUNCTION identity.assert_supersession_projection()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.supersedes_decision_id IS NULL THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM identity.review_case_state s
    WHERE s.org_id = NEW.org_id
      AND s.effective_decision_id = NEW.supersedes_decision_id
  ) THEN
    RAISE EXCEPTION 'case state still references superseded decision %',
      NEW.supersedes_decision_id USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1 FROM identity.customer_resolutions r
    WHERE r.org_id = NEW.org_id AND r.decision_id = NEW.supersedes_decision_id
  ) THEN
    RAISE EXCEPTION 'customer resolution still references superseded decision %',
      NEW.supersedes_decision_id USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER review_decision_supersession_projection
  AFTER INSERT ON identity.review_decisions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION identity.assert_supersession_projection();

CREATE FUNCTION identity.assert_resolution_not_superseded()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM identity.review_decisions s
    WHERE s.org_id = NEW.org_id
      AND s.supersedes_decision_id = NEW.decision_id
  ) THEN
    RAISE EXCEPTION 'customer resolution references a superseded decision'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER customer_resolutions_not_superseded
  AFTER INSERT OR UPDATE ON identity.customer_resolutions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION identity.assert_resolution_not_superseded();

-- ---------------------------------------------------------------------------
-- Decision completeness
-- ---------------------------------------------------------------------------
CREATE FUNCTION identity.assert_decision_integrity()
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
      SELECT 1 FROM identity.review_decision_sources old
      WHERE old.org_id = NEW.org_id
        AND old.decision_id = NEW.supersedes_decision_id
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_decision_sources neu
          WHERE neu.org_id = old.org_id
            AND neu.decision_id = NEW.decision_id
            AND neu.source_id = old.source_id
        )
    ) OR EXISTS (
      SELECT 1 FROM identity.review_decision_sources neu
      WHERE neu.org_id = NEW.org_id AND neu.decision_id = NEW.decision_id
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_decision_sources old
          WHERE old.org_id = neu.org_id
            AND old.decision_id = NEW.supersedes_decision_id
            AND old.source_id = neu.source_id
        )
    ) THEN
      RAISE EXCEPTION 'correction % does not exactly cover the superseded sources',
        NEW.decision_id USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
      SELECT 1 FROM identity.review_decision_cases old
      WHERE old.org_id = NEW.org_id
        AND old.decision_id = NEW.supersedes_decision_id
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_decision_cases neu
          WHERE neu.org_id = old.org_id
            AND neu.decision_id = NEW.decision_id
            AND neu.case_id = old.case_id
        )
    ) OR EXISTS (
      SELECT 1 FROM identity.review_decision_cases neu
      WHERE neu.org_id = NEW.org_id AND neu.decision_id = NEW.decision_id
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_decision_cases old
          WHERE old.org_id = neu.org_id
            AND old.decision_id = NEW.supersedes_decision_id
            AND old.case_id = neu.case_id
        )
    ) THEN
      RAISE EXCEPTION 'correction % does not exactly cover the superseded cases',
        NEW.decision_id USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER review_decision_integrity
  AFTER INSERT ON identity.review_decisions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION identity.assert_decision_integrity();

CREATE FUNCTION identity.assert_distinct_partitions()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.decision_type <> 'confirm_distinct' THEN
    RETURN NULL;
  END IF;

  -- Resolved sources inside one partition must agree on their customer.
  IF EXISTS (
    SELECT 1
    FROM (
      SELECT ds.partition_index, count(DISTINCT r.customer_id) AS customers
      FROM identity.review_decision_sources ds
      JOIN identity.customer_resolutions r
        ON r.org_id = ds.org_id AND r.source_id = ds.source_id
      WHERE ds.org_id = NEW.org_id AND ds.decision_id = NEW.decision_id
      GROUP BY ds.partition_index
    ) p
    WHERE p.customers > 1
  ) THEN
    RAISE EXCEPTION 'a distinct partition contains different customers'
      USING ERRCODE = '23514';
  END IF;

  -- One customer must not appear in two partitions.
  IF EXISTS (
    SELECT 1
    FROM (
      SELECT r.customer_id, count(DISTINCT ds.partition_index) AS partitions
      FROM identity.review_decision_sources ds
      JOIN identity.customer_resolutions r
        ON r.org_id = ds.org_id AND r.source_id = ds.source_id
      WHERE ds.org_id = NEW.org_id AND ds.decision_id = NEW.decision_id
      GROUP BY r.customer_id
    ) x
    WHERE x.partitions > 1
  ) THEN
    RAISE EXCEPTION 'one customer appears in more than one distinct partition'
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER review_distinct_partitions
  AFTER INSERT ON identity.review_decisions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.decision_type = 'confirm_distinct')
  EXECUTE FUNCTION identity.assert_distinct_partitions();

-- ---------------------------------------------------------------------------
-- Partial confirmation
-- ---------------------------------------------------------------------------
CREATE FUNCTION identity.assert_partial_for_org(p_org text)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  v_state  record;
  v_child  bigint;
  v_count  integer;
  v_bad    integer;
BEGIN
  FOR v_state IN
    SELECT s.org_id, s.case_id, s.effective_decision_id
    FROM identity.review_case_state s
    WHERE s.org_id = p_org AND s.status = 'partially_resolved'
  LOOP
    SELECT count(*) INTO v_count
    FROM identity.review_decision_cases dc
    WHERE dc.org_id = v_state.org_id
      AND dc.decision_id = v_state.effective_decision_id;
    IF v_count <> 2 THEN
      RAISE EXCEPTION 'partial decision % must touch exactly two cases',
        v_state.effective_decision_id USING ERRCODE = '23514';
    END IF;

    -- The decision's primary case must be the partially resolved parent, not
    -- merely one of the two cases.
    IF NOT EXISTS (
      SELECT 1 FROM identity.review_decisions d
      WHERE d.org_id = v_state.org_id
        AND d.decision_id = v_state.effective_decision_id
        AND d.case_id = v_state.case_id
    ) THEN
      RAISE EXCEPTION 'partial decision % primary case is not its parent',
        v_state.effective_decision_id USING ERRCODE = '23514';
    END IF;

    SELECT count(*) INTO v_count
    FROM identity.review_decision_cases dc
    JOIN identity.review_cases r
      ON r.org_id = dc.org_id AND r.case_id = dc.case_id
    WHERE dc.org_id = v_state.org_id
      AND dc.decision_id = v_state.effective_decision_id
      AND r.parent_case_id = v_state.case_id;
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'partial decision % must have one residual child of its parent',
        v_state.effective_decision_id USING ERRCODE = '23514';
    END IF;

    SELECT r.case_id INTO v_child
    FROM identity.review_decision_cases dc
    JOIN identity.review_cases r
      ON r.org_id = dc.org_id AND r.case_id = dc.case_id
    WHERE dc.org_id = v_state.org_id
      AND dc.decision_id = v_state.effective_decision_id
      AND r.parent_case_id = v_state.case_id
    LIMIT 1;

    IF NOT EXISTS (
      SELECT 1 FROM identity.review_case_state cs
      WHERE cs.org_id = v_state.org_id AND cs.case_id = v_child
    ) THEN
      RAISE EXCEPTION 'partial child % has no state row', v_child
        USING ERRCODE = '23514';
    END IF;

    SELECT count(*) INTO v_count
    FROM identity.review_decision_residuals r
    WHERE r.org_id = v_state.org_id
      AND r.decision_id = v_state.effective_decision_id;
    IF v_count = 0 THEN
      RAISE EXCEPTION 'partial decision % has no residual rows',
        v_state.effective_decision_id USING ERRCODE = '23514';
    END IF;

    SELECT count(*) INTO v_bad
    FROM identity.review_decision_residuals r
    WHERE r.org_id = v_state.org_id
      AND r.decision_id = v_state.effective_decision_id
      AND r.child_case_id <> v_child;
    IF v_bad > 0 THEN
      RAISE EXCEPTION 'partial residual points at the wrong child case'
        USING ERRCODE = '23514';
    END IF;

    -- Child case sources equal the residual set exactly.
    IF EXISTS (
      SELECT 1 FROM identity.review_case_sources cs
      WHERE cs.org_id = v_state.org_id AND cs.case_id = v_child
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_decision_residuals r
          WHERE r.org_id = cs.org_id
            AND r.decision_id = v_state.effective_decision_id
            AND r.source_id = cs.source_id
        )
    ) OR EXISTS (
      SELECT 1 FROM identity.review_decision_residuals r
      WHERE r.org_id = v_state.org_id
        AND r.decision_id = v_state.effective_decision_id
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_case_sources cs
          WHERE cs.org_id = r.org_id AND cs.case_id = v_child
            AND cs.source_id = r.source_id
        )
    ) THEN
      RAISE EXCEPTION 'partial child sources do not match its residual rows'
        USING ERRCODE = '23514';
    END IF;

    -- Confirmed and residual sets are disjoint.
    IF EXISTS (
      SELECT 1 FROM identity.review_decision_sources ds
      JOIN identity.review_decision_residuals r
        ON r.org_id = ds.org_id
       AND r.decision_id = ds.decision_id
       AND r.source_id = ds.source_id
      WHERE ds.org_id = v_state.org_id
        AND ds.decision_id = v_state.effective_decision_id
    ) THEN
      RAISE EXCEPTION 'partial decision lists a source as both confirmed and residual'
        USING ERRCODE = '23514';
    END IF;

    -- Their union equals the parent case sources, and neither set is outside.
    IF EXISTS (
      SELECT 1 FROM identity.review_case_sources pcs
      WHERE pcs.org_id = v_state.org_id AND pcs.case_id = v_state.case_id
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_decision_sources ds
          WHERE ds.org_id = pcs.org_id
            AND ds.decision_id = v_state.effective_decision_id
            AND ds.source_id = pcs.source_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_decision_residuals r
          WHERE r.org_id = pcs.org_id
            AND r.decision_id = v_state.effective_decision_id
            AND r.source_id = pcs.source_id
        )
    ) THEN
      RAISE EXCEPTION 'partial decision does not cover every parent source'
        USING ERRCODE = '23514';
    END IF;

    -- Every confirmed and residual source must belong to the parent case.
    IF EXISTS (
      SELECT 1 FROM identity.review_decision_sources ds
      WHERE ds.org_id = v_state.org_id
        AND ds.decision_id = v_state.effective_decision_id
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_case_sources pcs
          WHERE pcs.org_id = ds.org_id
            AND pcs.case_id = v_state.case_id
            AND pcs.source_id = ds.source_id)
    ) THEN
      RAISE EXCEPTION 'partial confirmed source is not in the parent case'
        USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
      SELECT 1 FROM identity.review_decision_residuals r
      WHERE r.org_id = v_state.org_id
        AND r.decision_id = v_state.effective_decision_id
        AND NOT EXISTS (
          SELECT 1 FROM identity.review_case_sources pcs
          WHERE pcs.org_id = r.org_id
            AND pcs.case_id = v_state.case_id
            AND pcs.source_id = r.source_id)
    ) THEN
      RAISE EXCEPTION 'partial residual source is not in the parent case'
        USING ERRCODE = '23514';
    END IF;

    -- Guard transfer and the child's initial version are transactional facts,
    -- not permanent ones: a later legitimate review can re-open a source or
    -- advance the child. They are enforced by the service transaction under
    -- L1/L2/L6 and tested immediately after the operation, not re-checked here.
  END LOOP;

  -- Only a decision still in force needs a partial parent state. A superseded
  -- partial decision keeps its residual rows as history.
  IF EXISTS (
    SELECT 1 FROM identity.review_decision_residuals r
    WHERE r.org_id = p_org
      AND NOT EXISTS (
      SELECT 1 FROM identity.review_case_state s
      WHERE s.org_id = r.org_id
        AND s.status = 'partially_resolved'
        AND s.effective_decision_id = r.decision_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM identity.review_decisions s2
      WHERE s2.org_id = r.org_id
        AND s2.supersedes_decision_id = r.decision_id
    )
  ) THEN
    RAISE EXCEPTION 'residual rows exist without a partial parent state'
      USING ERRCODE = '23514';
  END IF;

  RETURN;
END;
$$;

CREATE FUNCTION identity.assert_partial_confirmation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM identity.assert_partial_for_org(NEW.org_id);
  END IF;

  IF TG_OP = 'DELETE'
     OR (TG_OP = 'UPDATE' AND OLD.org_id IS DISTINCT FROM NEW.org_id) THEN
    PERFORM identity.assert_partial_for_org(OLD.org_id);
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER review_partial_from_decisions
  AFTER INSERT ON identity.review_decisions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_partial_confirmation();

CREATE CONSTRAINT TRIGGER review_partial_from_decision_cases
  AFTER INSERT ON identity.review_decision_cases
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_partial_confirmation();

CREATE CONSTRAINT TRIGGER review_partial_from_residuals
  AFTER INSERT OR DELETE ON identity.review_decision_residuals
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_partial_confirmation();

CREATE CONSTRAINT TRIGGER review_partial_from_case_state
  AFTER INSERT OR UPDATE OR DELETE ON identity.review_case_state
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_partial_confirmation();

CREATE CONSTRAINT TRIGGER review_partial_from_guard
  AFTER INSERT OR UPDATE OR DELETE ON identity.review_open_case_sources
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_partial_confirmation();

CREATE CONSTRAINT TRIGGER review_partial_from_case_sources
  AFTER INSERT ON identity.review_case_sources
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_partial_confirmation();

-- ---------------------------------------------------------------------------
-- Open-case guard consistency
-- ---------------------------------------------------------------------------
CREATE FUNCTION identity.assert_open_case_guard_for_org(p_org text)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM identity.review_open_case_sources g
    LEFT JOIN identity.review_case_state s
      ON s.org_id = g.org_id AND s.case_id = g.case_id
    LEFT JOIN identity.review_case_sources cs
      ON cs.org_id = g.org_id AND cs.case_id = g.case_id
     AND cs.source_id = g.source_id
    WHERE g.org_id = p_org
      AND (s.case_id IS NULL
        OR s.status NOT IN ('pending', 'in_review')
        OR cs.source_id IS NULL)
  ) THEN
    RAISE EXCEPTION 'open-case guard does not match an open case source'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM identity.review_case_sources cs
    JOIN identity.review_case_state s
      ON s.org_id = cs.org_id AND s.case_id = cs.case_id
    LEFT JOIN identity.review_open_case_sources g
      ON g.org_id = cs.org_id AND g.source_id = cs.source_id
    WHERE cs.org_id = p_org
      AND s.status IN ('pending', 'in_review')
      AND (g.source_id IS NULL OR g.case_id <> cs.case_id)
  ) THEN
    RAISE EXCEPTION 'an open case source has no matching guard row'
      USING ERRCODE = '23514';
  END IF;

  RETURN;
END;
$$;

CREATE FUNCTION identity.assert_open_case_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM identity.assert_open_case_guard_for_org(NEW.org_id);
  END IF;

  IF TG_OP = 'DELETE'
     OR (TG_OP = 'UPDATE' AND OLD.org_id IS DISTINCT FROM NEW.org_id) THEN
    PERFORM identity.assert_open_case_guard_for_org(OLD.org_id);
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER review_guard_from_guard
  AFTER INSERT OR UPDATE OR DELETE ON identity.review_open_case_sources
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_open_case_guard();

CREATE CONSTRAINT TRIGGER review_guard_from_case_state
  AFTER INSERT OR UPDATE OR DELETE ON identity.review_case_state
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_open_case_guard();

CREATE CONSTRAINT TRIGGER review_guard_from_case_sources
  AFTER INSERT ON identity.review_case_sources
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_open_case_guard();

-- ---------------------------------------------------------------------------
-- Case sources may only be added while the case is open
-- ---------------------------------------------------------------------------
CREATE FUNCTION identity.assert_case_sources_case_open()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM identity.review_case_state s
    WHERE s.org_id = NEW.org_id
      AND s.case_id = NEW.case_id
      AND s.status IN ('pending', 'in_review')
  ) THEN
    RAISE EXCEPTION 'case % is not open for new sources', NEW.case_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER review_case_sources_open
  AFTER INSERT ON identity.review_case_sources
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION identity.assert_case_sources_case_open();

-- ---------------------------------------------------------------------------
-- Decision children belong to the creating transaction only
-- ---------------------------------------------------------------------------
CREATE FUNCTION identity.assert_decision_child_open_reservation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  v_status text;
  v_key    text;
BEGIN
  SELECT d.idempotency_key_digest INTO v_key
  FROM identity.review_decisions d
  WHERE d.org_id = NEW.org_id AND d.decision_id = NEW.decision_id;

  SELECT k.status INTO v_status
  FROM identity.idempotency_keys k
  WHERE k.org_id = NEW.org_id AND k.key_digest = v_key;

  IF v_status IS DISTINCT FROM 'in_progress' THEN
    RAISE EXCEPTION 'decision children can only be added while its reservation is in progress'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER review_decision_sources_open_reservation
  BEFORE INSERT ON identity.review_decision_sources
  FOR EACH ROW
  EXECUTE FUNCTION identity.assert_decision_child_open_reservation();

CREATE TRIGGER review_decision_cases_open_reservation
  BEFORE INSERT ON identity.review_decision_cases
  FOR EACH ROW
  EXECUTE FUNCTION identity.assert_decision_child_open_reservation();

-- ---------------------------------------------------------------------------
-- Append-only case and case-source history
-- ---------------------------------------------------------------------------
CREATE TRIGGER review_cases_append_only
  BEFORE UPDATE OR DELETE ON identity.review_cases
  FOR EACH ROW
  EXECUTE FUNCTION identity.review_history_append_only();

CREATE TRIGGER review_case_sources_append_only
  BEFORE UPDATE OR DELETE ON identity.review_case_sources
  FOR EACH ROW
  EXECUTE FUNCTION identity.review_history_append_only();

-- Revoke direct execution of the validation functions from PUBLIC. Trigger
-- invocation does not depend on the caller holding EXECUTE.
REVOKE EXECUTE ON FUNCTION identity.assert_idempotency_final() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_decision_reservation_succeeded() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_case_state_coverage() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_case_state_consistency() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_supersession_projection() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_resolution_not_superseded() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_decision_integrity() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_distinct_partitions() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_partial_confirmation() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_partial_for_org(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_open_case_guard() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_open_case_guard_for_org(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_case_sources_case_open() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.assert_decision_child_open_reservation() FROM PUBLIC;
