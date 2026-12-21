import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Source-level checks for 0025. It parses the migration's catalog predicates
 * instead of only searching for keywords, so each membership direction must be
 * a real pg_auth_members query, in both directions, inside the existence guard.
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

describe("0025 connector role membership guard", () => {
  it("is a validly named migration right after 0024", () => {
    expect(NAME).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
    expect(files.indexOf(NAME)).toBe(
      files.indexOf("0024_revoke_public_function_execute.sql") + 1,
    );
  });

  it("checks that no other role is a member of mcp_connector", () => {
    expect(sql).toMatch(
      /FROM\s+pg_auth_members\s+WHERE\s+roleid\s*=\s*'mcp_connector'::regrole/i,
    );
  });

  it("checks that mcp_connector is a member of no other role", () => {
    expect(sql).toMatch(
      /FROM\s+pg_auth_members\s+WHERE\s+member\s*=\s*'mcp_connector'::regrole/i,
    );
  });

  it("runs both directions only behind an mcp_connector existence guard", () => {
    const guard = sql.search(
      /EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+pg_roles\s+WHERE\s+rolname\s*=\s*'mcp_connector'\s*\)/i,
    );
    const holders = sql.search(/FROM\s+pg_auth_members\s+WHERE\s+roleid/i);
    const memberships = sql.search(/FROM\s+pg_auth_members\s+WHERE\s+member/i);

    expect(guard).toBeGreaterThanOrEqual(0);
    expect(holders).toBeGreaterThan(guard);
    expect(memberships).toBeGreaterThan(guard);
  });

  it("fails clearly for each direction instead of changing roles", () => {
    expect([...sql.matchAll(/RAISE\s+EXCEPTION/gi)]).toHaveLength(2);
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
    ]) {
      expect(sql).not.toMatch(new RegExp(`\\b${forbidden}\\b`, "i"));
    }
  });

  it("hardcodes no role or grantor but mcp_connector", () => {
    expect(sql).not.toMatch(/step07_owner|neon_superuser|cloud_admin|\bpostgres\b/i);
    expect([...sql.matchAll(/'([^']+)'::regrole/g)].map((match) => match[1])).toEqual([
      "mcp_connector",
      "mcp_connector",
    ]);
  });

  it("leaves migrations 0001-0024 in place", () => {
    expect(files.filter((name) => Number(name.slice(0, 4)) <= 24)).toHaveLength(24);
  });
});
