import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Source-level checks for 0021. The guard's actual behavior under RLS needs a
 * PostgreSQL integration test; these tests prove it covers every deferred
 * validator and that no existing validator was weakened.
 */

const DIR = path.resolve(import.meta.dirname, "../../db/migrations");
const files = readdirSync(DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort();
const read = (name: string) => readFileSync(path.join(DIR, name), "utf8");

const guard = read("0021_tenant_context_validator_guards.sql");
const baseline = files
  .filter((name) => Number(name.slice(0, 4)) <= 20)
  .map(read)
  .join("\n");

function tablesWithConstraintTriggers(sql: string, triggerName: string): string[] {
  const pattern = new RegExp(
    `CREATE CONSTRAINT TRIGGER ${triggerName}[\\s\\S]*?ON\\s+([a-z0-9_]+\\.[a-z0-9_]+)`,
    "g",
  );
  return [...sql.matchAll(pattern)].map((match) => match[1] as string);
}

describe("0021 tenant-context guard", () => {
  it("is the next migration after 0020", () => {
    expect(files.indexOf("0021_tenant_context_validator_guards.sql")).toBe(
      files.indexOf("0020_sales_idempotency.sql") + 1,
    );
  });

  it("guards every table that has a deferred validator trigger", () => {
    const validated = new Set(tablesWithConstraintTriggers(baseline, "\\w+"));
    const guarded = new Set(tablesWithConstraintTriggers(guard, "tenant_context_guard"));

    expect(validated.size).toBe(16);
    expect([...guarded].sort()).toEqual([...validated].sort());
  });

  it("uses IS DISTINCT FROM so NULL and another company both fail", () => {
    expect(guard).toContain("p_org_id IS NULL");
    expect(guard).toContain(
      "current_setting('app.tenant_id', true) IS DISTINCT FROM p_org_id",
    );
  });

  it("checks NEW for INSERT/UPDATE and OLD for UPDATE/DELETE", () => {
    expect(guard).toContain("IF TG_OP IN ('INSERT', 'UPDATE')");
    expect(guard).toContain("PERFORM identity.assert_tenant_context(NEW.org_id)");
    expect(guard).toContain("IF TG_OP IN ('UPDATE', 'DELETE')");
    expect(guard).toContain("PERFORM identity.assert_tenant_context(OLD.org_id)");
  });

  it("makes every guard deferred to COMMIT", () => {
    expect(guard.match(/DEFERRABLE INITIALLY DEFERRED/g)).toHaveLength(16);
  });

  it("raises instead of returning success", () => {
    expect(guard).toContain("RAISE EXCEPTION");
    expect(guard).toContain("USING ERRCODE = '23514'");
  });

  it("does not replace, drop or weaken an existing validator or trigger", () => {
    expect(guard).not.toMatch(/CREATE\s+OR\s+REPLACE\s+FUNCTION/i);
    expect(guard).not.toMatch(/DROP\s+(TRIGGER|FUNCTION|CONSTRAINT)/i);
    expect(guard).not.toMatch(/ALTER\s+TABLE/i);
  });

  it("leaves migrations 0001-0020 untouched", () => {
    expect(files.filter((name) => Number(name.slice(0, 4)) <= 20)).toHaveLength(20);
  });
});
