-- Dedicated Worker connector role.
--
-- It is created with SQL, so it does not receive membership in neon_superuser
-- (Neon grants that only to roles created in the Console/API or by
-- `neon roles create` without --access). It has no password here: credential
-- provisioning is a separate controlled operation, and the credential belongs
-- in the Hyperdrive configuration, never in a migration or in the Worker.
--
-- The grants below cover only the SQL the Worker runs today (the read-only
-- sales tools). INSERT/UPDATE/sequence grants for create_order and the
-- idempotency reservation are deliberately absent until that SQL exists and
-- has been reviewed.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_connector') THEN
    EXECUTE 'CREATE ROLE mcp_connector LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION';
  END IF;
END
$$;

-- Postcondition: exact attributes, no membership and no ownership.
DO $$
DECLARE
  v_role pg_roles;
BEGIN
  SELECT * INTO v_role FROM pg_roles WHERE rolname = 'mcp_connector';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'mcp_connector was not created';
  END IF;

  IF v_role.rolsuper OR v_role.rolbypassrls OR v_role.rolcreatedb
     OR v_role.rolcreaterole OR v_role.rolreplication
     OR NOT v_role.rolcanlogin THEN
    RAISE EXCEPTION 'mcp_connector has unexpected role attributes';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_auth_members m
    JOIN pg_roles member_role ON member_role.oid = m.member
    WHERE member_role.rolname = 'mcp_connector'
  ) THEN
    RAISE EXCEPTION 'mcp_connector must not be a member of any role';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_class WHERE relowner = 'mcp_connector'::regrole)
     OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner = 'mcp_connector'::regrole)
     OR EXISTS (SELECT 1 FROM pg_proc WHERE proowner = 'mcp_connector'::regrole) THEN
    RAISE EXCEPTION 'mcp_connector must not own any object';
  END IF;
END
$$;

-- Only the schemas the Worker's SQL uses.
GRANT USAGE ON SCHEMA sales TO mcp_connector;
GRANT USAGE ON SCHEMA sales_2nf TO mcp_connector;

-- Read tools: answer_business_question, compare_designs and describe_schema.
-- describe_schema reads catalogs only and needs no table grant.
GRANT SELECT ON
  sales.customers,
  sales.categories,
  sales.products,
  sales.orders,
  sales.order_items,
  sales.source_line_registry,
  sales.unallocated_order_lines
TO mcp_connector;

GRANT SELECT ON
  sales_2nf.order_lines,
  sales_2nf.line_products
TO mcp_connector;
