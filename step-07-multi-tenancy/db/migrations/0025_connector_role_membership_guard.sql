-- Connector role membership guard.
--
-- 0023 checked only that mcp_connector is a member of no other role. A
-- membership is one two-sided row in pg_auth_members: another role can also be
-- a member of mcp_connector, and then it may administer the connector
-- (admin_option), inherit its grants or assume it (SET ROLE). Both directions
-- are part of the same least-privilege invariant.
--
-- This migration changes nothing. A membership can be a deliberate operator
-- decision, so it raises instead of revoking, and it names only the roles the
-- catalog actually reports. No grantor, operator or environment is assumed.
--
-- 0023 creates the connector role, but a cluster may not have run it yet, so
-- this check is a no-op when mcp_connector does not exist.

DO $$
DECLARE
  v_members_of_connector text;
  v_roles_held_by_connector text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_connector') THEN
    -- Direction 1: no other role may be a member of mcp_connector.
    SELECT string_agg(member::regrole::text, ', ' ORDER BY member::regrole::text)
      INTO v_members_of_connector
    FROM pg_auth_members
    WHERE roleid = 'mcp_connector'::regrole;

    IF v_members_of_connector IS NOT NULL THEN
      RAISE EXCEPTION 'Unexpected membership in mcp_connector: role(s) % hold it. Remove the membership deliberately; this migration changes no roles.', v_members_of_connector;
    END IF;

    -- Direction 2: mcp_connector may not be a member of any other role.
    SELECT string_agg(roleid::regrole::text, ', ' ORDER BY roleid::regrole::text)
      INTO v_roles_held_by_connector
    FROM pg_auth_members
    WHERE member = 'mcp_connector'::regrole;

    IF v_roles_held_by_connector IS NOT NULL THEN
      RAISE EXCEPTION 'Unexpected membership of mcp_connector: it is a member of role(s) %. Remove the membership deliberately; this migration changes no roles.', v_roles_held_by_connector;
    END IF;
  END IF;
END
$$;
