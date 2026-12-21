-- A NULL product index made the original CHECK evaluate to UNKNOWN, which
-- PostgreSQL accepts. Keep the same rule but make the product case explicit.

ALTER TABLE identity.identity_sources
  DROP CONSTRAINT identity_sources_entity_source_check;

ALTER TABLE identity.identity_sources
  ADD CONSTRAINT identity_sources_entity_source_check
  CHECK (
    (entity_type = 'customer'
     AND source_table = 'staging.sales_lines'
     AND source_product_index IS NULL)
    OR
    (entity_type = 'product'
     AND source_table = 'staging.sales_line_products'
     AND source_product_index IS NOT NULL
     AND source_product_index > 0)
  );
