-- Source-record identity for later customer and product review.
--
-- This is not business identity: no customer_id or product_id is created here.
-- Each row points at exactly one source record in the existing 1NF staging
-- tables, and org_id keeps every reference inside one tenant.

CREATE SCHEMA IF NOT EXISTS identity;

CREATE TABLE identity.identity_sources (
  org_id TEXT NOT NULL,
  source_id BIGINT GENERATED ALWAYS AS IDENTITY,
  entity_type TEXT NOT NULL,
  source_table TEXT NOT NULL,
  source_line_id BIGINT NOT NULL,
  source_product_index INTEGER,
  candidate_key TEXT NOT NULL,
  candidate_key_version TEXT NOT NULL,
  display_values JSONB NOT NULL,
  provenance JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT identity_sources_pkey PRIMARY KEY (org_id, source_id),
  CONSTRAINT identity_sources_entity_type_check
    CHECK (entity_type IN ('customer', 'product')),
  CONSTRAINT identity_sources_entity_source_check
    CHECK (
      (entity_type = 'customer'
       AND source_table = 'staging.sales_lines'
       AND source_product_index IS NULL)
      OR
      (entity_type = 'product'
       AND source_table = 'staging.sales_line_products'
       AND source_product_index > 0)
    ),
  CONSTRAINT identity_sources_candidate_key_check
    CHECK (btrim(candidate_key) <> ''),
  CONSTRAINT identity_sources_candidate_key_version_check
    CHECK (btrim(candidate_key_version) <> ''),
  CONSTRAINT identity_sources_display_values_object_check
    CHECK (jsonb_typeof(display_values) = 'object'),
  CONSTRAINT identity_sources_provenance_object_check
    CHECK (jsonb_typeof(provenance) = 'object'),
  -- MATCH SIMPLE skips the product FK when source_product_index is null.
  -- The CHECK above keeps that null case limited to customer sources.
  CONSTRAINT identity_sources_line_fk
    FOREIGN KEY (org_id, source_line_id)
    REFERENCES staging.sales_lines (org_id, line_id),
  CONSTRAINT identity_sources_product_fk
    FOREIGN KEY (org_id, source_line_id, source_product_index)
    REFERENCES staging.sales_line_products (org_id, line_id, product_index)
);

CREATE UNIQUE INDEX identity_sources_customer_source_key
  ON identity.identity_sources (org_id, source_table, source_line_id)
  WHERE entity_type = 'customer';

CREATE UNIQUE INDEX identity_sources_product_source_key
  ON identity.identity_sources (org_id, source_table, source_line_id, source_product_index)
  WHERE entity_type = 'product';

CREATE INDEX identity_sources_candidate_review_idx
  ON identity.identity_sources (org_id, entity_type, candidate_key);
