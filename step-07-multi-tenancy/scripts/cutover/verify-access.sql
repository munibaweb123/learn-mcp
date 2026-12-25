-- Exactly one row with every flag true, on BOTH targets after 0026.
SELECT
  (SELECT count(*)=26 AND count(DISTINCT left(filename,4))=26
     AND bool_and(left(filename,4) BETWEEN '0001' AND '0026')
     AND bool_or(filename='0026_company_settings.sql' AND
       checksum='cfb67223689cad941b161c9f9a4d80cad0a5493bebb5a54dd0c793fff24fc614')
   FROM public.schema_migrations) AS ledger_ok,
  r.rolcanlogin AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole
    OR r.rolcreatedb OR r.rolreplication) AND c.relowner<>r.oid
    AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid) AS role_ok,
  NOT has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    AND has_schema_privilege(r.oid,'sales','USAGE')
    AND (SELECT count(*)=6 AND bool_and(
      has_column_privilege(r.oid,c.oid,a.attnum,'SELECT') = (a.attname IN
        ('org_id','currency','timezone','fiscal_year_start','sales_threshold'))
      AND has_column_privilege(r.oid,c.oid,a.attnum,'UPDATE') = (a.attname IN
        ('currency','timezone','fiscal_year_start','sales_threshold'))
      AND NOT has_column_privilege(r.oid,c.oid,a.attnum,'INSERT,REFERENCES'))
      FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped)
    AS settings_grants_ok
FROM pg_roles r CROSS JOIN pg_class c
WHERE r.rolname='mcp_connector' AND c.oid='sales.company_settings'::regclass;
