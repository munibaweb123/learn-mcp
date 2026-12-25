WITH expected(schema_name, table_name, policy_name) AS (VALUES
    ('staging','flat_sales','tenant_isolation'),
    ('staging','sales_lines','tenant_isolation'),
    ('staging','sales_line_products','tenant_isolation'),
    ('sales_2nf','order_headers','tenant_isolation'),
    ('sales_2nf','order_lines','tenant_isolation'),
    ('sales_2nf','product_catalog','tenant_isolation'),
    ('sales_2nf','line_products','tenant_isolation'),
    ('identity','identity_sources','tenant_isolation'),
    ('identity','customers','tenant_isolation'),
    ('identity','review_cases','tenant_isolation'),
    ('identity','review_case_sources','tenant_isolation'),
    ('identity','idempotency_keys','tenant_isolation'),
    ('identity','review_decisions','tenant_isolation'),
    ('identity','review_decision_sources','tenant_isolation'),
    ('identity','review_decision_cases','tenant_isolation'),
    ('identity','review_case_state','tenant_isolation'),
    ('identity','review_case_events','tenant_isolation'),
    ('identity','customer_resolutions','tenant_isolation'),
    ('identity','review_open_case_sources','tenant_isolation'),
    ('identity','review_decision_residuals','tenant_isolation'),
    ('sales','customers','tenant_isolation'),
    ('sales','categories','tenant_isolation'),
    ('sales','products','tenant_isolation'),
    ('sales','orders','tenant_isolation'),
    ('sales','source_line_registry','tenant_isolation'),
    ('sales','order_items','tenant_isolation'),
    ('sales','unallocated_order_lines','tenant_isolation'),
    ('sales','idempotency_keys','tenant_isolation'),
    ('sales','company_settings','tenant_settings')
), actual AS (
  SELECT p.schemaname, p.tablename, p.policyname, p.permissive, p.roles,
         p.cmd, p.qual, p.with_check, c.relrowsecurity, c.relforcerowsecurity
  FROM pg_policies p JOIN pg_namespace n ON n.nspname=p.schemaname
  JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=p.tablename
  WHERE p.schemaname IN (SELECT schema_name FROM expected)
)
SELECT * FROM expected e FULL JOIN actual a
  ON (e.schema_name,e.table_name,e.policy_name)=(a.schemaname,a.tablename,a.policyname)
WHERE e.policy_name IS NULL OR a.policyname IS NULL
   OR NOT (a.relrowsecurity AND a.relforcerowsecurity)
   OR a.permissive <> 'PERMISSIVE' OR a.cmd <> 'ALL'
   OR a.roles <> ARRAY['public']::name[]
   OR a.qual IS DISTINCT FROM $expr$(org_id = current_setting('app.tenant_id'::text, true))$expr$
   OR a.with_check IS DISTINCT FROM $expr$(org_id = current_setting('app.tenant_id'::text, true))$expr$;
