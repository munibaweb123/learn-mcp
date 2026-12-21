-- Provision the restricted PostgreSQL role used by the RLS suite.
--
-- Operator-run, psql-specific, local only. Never run this from an agent:
--
--   psql -h 127.0.0.1 -p 55432 -U step07_owner -d learn_mcp_step07_test \
--        -v ON_ERROR_STOP=1 -f scripts/provision-rls-test-role.sql
--
-- (The command above is one line; it is wrapped only for readability.)
--
-- What it does, in one transaction:
--   A. refuses to run unless it is the local Step 07 test database, reached as
--      its owner, on 127.0.0.1:55432;
--   B. creates step07_rls_test with fixed restricted attributes, or verifies
--      an existing role and stops on any mismatch (it never ALTERs a role);
--   C. revokes every direct privilege outside the least-privilege allowlist,
--      for this role only;
--   D. grants CONNECT, USAGE on four schemas, SELECT/INSERT/UPDATE/DELETE on
--      the allowlisted tables, USAGE on the one serial sequence and EXECUTE on
--      the one tenant-context guard helper;
--   E. asserts the exact final state, then commits.
--
-- It never sets a password (the operator runs psql's \password afterwards),
-- never changes ownership, memberships or PUBLIC grants, and never drops the
-- role. Any failure aborts the transaction, so nothing is half-applied.
--
-- Direct ACL entries are inspected with aclexplode(). Effective privileges
-- inherited through PUBLIC are reported separately at the end; they are not
-- treated as direct grants.
--
-- Scope limits (by design): only the current database is inspected, for the
-- ACLs of databases, schemas, relations (tables, views, sequences), columns
-- and functions. Object classes outside that list (types, domains, foreign
-- servers, large objects, parameter ACLs) and default privileges
-- (pg_default_acl) are not inspected. This provisioning is the minimum for
-- the RLS suite; a broader suite needs a broader reviewed grant set, not a
-- looser check here.

\set ON_ERROR_STOP on

BEGIN;

-- ===========================================================================
-- A. Fail-closed preconditions. Nothing is changed before all of these pass.
-- ===========================================================================
DO $preconditions$
DECLARE
  v_role     CONSTANT text   := 'step07_rls_test';
  v_owner    CONSTANT text   := 'step07_owner';
  v_database CONSTANT text   := 'learn_mcp_step07_test';
  v_schemas  CONSTANT text[] := ARRAY['staging', 'sales_2nf', 'identity', 'sales'];
  v_tables   CONSTANT text[] := ARRAY[
    'staging.flat_sales',
    'staging.sales_lines',
    'staging.sales_line_products',
    'sales_2nf.order_headers',
    'sales_2nf.order_lines',
    'sales_2nf.product_catalog',
    'sales_2nf.line_products',
    'identity.customers',
    'identity.identity_sources',
    'identity.idempotency_keys',
    'identity.review_case_state',
    'identity.review_case_sources',
    'identity.review_decisions',
    'identity.review_decision_sources',
    'identity.review_decision_cases',
    'identity.customer_resolutions',
    'identity.review_open_case_sources',
    'identity.review_decision_residuals',
    'identity.review_cases',
    'identity.review_case_events',
    'sales.customers',
    'sales.orders',
    'sales.source_line_registry',
    'sales.order_items',
    'sales.unallocated_order_lines',
    'sales.idempotency_keys',
    'sales.categories',
    'sales.products'
  ];
  v_name     text;
  v_sequence text;
BEGIN
  IF current_database() <> v_database THEN
    RAISE EXCEPTION 'Refusing to run: connected to database %, expected %',
      current_database(), v_database;
  END IF;

  IF host(inet_server_addr()) IS DISTINCT FROM '127.0.0.1'
     OR inet_server_port() IS DISTINCT FROM 55432 THEN
    RAISE EXCEPTION 'Refusing to run: expected the local server 127.0.0.1:55432, got %:%',
      coalesce(host(inet_server_addr()), '<unix socket>'),
      coalesce(inet_server_port()::text, '<unknown>');
  END IF;

  IF current_user <> v_owner OR session_user <> v_owner THEN
    RAISE EXCEPTION 'Refusing to run: connect as % (current_user=%, session_user=%)',
      v_owner, current_user, session_user;
  END IF;

  IF current_user = v_role OR session_user = v_role THEN
    RAISE EXCEPTION 'Refusing to run as the restricted test role %', v_role;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_database
    WHERE datname = v_database AND datdba = v_owner::regrole
  ) THEN
    RAISE EXCEPTION 'Refusing to run: database % must exist and be owned by %',
      v_database, v_owner;
  END IF;

  FOREACH v_name IN ARRAY v_schemas LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_namespace
      WHERE nspname = v_name AND nspowner = v_owner::regrole
    ) THEN
      RAISE EXCEPTION 'Refusing to run: schema % must exist and be owned by %',
        v_name, v_owner;
    END IF;
  END LOOP;

  FOREACH v_name IN ARRAY v_tables LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = split_part(v_name, '.', 1)
        AND c.relname = split_part(v_name, '.', 2)
        AND c.relkind IN ('r', 'p')
        AND c.relowner = v_owner::regrole
    ) THEN
      RAISE EXCEPTION 'Refusing to run: table % must exist and be owned by %',
        v_name, v_owner;
    END IF;
  END LOOP;

  -- The suite is meaningless without forced RLS, so refuse before granting.
  FOREACH v_name IN ARRAY v_tables LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = split_part(v_name, '.', 1)
        AND c.relname = split_part(v_name, '.', 2)
        AND c.relrowsecurity
        AND c.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'Refusing to run: table % must have RLS enabled and forced (apply migration 0022)',
        v_name;
    END IF;
  END LOOP;

  -- The deferred tenant-context guard calls this helper as the invoker, so
  -- the restricted role is granted EXECUTE on exactly this function.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    WHERE p.oid = to_regprocedure('identity.assert_tenant_context(text)')
      AND p.proowner = v_owner::regrole
  ) THEN
    RAISE EXCEPTION 'Refusing to run: identity.assert_tenant_context(text) must exist and be owned by %',
      v_owner;
  END IF;

  -- The deferred disposition validators call this function as the invoker,
  -- so the restricted role is granted EXECUTE on exactly this function too.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    WHERE p.oid = to_regprocedure('sales.check_source_line_disposition(text, bigint)')
      AND p.proowner = v_owner::regrole
  ) THEN
    RAISE EXCEPTION 'Refusing to run: sales.check_source_line_disposition(text, bigint) must exist and be owned by %',
      v_owner;
  END IF;

  -- The case-state partial and open-guard validators call these helpers as the
  -- invoker, so they are the last two permitted function grants.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    WHERE p.oid = to_regprocedure('identity.assert_partial_for_org(text)')
      AND p.proowner = v_owner::regrole
  ) THEN
    RAISE EXCEPTION 'Refusing to run: identity.assert_partial_for_org(text) must exist and be owned by %',
      v_owner;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    WHERE p.oid = to_regprocedure('identity.assert_open_case_guard_for_org(text)')
      AND p.proowner = v_owner::regrole
  ) THEN
    RAISE EXCEPTION 'Refusing to run: identity.assert_open_case_guard_for_org(text) must exist and be owned by %',
      v_owner;
  END IF;

  v_sequence := pg_get_serial_sequence('staging.flat_sales', 'row_id');
  IF v_sequence IS NULL THEN
    RAISE EXCEPTION 'Refusing to run: staging.flat_sales.row_id has no serial sequence';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid = v_sequence::regclass
      AND relkind = 'S'
      AND relowner = v_owner::regrole
  ) THEN
    RAISE EXCEPTION 'Refusing to run: sequence % must exist and be owned by %',
      v_sequence, v_owner;
  END IF;

  RAISE NOTICE 'Preconditions passed: % on 127.0.0.1:55432 as %',
    v_database, v_owner;
END
$preconditions$;

-- ===========================================================================
-- A2. Serialize concurrent runs. The lock is transaction-scoped, so it is
--     released at COMMIT or ROLLBACK. The number is arbitrary but fixed for
--     this procedure; a concurrent run waits instead of interleaving grants.
-- ===========================================================================
DO $lock$
BEGIN
  PERFORM pg_advisory_xact_lock(707001);
END
$lock$;

-- ===========================================================================
-- B. Role handling: create with the exact attributes, or verify and stop.
--    No password is set here, and an existing role is never altered.
-- ===========================================================================
DO $role$
DECLARE
  v_role       CONSTANT text := 'step07_rls_test';
  v_role_row   pg_roles;
  v_memberships text;
BEGIN
  SELECT * INTO v_role_row FROM pg_roles WHERE rolname = v_role;

  IF NOT FOUND THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_roles
      WHERE rolname = current_user AND (rolsuper OR rolcreaterole)
    ) THEN
      RAISE EXCEPTION 'Role % does not exist and % may not create roles; a cluster administrator must create it deliberately, then rerun',
        v_role, current_user;
    END IF;

    EXECUTE 'CREATE ROLE step07_rls_test LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION';
    RAISE NOTICE 'Created role % without a password; set it with psql \password', v_role;
  ELSE
    IF NOT v_role_row.rolcanlogin
       OR v_role_row.rolsuper
       OR v_role_row.rolbypassrls
       OR v_role_row.rolcreatedb
       OR v_role_row.rolcreaterole
       OR v_role_row.rolreplication THEN
      RAISE EXCEPTION 'Role % exists with unexpected attributes (login=%, superuser=%, bypassrls=%, createdb=%, createrole=%, replication=%); fix it deliberately and rerun',
        v_role,
        v_role_row.rolcanlogin,
        v_role_row.rolsuper,
        v_role_row.rolbypassrls,
        v_role_row.rolcreatedb,
        v_role_row.rolcreaterole,
        v_role_row.rolreplication;
    END IF;
    RAISE NOTICE 'Role % exists with the required attributes', v_role;
  END IF;

  -- Memberships are never revoked silently: they can widen privileges or let
  -- the role be assumed, so the operator must remove them deliberately.
  SELECT string_agg(format('%s -> %s', m.member::regrole, m.roleid::regrole), ', ')
    INTO v_memberships
  FROM pg_auth_members m
  WHERE m.member = v_role::regrole OR m.roleid = v_role::regrole;

  IF v_memberships IS NOT NULL THEN
    RAISE EXCEPTION 'Role % has memberships (%); remove them deliberately and rerun',
      v_role, v_memberships;
  END IF;
END
$role$;

-- ===========================================================================
-- C. Cleanup: revoke direct privileges outside the allowlist, for this role
--    only. PUBLIC grants belong to no role entry and are never touched, and
--    objects this operator does not own are left for the postcondition to
--    report instead of attempting an unauthorized REVOKE.
-- ===========================================================================
DO $cleanup$
DECLARE
  v_role     CONSTANT text     := 'step07_rls_test';
  v_role_oid CONSTANT regrole  := 'step07_rls_test'::regrole;
  v_tables   CONSTANT oid[]    := ARRAY[
    'staging.flat_sales'::regclass::oid,
    'staging.sales_lines'::regclass::oid,
    'staging.sales_line_products'::regclass::oid,
    'sales_2nf.order_headers'::regclass::oid,
    'sales_2nf.order_lines'::regclass::oid,
    'sales_2nf.product_catalog'::regclass::oid,
    'sales_2nf.line_products'::regclass::oid,
    'identity.customers'::regclass::oid,
    'identity.identity_sources'::regclass::oid,
    'identity.idempotency_keys'::regclass::oid,
    'identity.review_case_state'::regclass::oid,
    'identity.review_case_sources'::regclass::oid,
    'identity.review_decisions'::regclass::oid,
    'identity.review_decision_sources'::regclass::oid,
    'identity.review_decision_cases'::regclass::oid,
    'identity.customer_resolutions'::regclass::oid,
    'identity.review_open_case_sources'::regclass::oid,
    'identity.review_decision_residuals'::regclass::oid,
    'identity.review_cases'::regclass::oid,
    'identity.review_case_events'::regclass::oid,
    'sales.customers'::regclass::oid,
    'sales.orders'::regclass::oid,
    'sales.source_line_registry'::regclass::oid,
    'sales.order_items'::regclass::oid,
    'sales.unallocated_order_lines'::regclass::oid,
    'sales.idempotency_keys'::regclass::oid,
    'sales.categories'::regclass::oid,
    'sales.products'::regclass::oid
  ];
  v_sequence CONSTANT regclass := pg_get_serial_sequence('staging.flat_sales', 'row_id')::regclass;
  v_schemas  CONSTANT text[]   := ARRAY['staging', 'sales_2nf', 'identity', 'sales'];
  v_item     record;
BEGIN
  -- Table, view and sequence privileges.
  -- A privilege held WITH GRANT OPTION is never kept: the whole entry is
  -- revoked here and section D grants back only the plain privilege.
  FOR v_item IN
    SELECT n.nspname, c.relname, c.relkind, c.oid AS reloid,
           acl.privilege_type, acl.is_grantable
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE acl.grantee = v_role_oid
      AND c.relowner = current_user::regrole
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\_toast%'
      AND n.nspname NOT LIKE 'pg\_temp%'
  LOOP
    IF v_item.relkind = 'S' THEN
      CONTINUE WHEN v_item.reloid = v_sequence
        AND v_item.privilege_type = 'USAGE'
        AND NOT v_item.is_grantable;
      EXECUTE format('REVOKE %s ON SEQUENCE %I.%I FROM %I',
        v_item.privilege_type, v_item.nspname, v_item.relname, v_role);
    ELSE
      CONTINUE WHEN v_item.reloid = ANY (v_tables)
        AND v_item.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
        AND NOT v_item.is_grantable;
      EXECUTE format('REVOKE %s ON TABLE %I.%I FROM %I',
        v_item.privilege_type, v_item.nspname, v_item.relname, v_role);
    END IF;
    RAISE NOTICE 'Revoked direct % on %.% from % (grant option: %)',
      v_item.privilege_type, v_item.nspname, v_item.relname, v_role,
      v_item.is_grantable;
  END LOOP;

  -- Column-level privileges are a separate ACL (attacl); the allowlist grants
  -- none, so every direct column grant is removed, with its grant option.
  FOR v_item IN
    SELECT n.nspname, c.relname, a.attname, acl.privilege_type
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(a.attacl) acl
    WHERE acl.grantee = v_role_oid
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND c.relowner = current_user::regrole
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\_toast%'
      AND n.nspname NOT LIKE 'pg\_temp%'
  LOOP
    EXECUTE format('REVOKE %s (%I) ON TABLE %I.%I FROM %I',
      v_item.privilege_type, v_item.attname, v_item.nspname, v_item.relname, v_role);
    RAISE NOTICE 'Revoked direct column %(%) on %.% from %',
      v_item.privilege_type, v_item.attname, v_item.nspname, v_item.relname, v_role;
  END LOOP;

  -- Schema privileges: USAGE on the four is kept; anything else is removed.
  FOR v_item IN
    SELECT n.nspname, acl.privilege_type, acl.is_grantable
    FROM pg_namespace n
    CROSS JOIN LATERAL aclexplode(n.nspacl) acl
    WHERE acl.grantee = v_role_oid
      AND n.nspowner = current_user::regrole
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\_toast%'
      AND n.nspname NOT LIKE 'pg\_temp%'
  LOOP
    CONTINUE WHEN v_item.nspname = ANY (v_schemas)
      AND v_item.privilege_type = 'USAGE'
      AND NOT v_item.is_grantable;
    EXECUTE format('REVOKE %s ON SCHEMA %I FROM %I',
      v_item.privilege_type, v_item.nspname, v_role);
    RAISE NOTICE 'Revoked direct % on schema % from %',
      v_item.privilege_type, v_item.nspname, v_role;
  END LOOP;

  -- Database privileges: CONNECT is kept; CREATE and TEMPORARY are removed.
  FOR v_item IN
    SELECT d.datname, acl.privilege_type, acl.is_grantable
    FROM pg_database d
    CROSS JOIN LATERAL aclexplode(d.datacl) acl
    WHERE acl.grantee = v_role_oid
      AND d.datname = current_database()
      AND d.datdba = current_user::regrole
  LOOP
    CONTINUE WHEN v_item.privilege_type = 'CONNECT'
      AND NOT v_item.is_grantable;
    EXECUTE format('REVOKE %s ON DATABASE %I FROM %I',
      v_item.privilege_type, v_item.datname, v_role);
    RAISE NOTICE 'Revoked direct % on database % from %',
      v_item.privilege_type, v_item.datname, v_role;
  END LOOP;

  -- Function privileges: EXECUTE on the two reviewed helpers is kept;
  -- any other direct function privilege is removed.
  FOR v_item IN
    SELECT p.oid AS func_oid, acl.privilege_type, acl.is_grantable
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL aclexplode(p.proacl) acl
    WHERE acl.grantee = v_role_oid
      AND p.proowner = current_user::regrole
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  LOOP
    CONTINUE WHEN v_item.func_oid = 'identity.assert_tenant_context(text)'::regprocedure
      AND v_item.privilege_type = 'EXECUTE'
      AND NOT v_item.is_grantable;
    CONTINUE WHEN v_item.func_oid = 'sales.check_source_line_disposition(text, bigint)'::regprocedure
      AND v_item.privilege_type = 'EXECUTE'
      AND NOT v_item.is_grantable;
    CONTINUE WHEN v_item.func_oid = 'identity.assert_partial_for_org(text)'::regprocedure
      AND v_item.privilege_type = 'EXECUTE'
      AND NOT v_item.is_grantable;
    CONTINUE WHEN v_item.func_oid = 'identity.assert_open_case_guard_for_org(text)'::regprocedure
      AND v_item.privilege_type = 'EXECUTE'
      AND NOT v_item.is_grantable;
    EXECUTE format('REVOKE %s ON FUNCTION %s FROM %I',
      v_item.privilege_type, v_item.func_oid::regprocedure, v_role);
    RAISE NOTICE 'Revoked direct % on function % from %',
      v_item.privilege_type, v_item.func_oid::regprocedure, v_role;
  END LOOP;
END
$cleanup$;

-- ===========================================================================
-- D. Least-privilege grants.
-- ===========================================================================
GRANT CONNECT ON DATABASE learn_mcp_step07_test TO step07_rls_test;

GRANT USAGE ON SCHEMA staging, sales_2nf, identity, sales TO step07_rls_test;

-- The suite reads, inserts, updates and deletes only the allowlisted tables.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  staging.flat_sales,
  staging.sales_lines,
  staging.sales_line_products,
  sales_2nf.order_headers,
  sales_2nf.order_lines,
  sales_2nf.product_catalog,
  sales_2nf.line_products,
  identity.customers,
  identity.identity_sources,
  identity.idempotency_keys,
  identity.review_case_state,
  identity.review_case_sources,
  identity.review_decisions,
  identity.review_decision_sources,
  identity.review_decision_cases,
  identity.customer_resolutions,
  identity.review_open_case_sources,
  identity.review_decision_residuals,
  identity.review_cases,
  identity.review_case_events,
  sales.customers,
  sales.orders,
  sales.source_line_registry,
  sales.order_items,
  sales.unallocated_order_lines,
  sales.idempotency_keys,
  sales.categories,
  sales.products
TO step07_rls_test;

-- row_id is BIGSERIAL, so its default nextval needs USAGE on this one sequence.
-- It is named by the catalog, not hard-coded.
DO $sequence_grant$
DECLARE
  v_sequence regclass := pg_get_serial_sequence('staging.flat_sales', 'row_id')::regclass;
BEGIN
  IF v_sequence IS NULL THEN
    RAISE EXCEPTION 'staging.flat_sales.row_id has no serial sequence';
  END IF;
  EXECUTE format('GRANT USAGE ON SEQUENCE %s TO %I', v_sequence, 'step07_rls_test');
END
$sequence_grant$;

-- The deferred tenant-context guard (0021) calls the first helper as the
-- invoking user. The deferred disposition validators (0015/0016) call the
-- second one the same way. Trigger firing itself needs no EXECUTE on a trigger
-- function, so these two are the only function grants.
GRANT EXECUTE ON FUNCTION identity.assert_tenant_context(text) TO step07_rls_test;
GRANT EXECUTE ON FUNCTION sales.check_source_line_disposition(text, bigint) TO step07_rls_test;
GRANT EXECUTE ON FUNCTION identity.assert_partial_for_org(text) TO step07_rls_test;
GRANT EXECUTE ON FUNCTION identity.assert_open_case_guard_for_org(text) TO step07_rls_test;

-- ===========================================================================
-- E. Postconditions: assert the exact state or abort the transaction.
-- ===========================================================================
DO $postconditions$
DECLARE
  v_role      CONSTANT text    := 'step07_rls_test';
  v_role_oid  CONSTANT regrole := 'step07_rls_test'::regrole;
  v_database  CONSTANT text    := 'learn_mcp_step07_test';
  v_schemas   CONSTANT text[]  := ARRAY['staging', 'sales_2nf', 'identity', 'sales'];
  v_tables    CONSTANT oid[]   := ARRAY[
    'staging.flat_sales'::regclass::oid,
    'staging.sales_lines'::regclass::oid,
    'staging.sales_line_products'::regclass::oid,
    'sales_2nf.order_headers'::regclass::oid,
    'sales_2nf.order_lines'::regclass::oid,
    'sales_2nf.product_catalog'::regclass::oid,
    'sales_2nf.line_products'::regclass::oid,
    'identity.customers'::regclass::oid,
    'identity.identity_sources'::regclass::oid,
    'identity.idempotency_keys'::regclass::oid,
    'identity.review_case_state'::regclass::oid,
    'identity.review_case_sources'::regclass::oid,
    'identity.review_decisions'::regclass::oid,
    'identity.review_decision_sources'::regclass::oid,
    'identity.review_decision_cases'::regclass::oid,
    'identity.customer_resolutions'::regclass::oid,
    'identity.review_open_case_sources'::regclass::oid,
    'identity.review_decision_residuals'::regclass::oid,
    'identity.review_cases'::regclass::oid,
    'identity.review_case_events'::regclass::oid,
    'sales.customers'::regclass::oid,
    'sales.orders'::regclass::oid,
    'sales.source_line_registry'::regclass::oid,
    'sales.order_items'::regclass::oid,
    'sales.unallocated_order_lines'::regclass::oid,
    'sales.idempotency_keys'::regclass::oid,
    'sales.categories'::regclass::oid,
    'sales.products'::regclass::oid
  ];
  v_sequence  CONSTANT regclass := pg_get_serial_sequence('staging.flat_sales', 'row_id')::regclass;
  v_table_privileges CONSTANT text[] := ARRAY['DELETE', 'INSERT', 'SELECT', 'UPDATE'];
  v_functions CONSTANT regprocedure[] := ARRAY[
    'identity.assert_tenant_context(text)'::regprocedure,
    'sales.check_source_line_disposition(text, bigint)'::regprocedure,
    'identity.assert_partial_for_org(text)'::regprocedure,
    'identity.assert_open_case_guard_for_org(text)'::regprocedure
  ];
  v_role_row  pg_roles;
  v_table     oid;
  v_expected  oid[];
  v_found     oid[];
  v_privs     text[];
  v_grantable bigint;
  v_name      text;
  v_detail    text;
  v_func      regprocedure;
BEGIN
  IF v_sequence IS NULL THEN
    RAISE EXCEPTION 'Postcondition failed: staging.flat_sales.row_id has no serial sequence';
  END IF;

  -- Exact role attributes.
  SELECT * INTO v_role_row FROM pg_roles WHERE rolname = v_role;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Postcondition failed: role % does not exist', v_role;
  END IF;
  IF NOT v_role_row.rolcanlogin
     OR v_role_row.rolsuper
     OR v_role_row.rolbypassrls
     OR v_role_row.rolcreatedb
     OR v_role_row.rolcreaterole
     OR v_role_row.rolreplication THEN
    RAISE EXCEPTION 'Postcondition failed: role % does not have the restricted attribute set', v_role;
  END IF;

  -- Session defaults could hijack unqualified names; none are expected.
  IF v_role_row.rolconfig IS NOT NULL THEN
    RAISE EXCEPTION 'Postcondition failed: role % has session defaults (%); review them',
      v_role, v_role_row.rolconfig;
  END IF;

  -- No memberships in either direction.
  SELECT string_agg(format('%s -> %s', m.member::regrole, m.roleid::regrole), ', ')
    INTO v_detail
  FROM pg_auth_members m
  WHERE m.member = v_role_oid OR m.roleid = v_role_oid;
  IF v_detail IS NOT NULL THEN
    RAISE EXCEPTION 'Postcondition failed: role % has memberships (%)', v_role, v_detail;
  END IF;

  -- No ownership of a database, schema, table, sequence or function.
  IF EXISTS (SELECT 1 FROM pg_database WHERE datdba = v_role_oid)
     OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner = v_role_oid)
     OR EXISTS (SELECT 1 FROM pg_class WHERE relowner = v_role_oid)
     OR EXISTS (SELECT 1 FROM pg_proc WHERE proowner = v_role_oid) THEN
    RAISE EXCEPTION 'Postcondition failed: role % owns an object', v_role;
  END IF;

  -- Exactly SELECT, INSERT, UPDATE, DELETE on each allowlisted table, with no
  -- grant option.
  FOREACH v_table IN ARRAY v_tables LOOP
    SELECT array_agg(DISTINCT acl.privilege_type ORDER BY acl.privilege_type),
           count(*) FILTER (WHERE acl.is_grantable)
      INTO v_privs, v_grantable
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE c.oid = v_table AND acl.grantee = v_role_oid;

    IF v_privs IS DISTINCT FROM v_table_privileges THEN
      RAISE EXCEPTION 'Postcondition failed: direct privileges on % are %, expected %',
        v_table, coalesce(v_privs::text, '<none>'), v_table_privileges;
    END IF;
    IF v_grantable > 0 THEN
      RAISE EXCEPTION 'Postcondition failed: % has a WITH GRANT OPTION grant', v_table;
    END IF;
  END LOOP;

  -- No direct ACL entry, on any object class, may carry a grant option. A NULL
  -- ACL expands to no rows, which correctly means no direct grant option.
  IF EXISTS (
    SELECT 1 FROM pg_database d  CROSS JOIN LATERAL aclexplode(d.datacl) acl
    WHERE acl.grantee = v_role_oid AND acl.is_grantable
    UNION ALL
    SELECT 1 FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) acl
    WHERE acl.grantee = v_role_oid AND acl.is_grantable
    UNION ALL
    SELECT 1 FROM pg_class c     CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE acl.grantee = v_role_oid AND acl.is_grantable
    UNION ALL
    SELECT 1 FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) acl
    WHERE acl.grantee = v_role_oid AND acl.is_grantable
    UNION ALL
    SELECT 1 FROM pg_proc p      CROSS JOIN LATERAL aclexplode(p.proacl) acl
    WHERE acl.grantee = v_role_oid AND acl.is_grantable
  ) THEN
    RAISE EXCEPTION 'Postcondition failed: role % holds a direct ACL entry WITH GRANT OPTION', v_role;
  END IF;

  -- The only relations with any direct grant are the allowlisted tables.
  SELECT array_agg(DISTINCT c.oid ORDER BY c.oid)
    INTO v_found
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL aclexplode(c.relacl) acl
  WHERE acl.grantee = v_role_oid
    AND c.relkind <> 'S'
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg\_toast%'
    AND n.nspname NOT LIKE 'pg\_temp%';

  SELECT array_agg(t ORDER BY t) INTO v_expected FROM unnest(v_tables) t;

  IF v_found IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'Postcondition failed: relations with direct grants are %, expected exactly the allowlisted test tables %',
      coalesce(v_found::text, '<none>'), v_expected;
  END IF;

  -- Explicitly: no direct grant on any other RLS-enabled (tenant) table.
  IF EXISTS (
    SELECT 1
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE acl.grantee = v_role_oid
      AND c.relrowsecurity
      AND NOT (c.oid = ANY (v_tables))
  ) THEN
    RAISE EXCEPTION 'Postcondition failed: role % has a direct grant on an RLS-enabled table outside the allowlist', v_role;
  END IF;

  -- Exactly one sequence with a direct grant, and it is USAGE only.
  SELECT array_agg(DISTINCT c.oid ORDER BY c.oid)
    INTO v_found
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL aclexplode(c.relacl) acl
  WHERE acl.grantee = v_role_oid
    AND c.relkind = 'S'
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg\_toast%'
    AND n.nspname NOT LIKE 'pg\_temp%';

  IF v_found IS DISTINCT FROM ARRAY[v_sequence::oid] THEN
    RAISE EXCEPTION 'Postcondition failed: sequences with direct grants are %, expected only %',
      coalesce(v_found::text, '<none>'), v_sequence;
  END IF;

  SELECT array_agg(DISTINCT acl.privilege_type ORDER BY acl.privilege_type)
    INTO v_privs
  FROM pg_class c
  CROSS JOIN LATERAL aclexplode(c.relacl) acl
  WHERE c.oid = v_sequence AND acl.grantee = v_role_oid;
  IF v_privs IS DISTINCT FROM ARRAY['USAGE'] THEN
    RAISE EXCEPTION 'Postcondition failed: sequence % privileges are %, expected USAGE only',
      v_sequence, coalesce(v_privs::text, '<none>');
  END IF;

  -- No column-level grants anywhere.
  IF EXISTS (
    SELECT 1
    FROM pg_attribute a
    CROSS JOIN LATERAL aclexplode(a.attacl) acl
    WHERE acl.grantee = v_role_oid
      AND a.attnum > 0
      AND NOT a.attisdropped
  ) THEN
    RAISE EXCEPTION 'Postcondition failed: role % has direct column privileges', v_role;
  END IF;

  -- Exactly USAGE on the four schemas, and no direct grant on any other schema.
  FOREACH v_name IN ARRAY v_schemas LOOP
    SELECT array_agg(DISTINCT acl.privilege_type ORDER BY acl.privilege_type)
      INTO v_privs
    FROM pg_namespace n
    CROSS JOIN LATERAL aclexplode(n.nspacl) acl
    WHERE n.nspname = v_name AND acl.grantee = v_role_oid;

    IF v_privs IS DISTINCT FROM ARRAY['USAGE'] THEN
      RAISE EXCEPTION 'Postcondition failed: direct privileges on schema % are %, expected USAGE',
        v_name, coalesce(v_privs::text, '<none>');
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM pg_namespace n
    CROSS JOIN LATERAL aclexplode(n.nspacl) acl
    WHERE acl.grantee = v_role_oid
      AND NOT (n.nspname = ANY (v_schemas))
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\_toast%'
      AND n.nspname NOT LIKE 'pg\_temp%'
  ) THEN
    RAISE EXCEPTION 'Postcondition failed: role % has a direct grant on another schema', v_role;
  END IF;

  -- Exactly CONNECT on the database.
  SELECT array_agg(DISTINCT acl.privilege_type ORDER BY acl.privilege_type)
    INTO v_privs
  FROM pg_database d
  CROSS JOIN LATERAL aclexplode(d.datacl) acl
  WHERE d.datname = v_database AND acl.grantee = v_role_oid;

  IF v_privs IS DISTINCT FROM ARRAY['CONNECT'] THEN
    RAISE EXCEPTION 'Postcondition failed: direct database privileges are %, expected CONNECT',
      coalesce(v_privs::text, '<none>');
  END IF;

  -- Exactly EXECUTE on the two reviewed helpers, without a grant option,
  -- and no direct grant on any other application function.
  SELECT array_agg(DISTINCT p.oid ORDER BY p.oid)
    INTO v_found
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  CROSS JOIN LATERAL aclexplode(p.proacl) acl
  WHERE acl.grantee = v_role_oid
    AND n.nspname NOT IN ('pg_catalog', 'information_schema');

  IF v_found IS DISTINCT FROM (
    SELECT array_agg(f::oid ORDER BY f::oid) FROM unnest(v_functions) f
  ) THEN
    RAISE EXCEPTION 'Postcondition failed: functions with direct grants are %, expected exactly %',
      coalesce(v_found::text, '<none>'), v_functions;
  END IF;

  FOREACH v_func IN ARRAY v_functions LOOP
    SELECT array_agg(DISTINCT acl.privilege_type ORDER BY acl.privilege_type)
      INTO v_privs
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(p.proacl) acl
    WHERE p.oid = v_func
      AND acl.grantee = v_role_oid;

    IF v_privs IS DISTINCT FROM ARRAY['EXECUTE'] THEN
      RAISE EXCEPTION 'Postcondition failed: privileges on % are %, expected EXECUTE',
        v_func, coalesce(v_privs::text, '<none>');
    END IF;
  END LOOP;

  RAISE NOTICE 'Postconditions passed: role % is restricted, owns nothing, has no memberships, and holds only the allowlisted direct grants', v_role;
END
$postconditions$;

-- Effective privileges that come from PUBLIC, not from this role's ACL
-- entries. They are reported for the operator and deliberately not changed.
DO $inherited$
BEGIN
  RAISE NOTICE 'Inherited through PUBLIC (not direct grants): TEMPORARY on the database = %, USAGE on schema public = %',
    has_database_privilege('step07_rls_test', current_database(), 'TEMPORARY'),
    has_schema_privilege('step07_rls_test', 'public', 'USAGE');
  RAISE NOTICE 'These are PostgreSQL defaults. This script neither grants nor revokes PUBLIC privileges.';
END
$inherited$;

COMMIT;
