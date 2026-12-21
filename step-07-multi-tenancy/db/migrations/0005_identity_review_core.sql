-- Customer identity entities and review-case proposals.
--
-- These are the first identity-resolution tables. A source record is evidence,
-- not a customer: this migration creates no customer from a source. Only a
-- recorded human decision (a later migration) may attach a source to a
-- customer entity.
--
-- Every primary key starts with org_id, and every foreign key carries org_id on
-- both sides, so no row can point at another company's row. The organization
-- itself lives in D1 (Better Auth), so org_id deliberately has no database
-- foreign key here.

-- ---------------------------------------------------------------------------
-- identity.customers
-- ---------------------------------------------------------------------------
-- A resolved customer entity. It holds no personal data: display values stay
-- in identity.identity_sources, which is the evidence for later review.
CREATE TABLE identity.customers (
  org_id      TEXT        NOT NULL,
  customer_id BIGINT      GENERATED ALWAYS AS IDENTITY,
  status      TEXT        NOT NULL DEFAULT 'active',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT customers_pkey PRIMARY KEY (org_id, customer_id),

  -- customer_resolutions (a later migration) references this key with a
  -- constant 'active' status, so a resolution can never point at a retired
  -- customer. The key is added now, before any resolution table exists.
  CONSTRAINT customers_org_customer_status_key
    UNIQUE (org_id, customer_id, status),

  CONSTRAINT customers_status_check CHECK (status IN ('active', 'retired'))
);

COMMENT ON TABLE identity.customers IS
  'Tenant-scoped customer identity entities. No personal data is stored here.';
COMMENT ON COLUMN identity.customers.status IS
  'One-way lifecycle flag. P1 has no retirement transition and no reactivation: detachment leaves a customer active even with no sources.';

-- ---------------------------------------------------------------------------
-- identity.review_cases
-- ---------------------------------------------------------------------------
-- The immutable header of one candidate group. The candidate key is
-- pseudonymous sensitive evidence: it groups records for review and never
-- proves identity. It must never be written to ordinary logs.
CREATE TABLE identity.review_cases (
  org_id                TEXT        NOT NULL,
  case_id               BIGINT      GENERATED ALWAYS AS IDENTITY,
  candidate_key         TEXT        NOT NULL,
  candidate_key_version TEXT        NOT NULL,
  parent_case_id        BIGINT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT review_cases_pkey PRIMARY KEY (org_id, case_id),

  -- parent_case_id is genuinely optional (root cases have none). Because
  -- org_id is NOT NULL, MATCH SIMPLE only skips this key when the parent is
  -- NULL; a non-NULL parent must exist in the same organization.
  CONSTRAINT review_cases_parent_fk
    FOREIGN KEY (org_id, parent_case_id)
    REFERENCES identity.review_cases (org_id, case_id),

  -- At least one non-whitespace character: spaces, tabs, newlines and mixed
  -- whitespace alone are rejected. No format rule is imposed beyond this.
  CONSTRAINT review_cases_candidate_key_check
    CHECK (candidate_key ~ '[^[:space:]]'),
  CONSTRAINT review_cases_candidate_key_version_check
    CHECK (candidate_key_version ~ '[^[:space:]]'),
  CONSTRAINT review_cases_parent_not_self_check
    CHECK (parent_case_id IS NULL OR parent_case_id <> case_id)
);

CREATE INDEX review_cases_parent_idx
  ON identity.review_cases (org_id, parent_case_id);

COMMENT ON TABLE identity.review_cases IS
  'Immutable proposal header for a candidate customer group.';
COMMENT ON COLUMN identity.review_cases.candidate_key IS
  'Pseudonymous sensitive grouping evidence. Never log or display it in full.';

-- ---------------------------------------------------------------------------
-- identity.review_case_sources
-- ---------------------------------------------------------------------------
-- Immutable membership snapshot: which source records a case proposes to
-- review. Partial confirmation later creates a child case and transfers the
-- open-case guard, but never deletes or rewrites these historical rows.
CREATE TABLE identity.review_case_sources (
  org_id    TEXT        NOT NULL,
  case_id   BIGINT      NOT NULL,
  source_id BIGINT      NOT NULL,
  added_at  TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT review_case_sources_pkey
    PRIMARY KEY (org_id, case_id, source_id),

  CONSTRAINT review_case_sources_case_fk
    FOREIGN KEY (org_id, case_id)
    REFERENCES identity.review_cases (org_id, case_id),

  CONSTRAINT review_case_sources_source_fk
    FOREIGN KEY (org_id, source_id)
    REFERENCES identity.identity_sources (org_id, source_id)
);

CREATE INDEX review_case_sources_source_idx
  ON identity.review_case_sources (org_id, source_id);

COMMENT ON TABLE identity.review_case_sources IS
  'Immutable source membership for a review case. Never rewritten by partial confirmation.';

-- Only customer sources belong in a customer review case. The foreign key
-- above proves the source exists; this trigger proves it is the right kind.
-- A fully declarative alternative would add a redundant unique key
-- (org_id, source_id, entity_type) to identity_sources, which is outside this
-- migration's scope.
CREATE FUNCTION identity.review_case_sources_customer_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM identity.identity_sources s
    WHERE s.org_id = NEW.org_id
      AND s.source_id = NEW.source_id
      AND s.entity_type = 'customer'
  ) THEN
    RAISE EXCEPTION 'review case sources must be customer identity sources'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER review_case_sources_customer_only
  BEFORE INSERT OR UPDATE ON identity.review_case_sources
  FOR EACH ROW
  EXECUTE FUNCTION identity.review_case_sources_customer_only();

-- ---------------------------------------------------------------------------
-- Identity sources are immutable evidence
-- ---------------------------------------------------------------------------
-- Migrations 0003 and 0004 constrain shape and references but nothing stops an
-- UPDATE from changing a source's org_id, source_id or entity_type, or a
-- DELETE from removing it. Either would let a source referenced by a review
-- case become a product source or move to another organization.
--
-- The loader already treats a changed source as a conflict rather than
-- rewriting it, so the whole row is made append-only.
--
-- This trigger rejects every UPDATE and DELETE. Separately, the composite
-- foreign key from review_case_sources takes a KEY SHARE lock on the referenced
-- source row. That lock serializes changes to referenced key columns
-- (org_id, source_id) and deletes, because those need a conflicting lock. KEY
-- SHARE does not necessarily block updates to non-key columns such as
-- entity_type or display_values: those are rejected by this trigger, not by
-- assuming the lock blocks them.
CREATE FUNCTION identity.identity_sources_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION
    'identity sources are immutable evidence; updates and deletes are not allowed'
    USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER identity_sources_immutable
  BEFORE UPDATE OR DELETE ON identity.identity_sources
  FOR EACH ROW
  EXECUTE FUNCTION identity.identity_sources_immutable();

