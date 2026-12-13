-- Idempotency reservations and immutable review decisions.
--
-- This is the second identity-review migration. It records who decided what,
-- and makes a retried request return the first result instead of running twice.
-- It creates no customer resolutions and no case state: those belong to 0007.
--
-- Every key starts with org_id and every foreign key carries org_id on both
-- sides. The organization lives in D1 (Better Auth), so org_id has no database
-- foreign key here.
--
-- Cross-table policy guards (confirm_same target equality, decision requires a
-- succeeded reservation, correction coverage) are deferred to 0008 as planned.

CREATE TABLE identity.idempotency_keys (
  org_id          TEXT        NOT NULL,
  key_digest      TEXT        NOT NULL,
  request_hash    TEXT        NOT NULL,
  operation       TEXT        NOT NULL,
  status          TEXT        NOT NULL DEFAULT 'in_progress',
  reason_code     TEXT,
  created_case_id BIGINT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ,

  CONSTRAINT idempotency_keys_pkey PRIMARY KEY (org_id, key_digest),

  -- The operation is part of the key a decision references, so a decision can
  -- never borrow a reservation made for a different operation.
  CONSTRAINT idempotency_keys_org_key_operation_key
    UNIQUE (org_id, key_digest, operation),

  CONSTRAINT idempotency_keys_created_case_fk
    FOREIGN KEY (org_id, created_case_id)
    REFERENCES identity.review_cases (org_id, case_id),

  CONSTRAINT idempotency_keys_key_digest_check
    CHECK (key_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT idempotency_keys_request_hash_check
    CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT idempotency_keys_operation_check
    CHECK (operation IN (
      'case_create', 'confirm_same', 'confirm_distinct',
      'no_merge', 'reject_candidate', 'correct_assignments')),

  CONSTRAINT idempotency_keys_status_check
    CHECK (status IN ('in_progress', 'succeeded', 'rejected')),

  -- The whole state machine in one rule. An in-progress row has no result; a
  -- final row has a result of exactly the right shape; a rejected row never
  -- created a case.
  CONSTRAINT idempotency_keys_state_check CHECK (
    (status = 'in_progress'
      AND completed_at IS NULL
      AND reason_code IS NULL
      AND created_case_id IS NULL)
    OR (status = 'succeeded'
      AND completed_at IS NOT NULL
      AND reason_code IS NULL
      AND ((operation = 'case_create' AND created_case_id IS NOT NULL)
        OR (operation <> 'case_create' AND created_case_id IS NULL)))
    OR (status = 'rejected'
      AND completed_at IS NOT NULL
      AND reason_code IS NOT NULL
      AND created_case_id IS NULL)
  )
);

CREATE INDEX idempotency_keys_created_case_idx
  ON identity.idempotency_keys (org_id, created_case_id);

CREATE INDEX idempotency_keys_in_progress_idx
  ON identity.idempotency_keys (org_id)
  WHERE status = 'in_progress';

COMMENT ON TABLE identity.idempotency_keys IS
  'One durable result per tenant-scoped request key. The raw client key is never stored, only its SHA-256 digest.';

CREATE TABLE identity.review_decisions (
  org_id                 TEXT        NOT NULL,
  decision_id            BIGINT      GENERATED ALWAYS AS IDENTITY,
  case_id                BIGINT      NOT NULL,
  decision_type          TEXT        NOT NULL,
  target_customer_id     BIGINT,
  idempotency_key_digest TEXT        NOT NULL,
  expected_version       INTEGER     NOT NULL,
  supersedes_decision_id BIGINT,
  reason                 TEXT        NOT NULL,
  decided_by             TEXT        NOT NULL,
  role_snapshot          TEXT        NOT NULL,
  auth_checked_at        TIMESTAMPTZ NOT NULL,
  decided_at             TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT review_decisions_pkey PRIMARY KEY (org_id, decision_id),

  -- One reservation produces at most one decision.
  CONSTRAINT review_decisions_idempotency_key
    UNIQUE (org_id, idempotency_key_digest),

  -- Target of the decision-source foreign key that repeats the type.
  CONSTRAINT review_decisions_id_type_key
    UNIQUE (org_id, decision_id, decision_type),

  -- Target of the future resolution provenance key.
  CONSTRAINT review_decisions_id_target_key
    UNIQUE (org_id, decision_id, target_customer_id),

  CONSTRAINT review_decisions_case_fk
    FOREIGN KEY (org_id, case_id)
    REFERENCES identity.review_cases (org_id, case_id),

  CONSTRAINT review_decisions_supersedes_fk
    FOREIGN KEY (org_id, supersedes_decision_id)
    REFERENCES identity.review_decisions (org_id, decision_id),

  -- The operation on the reservation must equal the decision type.
  CONSTRAINT review_decisions_idempotency_fk
    FOREIGN KEY (org_id, idempotency_key_digest, decision_type)
    REFERENCES identity.idempotency_keys (org_id, key_digest, operation),

  CONSTRAINT review_decisions_target_customer_fk
    FOREIGN KEY (org_id, target_customer_id)
    REFERENCES identity.customers (org_id, customer_id),

  CONSTRAINT review_decisions_type_check
    CHECK (decision_type IN (
      'confirm_same', 'confirm_distinct', 'no_merge',
      'reject_candidate', 'correct_assignments')),

  CONSTRAINT review_decisions_expected_version_check
    CHECK (expected_version >= 0),

  CONSTRAINT review_decisions_reason_check
    CHECK (reason ~ '[^[:space:]]'),

  CONSTRAINT review_decisions_supersedes_not_self_check
    CHECK (supersedes_decision_id IS NULL
      OR supersedes_decision_id <> decision_id),

  -- Only confirm_same has a header target. Corrections carry per-source
  -- targets instead, because one header target cannot express detach.
  CONSTRAINT review_decisions_target_check CHECK (
    (decision_type = 'confirm_same' AND target_customer_id IS NOT NULL)
    OR (decision_type <> 'confirm_same' AND target_customer_id IS NULL)
  ),

  CONSTRAINT review_decisions_correction_supersedes_check
    CHECK (decision_type <> 'correct_assignments'
      OR supersedes_decision_id IS NOT NULL)
);

CREATE UNIQUE INDEX review_decisions_supersedes_key
  ON identity.review_decisions (org_id, supersedes_decision_id)
  WHERE supersedes_decision_id IS NOT NULL;

CREATE INDEX review_decisions_case_idx
  ON identity.review_decisions (org_id, case_id);

CREATE INDEX review_decisions_target_customer_idx
  ON identity.review_decisions (org_id, target_customer_id);

COMMENT ON TABLE identity.review_decisions IS
  'Immutable human review judgments. A correction is a new row that supersedes an older one; history is never rewritten.';
COMMENT ON COLUMN identity.review_decisions.idempotency_key_digest IS
  'SHA-256 digest of the client request key. The raw key is never stored.';

-- The parent key for every customer-only source reference. It is created here,
-- the earliest migration that needs it, and reused by 0007 and 0010.
ALTER TABLE identity.identity_sources
  ADD CONSTRAINT identity_sources_org_source_entity_key
  UNIQUE (org_id, source_id, entity_type);

CREATE TABLE identity.review_decision_sources (
  org_id             TEXT    NOT NULL,
  decision_id        BIGINT  NOT NULL,
  decision_type      TEXT    NOT NULL,
  source_id          BIGINT  NOT NULL,
  entity_type        TEXT    NOT NULL DEFAULT 'customer',
  target_customer_id BIGINT,
  partition_index    INTEGER,

  CONSTRAINT review_decision_sources_pkey
    PRIMARY KEY (org_id, decision_id, source_id),

  -- Target of the future customer_resolutions provenance key.
  CONSTRAINT review_decision_sources_target_key
    UNIQUE (org_id, decision_id, source_id, target_customer_id),

  -- Repeating the type lets the payload rules be declarative.
  CONSTRAINT review_decision_sources_decision_fk
    FOREIGN KEY (org_id, decision_id, decision_type)
    REFERENCES identity.review_decisions (org_id, decision_id, decision_type),

  -- Declarative customer-only guarantee: the child claims customer and the
  -- parent key verifies the source really is one.
  CONSTRAINT review_decision_sources_customer_source_fk
    FOREIGN KEY (org_id, source_id, entity_type)
    REFERENCES identity.identity_sources (org_id, source_id, entity_type),

  CONSTRAINT review_decision_sources_target_customer_fk
    FOREIGN KEY (org_id, target_customer_id)
    REFERENCES identity.customers (org_id, customer_id),

  CONSTRAINT review_decision_sources_partition_check
    CHECK (partition_index IS NULL OR partition_index > 0),

  CONSTRAINT review_decision_sources_entity_type_check
    CHECK (entity_type = 'customer'),

  -- What each decision type may record per source:
  --   confirm_same        one customer, no partition
  --   confirm_distinct    no customer, an explicit partition
  --   no_merge/reject     nothing
  --   correct_assignments a customer or NULL (detach), no partition
  CONSTRAINT review_decision_sources_payload_check CHECK (
    (decision_type = 'confirm_same'
      AND target_customer_id IS NOT NULL
      AND partition_index IS NULL)
    OR (decision_type = 'confirm_distinct'
      AND target_customer_id IS NULL
      AND partition_index IS NOT NULL)
    OR (decision_type IN ('no_merge', 'reject_candidate')
      AND target_customer_id IS NULL
      AND partition_index IS NULL)
    OR (decision_type = 'correct_assignments'
      AND partition_index IS NULL)
  )
);

CREATE INDEX review_decision_sources_source_idx
  ON identity.review_decision_sources (org_id, source_id);

CREATE INDEX review_decision_sources_target_customer_idx
  ON identity.review_decision_sources (org_id, target_customer_id);

COMMENT ON TABLE identity.review_decision_sources IS
  'Immutable per-source effect of a decision. For corrections, a NULL target is an explicit detach.';

CREATE TABLE identity.review_decision_cases (
  org_id      TEXT   NOT NULL,
  decision_id BIGINT NOT NULL,
  case_id     BIGINT NOT NULL,

  CONSTRAINT review_decision_cases_pkey
    PRIMARY KEY (org_id, decision_id, case_id),

  -- Target of the future case-state effective-decision key.
  CONSTRAINT review_decision_cases_case_decision_key
    UNIQUE (org_id, case_id, decision_id),

  CONSTRAINT review_decision_cases_decision_fk
    FOREIGN KEY (org_id, decision_id)
    REFERENCES identity.review_decisions (org_id, decision_id),

  CONSTRAINT review_decision_cases_case_fk
    FOREIGN KEY (org_id, case_id)
    REFERENCES identity.review_cases (org_id, case_id)
);

-- ---------------------------------------------------------------------------
-- Immutability guards
-- ---------------------------------------------------------------------------
-- A reservation may move once from in_progress to a final state, and never
-- changes its key, operation, request hash or creation time. Completed rows
-- and deletes are rejected.
CREATE FUNCTION identity.idempotency_keys_transition_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A final result must be produced by the in_progress -> final update, so
    -- the row is never born completed.
    IF NEW.status <> 'in_progress' THEN
      RAISE EXCEPTION 'an idempotency reservation must start as in_progress'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'idempotency records are immutable; deletes are not allowed'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status <> 'in_progress' THEN
    RAISE EXCEPTION 'a completed idempotency record cannot change'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status NOT IN ('succeeded', 'rejected') THEN
    RAISE EXCEPTION
      'an idempotency reservation must move from in_progress to a final state'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.org_id <> OLD.org_id
     OR NEW.key_digest <> OLD.key_digest
     OR NEW.operation <> OLD.operation
     OR NEW.request_hash <> OLD.request_hash
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION
      'an idempotency reservation cannot change its key, operation, request hash or creation time'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER idempotency_keys_transition_guard
  BEFORE INSERT OR UPDATE OR DELETE ON identity.idempotency_keys
  FOR EACH ROW
  EXECUTE FUNCTION identity.idempotency_keys_transition_guard();

-- Decisions and their child rows are history: insert only.
CREATE FUNCTION identity.review_history_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION '% is immutable history; updates and deletes are not allowed',
    TG_TABLE_NAME
    USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER review_decisions_append_only
  BEFORE UPDATE OR DELETE ON identity.review_decisions
  FOR EACH ROW
  EXECUTE FUNCTION identity.review_history_append_only();

CREATE TRIGGER review_decision_sources_append_only
  BEFORE UPDATE OR DELETE ON identity.review_decision_sources
  FOR EACH ROW
  EXECUTE FUNCTION identity.review_history_append_only();

CREATE TRIGGER review_decision_cases_append_only
  BEFORE UPDATE OR DELETE ON identity.review_decision_cases
  FOR EACH ROW
  EXECUTE FUNCTION identity.review_history_append_only();

-- ---------------------------------------------------------------------------
-- Deferred to 0008 (cross-table guards, not implemented here)
-- ---------------------------------------------------------------------------
-- 0008 must implement and test:
--   * a deferred commit-time guard that no idempotency reservation is still
--     in_progress at commit;
--   * decision-to-reservation success consistency;
--   * confirm_same header/source target equality;
--   * complete correction coverage and supersession consistency;
--   * decision-source membership in customer-only review cases of the decision;
--   * active-customer validation at decision time, with concurrency protection
--     that preserves the global lock order;
--   * correct partial-confirmation parent/child case and source coverage.

