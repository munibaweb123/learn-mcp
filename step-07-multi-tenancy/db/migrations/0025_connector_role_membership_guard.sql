-- Connector role membership guard, compatible with Neon's managed roles.
--
-- 0023 proved only that mcp_connector is a member of no other role. A
-- membership is one two-sided row in pg_auth_members, so the other direction
-- matters too: a role that is a member of mcp_connector may administer it
-- (admin_option), inherit its grants (inherit_option) or assume it
-- (set_option). The outbound direction stays absolute: mcp_connector must
-- never inherit another role's privileges, including a Neon superuser role.
--
-- On Neon, creating a role with SQL leaves one platform-managed incoming row:
-- the current database owner (neondb_owner) holds mcp_connector with
-- admin_option = true, inherit_option = false and set_option = false, granted
-- by cloud_admin. Exactly that row is accepted, and nothing else:
--   * the member must be the owner from pg_database.datdba, never a name;
--   * cloud_admin is looked up in pg_roles, so a database without it (local
--     PostgreSQL) never references a nonexistent role;
--   * all three options are checked, so a change to any of them fails;
--   * a second incoming row fails, and every outbound row fails.
--
-- Residual risk: admin_option lets the database owner delegate the connector
-- role. inherit_option and set_option are false, so the owner cannot act as
-- the connector or inherit its grants. This migration changes no roles: it
-- raises instead of granting or revoking.
--
-- 0023 creates the connector role, but a cluster may not have run it yet, so
-- this check is a no-op when mcp_connector does not exist.

DO $$
DECLARE
  v_connector oid;
  v_database_owner oid;
  v_cloud_admin oid;
  v_incoming_count bigint;
  v_incoming_roles text;
  v_outgoing_roles text;
  v_member oid;
  v_grantor oid;
  v_admin_option boolean;
  v_inherit_option boolean;
  v_set_option boolean;
BEGIN
  SELECT oid INTO v_connector
  FROM pg_roles
  WHERE rolname = 'mcp_connector';

  IF v_connector IS NULL THEN
    RETURN;
  END IF;

  -- Outbound: absolute. No exception for any role, Neon or otherwise.
  SELECT string_agg(roleid::regrole::text, ', ' ORDER BY roleid::regrole::text)
    INTO v_outgoing_roles
  FROM pg_auth_members
  WHERE member = v_connector;

  IF v_outgoing_roles IS NOT NULL THEN
    RAISE EXCEPTION 'mcp_connector must not be a member of any role; it holds: %', v_outgoing_roles;
  END IF;

  SELECT count(*) INTO v_incoming_count
  FROM pg_auth_members
  WHERE roleid = v_connector;

  IF v_incoming_count > 1 THEN
    SELECT string_agg(member::regrole::text, ', ' ORDER BY member::regrole::text)
      INTO v_incoming_roles
    FROM pg_auth_members
    WHERE roleid = v_connector;

    RAISE EXCEPTION 'mcp_connector has % incoming memberships (%). Only one administrative database-owner membership is allowed.', v_incoming_count, v_incoming_roles;
  END IF;

  -- Zero incoming rows is valid on standalone PostgreSQL. One row must match
  -- the documented Neon platform grant exactly.
  IF v_incoming_count = 1 THEN
    SELECT datdba INTO v_database_owner
    FROM pg_database
    WHERE datname = current_database();

    SELECT oid INTO v_cloud_admin
    FROM pg_roles
    WHERE rolname = 'cloud_admin';

    SELECT member, grantor, admin_option, inherit_option, set_option
      INTO v_member, v_grantor, v_admin_option, v_inherit_option, v_set_option
    FROM pg_auth_members
    WHERE roleid = v_connector;

    IF v_member IS DISTINCT FROM v_database_owner THEN
      RAISE EXCEPTION 'Unexpected member of mcp_connector: %. Only the current database owner may hold it.', v_member::regrole;
    END IF;

    -- A NULL v_cloud_admin means the role does not exist here, so the
    -- comparison fails closed instead of matching.
    IF v_cloud_admin IS NULL OR v_grantor IS DISTINCT FROM v_cloud_admin THEN
      RAISE EXCEPTION 'Unexpected grantor for the mcp_connector membership. Only cloud_admin may grant it.';
    END IF;

    IF v_admin_option IS DISTINCT FROM true
       OR v_inherit_option IS DISTINCT FROM false
       OR v_set_option IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'The mcp_connector membership must have admin_option = true, inherit_option = false and set_option = false.';
    END IF;
  END IF;
END
$$;
