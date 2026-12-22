import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Source-level checks for 0025. It parses the migration's catalog predicates
 * instead of only searching for keywords. Proving the guard's actual decisions
 * (which catalog rows it accepts or rejects) needs a PostgreSQL integration
 * test; these tests prove what the SQL says it will do.
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const DIR = path.join(ROOT, "db/migrations");
const files = readdirSync(DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort();
const read = (name: string) => readFileSync(path.join(DIR, name), "utf8");

const NAME = "0025_connector_role_membership_guard.sql";
const migration = read(NAME);
const sql = migration.replace(/--[^\n]*/g, "");

/** The outbound (mcp_connector as member) query and its rejection. */
const outboundBlock =
  sql.match(/SELECT\s+string_agg\(roleid[\s\S]*?END\s+IF;/i)?.[0] ?? "";

/** SQL with string literals blanked, so prose in messages is not read as code. */
const statements = sql.replace(/'(?:[^']|'')*'/g, "''");

describe("0025 connector role membership guard", () => {
  it("is a validly named migration right after 0024", () => {
    expect(NAME).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
    expect(files.indexOf(NAME)).toBe(
      files.indexOf("0024_revoke_public_function_execute.sql") + 1,
    );
  });

  it("guards both directions behind an mcp_connector existence guard", () => {
    const guard = sql.search(
      /SELECT\s+oid\s+INTO\s+v_connector\s+FROM\s+pg_roles\s+WHERE\s+rolname\s*=\s*'mcp_connector'/i,
    );
    const incoming = sql.search(/FROM\s+pg_auth_members\s+WHERE\s+roleid\s*=\s*v_connector/i);
    const outbound = sql.search(/FROM\s+pg_auth_members\s+WHERE\s+member\s*=\s*v_connector/i);

    expect(guard).toBeGreaterThanOrEqual(0);
    expect(incoming).toBeGreaterThan(guard);
    expect(outbound).toBeGreaterThan(guard);
  });

  it("rejects every outbound membership with no exception", () => {
    expect(outboundBlock).toMatch(/WHERE\s+member\s*=\s*v_connector/i);
    expect(outboundBlock).toMatch(/RAISE\s+EXCEPTION/i);
    // No owner, grantor or option predicates may soften this direction.
    expect(outboundBlock).not.toMatch(
      /v_database_owner|v_cloud_admin|admin_option|inherit_option|set_option/i,
    );
  });

  it("accepts no incoming membership on standalone PostgreSQL", () => {
    // The strict checks only run for exactly one row, so zero rows pass.
    expect(sql).toMatch(/IF\s+v_incoming_count\s*=\s*1\s+THEN/i);
    expect(sql).not.toMatch(/v_incoming_count\s*(<>|!=)\s*1/i);
    expect(sql).not.toMatch(/v_incoming_count\s*<>\s*0/i);
  });

  it("accepts exactly the Neon database-owner membership", () => {
    expect(sql).toMatch(
      /SELECT\s+datdba\s+INTO\s+v_database_owner\s+FROM\s+pg_database\s+WHERE\s+datname\s*=\s*current_database\(\)/i,
    );
    expect(sql).toMatch(/IF\s+v_member\s+IS\s+DISTINCT\s+FROM\s+v_database_owner\s+THEN/i);
  });

  it("rejects a wrong member", () => {
    expect(sql).toMatch(/v_member\s+IS\s+DISTINCT\s+FROM\s+v_database_owner/i);
    expect(sql).toMatch(
      /RAISE\s+EXCEPTION\s+'Unexpected member of mcp_connector/i,
    );
    // The owner is resolved from the catalog, never hardcoded.
    expect(sql).not.toMatch(/neondb_owner/i);
  });

  it("rejects a wrong grantor and fails closed when cloud_admin is absent", () => {
    expect(sql).toMatch(
      /SELECT\s+oid\s+INTO\s+v_cloud_admin\s+FROM\s+pg_roles\s+WHERE\s+rolname\s*=\s*'cloud_admin'/i,
    );
    expect(sql).toMatch(/v_cloud_admin\s+IS\s+NULL\s+OR\s+v_grantor\s+IS\s+DISTINCT\s+FROM\s+v_cloud_admin/i);
    // Never cast a role name that may not exist.
    expect(sql).not.toMatch(/'cloud_admin'\s*::\s*regrole/i);
  });

  it("rejects admin_option = false", () => {
    expect(sql).toMatch(/v_admin_option\s+IS\s+DISTINCT\s+FROM\s+true/i);
  });

  it("rejects inherit_option = true", () => {
    expect(sql).toMatch(/v_inherit_option\s+IS\s+DISTINCT\s+FROM\s+false/i);
  });

  it("rejects set_option = true", () => {
    expect(sql).toMatch(/v_set_option\s+IS\s+DISTINCT\s+FROM\s+false/i);
  });

  it("rejects additional incoming memberships", () => {
    expect(sql).toMatch(/IF\s+v_incoming_count\s*>\s*1\s+THEN/i);
    expect(sql).toMatch(
      /string_agg\(member::regrole::text[\s\S]*?WHERE\s+roleid\s*=\s*v_connector/i,
    );
    expect(sql).toMatch(/RAISE\s+EXCEPTION\s+'mcp_connector has % incoming memberships/i);
  });

  it("changes no roles and runs no DML or transaction control", () => {
    for (const forbidden of [
      "GRANT",
      "REVOKE",
      "CREATE ROLE",
      "ALTER ROLE",
      "DROP ROLE",
      "SET ROLE",
      "INSERT",
      "UPDATE",
      "DELETE",
      "TRUNCATE",
      "COMMIT",
      "ROLLBACK",
    ]) {
      expect(statements).not.toMatch(new RegExp(`\\b${forbidden}\\b`, "i"));
    }
    // The only BEGIN is the DO block's, not a transaction.
    expect(statements.match(/\bBEGIN\b/g)).toHaveLength(1);
  });

  it("leaves migrations 0001-0024 in place", () => {
    expect(files.filter((name) => Number(name.slice(0, 4)) <= 24)).toHaveLength(24);
  });
});
