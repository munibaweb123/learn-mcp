-- Row-level security for every tenant-owned table.
--
-- One policy per table, for every role, with the same expression in USING and
-- WITH CHECK. current_setting(..., true) is NULL without tenant context, so a
-- query with no company set sees no rows and a write is refused.
--
-- public.schema_migrations is infrastructure metadata, not tenant data, and is
-- deliberately not covered here. Policies grant no privileges: the connector
-- role still needs explicit grants.

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON staging.flat_sales
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.sales_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.sales_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON staging.sales_lines
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.sales_line_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.sales_line_products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON staging.sales_line_products
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales_2nf.order_headers ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_2nf.order_headers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON sales_2nf.order_headers
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales_2nf.order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_2nf.order_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON sales_2nf.order_lines
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales_2nf.product_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_2nf.product_catalog FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON sales_2nf.product_catalog
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales_2nf.line_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_2nf.line_products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON sales_2nf.line_products
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE identity.identity_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.identity_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON identity.identity_sources
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE identity.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.customers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON identity.customers
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE identity.review_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.review_cases FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON identity.review_cases
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE identity.review_case_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.review_case_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON identity.review_case_sources
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE identity.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.idempotency_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON identity.idempotency_keys
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE identity.review_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.review_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON identity.review_decisions
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE identity.review_decision_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.review_decision_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON identity.review_decision_sources
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE identity.review_decision_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.review_decision_cases FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON identity.review_decision_cases
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE identity.review_case_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.review_case_state FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON identity.review_case_state
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE identity.review_case_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.review_case_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON identity.review_case_events
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE identity.customer_resolutions ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.customer_resolutions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON identity.customer_resolutions
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE identity.review_open_case_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.review_open_case_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON identity.review_open_case_sources
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE identity.review_decision_residuals ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.review_decision_residuals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON identity.review_decision_residuals
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.customers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON sales.customers
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.categories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON sales.categories
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON sales.products
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON sales.orders
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.source_line_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.source_line_registry FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON sales.source_line_registry
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON sales.order_items
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.unallocated_order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.unallocated_order_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON sales.unallocated_order_lines
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.idempotency_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation
ON sales.idempotency_keys
FOR ALL
TO PUBLIC
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true));
