-- Review projections: case state, workflow events, customer resolutions,
-- the open-case guard and partial-confirmation residuals.
--
-- This is the third identity-review migration. It stores current state only;
-- the authoritative history stays in identity.review_decisions and its child
-- tables (0006). Every projection here is rebuildable from that history.
--
-- Every key starts with org_id and every foreign key carries org_id on both
-- sides. The organization lives in D1 (Better Auth), so org_id has no database
-- foreign key here.
--
-- Approved lock order for every writer:
--   L0 idempotency reservation
--   L1 per-organization advisory lock (when open-case membership changes)
--   L2 review_case_state rows, ascending case_id
--   L3 superseded review_decisions, ascending decision_id
--   L4 customers, ascending customer_id
--   L5 customer_merge_state (P6 only)
--   L6 source-keyed rows, ascending source_id:
--        identity_sources mutex
--        review_open_case_sources
--        customer_resolutions
--   L7 merge/reversal records (P6 only)
-- A correction that closes a case or changes open-source membership takes L1
-- before L2. L1 is never acquired after L2-L6. Deferred triggers validate a
-- committed state; they do not serialize concurrent transactions. Concurrency
-- protection comes from explicit locks, expected-version checks and unique
-- constraints.

-- ---------------------------------------------------------------------------
-- Current case state (mutable projection)
-- ---------------------------------------------------------------------------
CREATE TABLE identity.review_case_state (
  org_id                TEXT        NOT NULL,
  case_id               BIGINT      NOT NULL,
  status                TEXT        NOT NULL DEFAULT 'pending',
  effective_decision_id BIGINT,
  version               INTEGER     NOT NULL DEFAULT 0,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT review_case_state_pkey PRIMARY KEY (org_id, case_id),

  CONSTRAINT review_case_state_case_fk
    FOREIGN KEY (org_id, case_id)
    REFERENCES identity.review_cases (org_id, case_id),

  -- The effective decision must have touched this exact case.
  CONSTRAINT review_case_state_effective_fk
    FOREIGN KEY (org_id, case_id, effective_decision_id)
    REFERENCES identity.review_decision_cases (org_id, case_id, decision_id),

  CONSTRAINT review_case_state_status_check CHECK (status IN (
    'pending', 'in_review', 'partially_resolved', 'confirmed',
    'confirmed_distinct', 'no_merge', 'rejected', 'corrected')),

  CONSTRAINT review_case_state_version_check CHECK (version >= 0),

  CONSTRAINT review_case_state_effective_check CHECK (
    (status IN ('pending', 'in_review') AND effective_decision_id IS NULL)
    OR (status NOT IN ('pending', 'in_review')
      AND effective_decision_id IS NOT NULL))
);

CREATE INDEX review_case_state_open_idx
  ON identity.review_case_state (org_id, status)
  WHERE status IN ('pending', 'in_review');

COMMENT ON TABLE identity.review_case_state IS
  'Current case status and optimistic version. A projection; the decision history is authoritative.';

-- ---------------------------------------------------------------------------
-- Workflow events (append-only history)
-- ---------------------------------------------------------------------------
CREATE TABLE identity.review_case_events (
  org_id        TEXT        NOT NULL,
  event_id      BIGINT      GENERATED ALWAYS AS IDENTITY,
  case_id       BIGINT      NOT NULL,
  event_type    TEXT        NOT NULL,
  actor_user_id TEXT        NOT NULL,
  note          TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT review_case_events_pkey PRIMARY KEY (org_id, event_id),

  CONSTRAINT review_case_events_case_fk
    FOREIGN KEY (org_id, case_id)
    REFERENCES identity.review_cases (org_id, case_id),

  CONSTRAINT review_case_events_type_check CHECK (event_type IN (
    'claimed', 'released', 'deferred', 'reopened', 'noted')),

  CONSTRAINT review_case_events_note_check
    CHECK (note IS NULL OR note ~ '[^[:space:]]')
);

CREATE INDEX review_case_events_case_idx
  ON identity.review_case_events (org_id, case_id, created_at);

COMMENT ON TABLE identity.review_case_events IS
  'Append-only workflow events. P1 writes them only inside idempotency-covered case or decision transactions.';

-- ---------------------------------------------------------------------------
-- Current customer resolution (mutable projection)
-- ---------------------------------------------------------------------------
-- The source FK reuses identity_sources_org_source_entity_key from 0006. The
-- constant entity_type plus that key is the declarative customer-only proof;
-- no trigger is involved.
CREATE TABLE identity.customer_resolutions (
  org_id          TEXT        NOT NULL,
  source_id       BIGINT      NOT NULL,
  customer_id     BIGINT      NOT NULL,
  entity_type     TEXT        NOT NULL DEFAULT 'customer',
  customer_status TEXT        NOT NULL DEFAULT 'active',
  decision_id     BIGINT      NOT NULL,
  resolved_at     TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT customer_resolutions_pkey PRIMARY KEY (org_id, source_id),

  CONSTRAINT customer_resolutions_entity_type_check
    CHECK (entity_type = 'customer'),

  -- The FK to customers includes this constant, so a resolution can never
  -- point at a retired customer. Deferred so a transaction can detach first.
  CONSTRAINT customer_resolutions_customer_status_check
    CHECK (customer_status = 'active'),

  CONSTRAINT customer_resolutions_source_fk
    FOREIGN KEY (org_id, source_id, entity_type)
    REFERENCES identity.identity_sources (org_id, source_id, entity_type),

  CONSTRAINT customer_resolutions_active_customer_fk
    FOREIGN KEY (org_id, customer_id, customer_status)
    REFERENCES identity.customers (org_id, customer_id, status)
    DEFERRABLE INITIALLY DEFERRED,

  -- The resolution must come from a decision that assigned this exact source
  -- to this exact customer.
  CONSTRAINT customer_resolutions_evidence_fk
    FOREIGN KEY (org_id, decision_id, source_id, customer_id)
    REFERENCES identity.review_decision_sources
      (org_id, decision_id, source_id, target_customer_id)
);

CREATE INDEX customer_resolutions_customer_idx
  ON identity.customer_resolutions (org_id, customer_id);

COMMENT ON TABLE identity.customer_resolutions IS
  'Current source-to-customer projection. A detach deletes the row; it never stores a NULL customer and never changes customer status.';

-- ---------------------------------------------------------------------------
-- Open-case guard (mutable projection)
-- ---------------------------------------------------------------------------
-- One row per source while its case is open. The composite FK proves the
-- source belongs to that exact case; customer-only protection is inherited
-- through review_case_sources once 0010 is applied.
CREATE TABLE identity.review_open_case_sources (
  org_id     TEXT        NOT NULL,
  source_id  BIGINT      NOT NULL,
  case_id    BIGINT      NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT review_open_case_sources_pkey PRIMARY KEY (org_id, source_id),

  CONSTRAINT review_open_case_sources_case_source_fk
    FOREIGN KEY (org_id, case_id, source_id)
    REFERENCES identity.review_case_sources (org_id, case_id, source_id)
);

CREATE INDEX review_open_case_sources_case_idx
  ON identity.review_open_case_sources (org_id, case_id);

COMMENT ON TABLE identity.review_open_case_sources IS
  'Guard: a source has at most one open review case per organization. A projection maintained by the case/decision service.';

-- ---------------------------------------------------------------------------
-- Partial-confirmation residuals (append-only history)
-- ---------------------------------------------------------------------------
CREATE TABLE identity.review_decision_residuals (
  org_id        TEXT   NOT NULL,
  decision_id   BIGINT NOT NULL,
  source_id     BIGINT NOT NULL,
  child_case_id BIGINT NOT NULL,

  CONSTRAINT review_decision_residuals_pkey
    PRIMARY KEY (org_id, decision_id, source_id),

  CONSTRAINT review_decision_residuals_decision_fk
    FOREIGN KEY (org_id, decision_id)
    REFERENCES identity.review_decisions (org_id, decision_id),

  -- The residual source must really be proposed in the child case.
  CONSTRAINT review_decision_residuals_child_source_fk
    FOREIGN KEY (org_id, child_case_id, source_id)
    REFERENCES identity.review_case_sources (org_id, case_id, source_id)
);

CREATE INDEX review_decision_residuals_child_case_idx
  ON identity.review_decision_residuals (org_id, child_case_id);

COMMENT ON TABLE identity.review_decision_residuals IS
  'Sources left unresolved and transferred to a residual child case by a partial confirmation.';

-- ---------------------------------------------------------------------------
-- Append-only guards
-- ---------------------------------------------------------------------------
-- Reuse the generic guard from 0006: it raises 23514 with a fixed
-- search_path and names the table in the message.
CREATE TRIGGER review_case_events_append_only
  BEFORE UPDATE OR DELETE ON identity.review_case_events
  FOR EACH ROW
  EXECUTE FUNCTION identity.review_history_append_only();

CREATE TRIGGER review_decision_residuals_append_only
  BEFORE UPDATE OR DELETE ON identity.review_decision_residuals
  FOR EACH ROW
  EXECUTE FUNCTION identity.review_history_append_only();

-- ---------------------------------------------------------------------------
-- Deferred to 0008 (cross-table guards, not implemented here)
-- ---------------------------------------------------------------------------
-- 0008 must implement and test:
--   * no committed in_progress idempotency reservation;
--   * decision references a succeeded reservation;
--   * reservation operation matches decision type;
--   * confirm_same header target equals every source target;
--   * decision sources belong to customer-only cases associated with the decision;
--   * exact source coverage for each decision type;
--   * effective decisions are not superseded;
--   * case status matches effective decision type;
--   * confirmed cases have complete source coverage;
--   * partial confirmation touches exactly parent and child;
--   * child case sources equal the exact residual set;
--   * confirmed and residual sets are disjoint and cover parent sources;
--   * residual mappings point to the child case;
--   * confirmed sources are no longer open;
--   * corrections cover all superseded sources and cases;
--   * corrections explicitly specify a target customer or NULL detach per source;
--   * no resolution references a superseded decision;
--   * resolution target matches the decision-source target;
--   * open-case guard matches case state;
--   * review history and events remain append-only;
--   * customer status is not automatically changed by detachment;
--   * all tenant relationships remain composite.
