import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Source-level checks for 0022. Actual RLS behavior needs a PostgreSQL
 * integration test; these tests prove the migration covers exactly the
 * tenant-owned tables with the approved policy shape.
 */

const DIR = path.resolve(import.meta.dirname, "../../db/migrations");
const files = readdirSync(DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort();
const read = (name: string) => readFileSync(path.join(DIR, name), "utf8");

const rls = read("0022_tenant_row_level_security.sql");
/** Statements only: comments may explain what the migration deliberately omits. */
const rlsSql = rls.replace(/--[^\n]*/g, "");
const baseline = files
  .filter((name) => Number(name.slice(0, 4)) <= 21)
  .map(read)
  .join("\n");

/** Every table created by 0001-0021 whose definition has an org_id column. */
function tenantTablesFromBaseline(): string[] {
  const tables: string[] = [];
  const pattern = /CREATE TABLE (?:IF NOT EXISTS )?([a-z0-9_]+\.[a-z0-9_]+) \(([\s\S]*?)\n\);/g;
  for (const match of baseline.matchAll(pattern)) {
    if (/\borg_id\b/.test(match[2] as string)) tables.push(match[1] as string);
  }
  return tables;
}

function matches(pattern: RegExp): string[] {
  return [...rls.matchAll(pattern)].map((match) => match[1] as string);
}

const enable = matches(/ALTER TABLE ([a-z0-9_]+\.[a-z0-9_]+) ENABLE ROW LEVEL SECURITY;/g);
const force = matches(/ALTER TABLE ([a-z0-9_]+\.[a-z0-9_]+) FORCE ROW LEVEL SECURITY;/g);
const policies = matches(
  /CREATE POLICY tenant_isolation\nON ([a-z0-9_]+\.[a-z0-9_]+)\nFOR ALL\nTO PUBLIC\nUSING \(org_id = current_setting\('app\.tenant_id', true\)\)\nWITH CHECK \(org_id = current_setting\('app\.tenant_id', true\)\);/g,
);

const expected = tenantTablesFromBaseline().sort();

describe("0022 tenant row-level security", () => {
  it("is the migration right after 0021", () => {
    expect(files.indexOf("0022_tenant_row_level_security.sql")).toBe(
      files.indexOf("0021_tenant_context_validator_guards.sql") + 1,
    );
  });

  it("covers exactly the 28 tenant-owned tables", () => {
    expect(expected).toHaveLength(28);
    expect([...enable].sort()).toEqual(expected);
  });

  it("enables and forces RLS on every tenant table", () => {
    expect([...force].sort()).toEqual(expected);
  });

  it("has exactly one policy per table, with no duplicates", () => {
    expect([...policies].sort()).toEqual(expected);
    expect(new Set(policies).size).toBe(28);
    expect(rls.match(/CREATE POLICY/g)).toHaveLength(28);
  });

  it("uses FOR ALL TO PUBLIC with the exact tenant expression", () => {
    expect(policies).toHaveLength(28);
    expect(rls).toContain(
      "USING (org_id = current_setting('app.tenant_id', true))",
    );
    expect(rls).toContain(
      "WITH CHECK (org_id = current_setting('app.tenant_id', true))",
    );
  });

  it("never touches the infrastructure ledger", () => {
    expect(rlsSql).not.toContain("schema_migrations");
  });

  it("introduces no grants, roles, privileged bypasses or restrictive policies", () => {
    expect(rlsSql).not.toMatch(/\bGRANT\b/i);
    expect(rlsSql).not.toMatch(/CREATE\s+ROLE/i);
    expect(rlsSql).not.toMatch(/ALTER\s+ROLE/i);
    expect(rlsSql).not.toMatch(/BYPASSRLS/i);
    expect(rlsSql).not.toMatch(/SECURITY\s+DEFINER/i);
    expect(rlsSql).not.toMatch(/AS\s+RESTRICTIVE/i);
  });

  it("leaves migrations 0001-0021 in place", () => {
    expect(files.filter((name) => Number(name.slice(0, 4)) <= 21)).toHaveLength(21);
  });
});
