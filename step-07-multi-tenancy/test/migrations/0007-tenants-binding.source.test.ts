import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Source-level checks for the D1 registry migration 0007. It reads the actual
 * file and checks the index definition, not just the filename.
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const MIGRATION = path.join(ROOT, "migrations", "0007_tenants_enterprise_binding_unique.sql");

const sql = readFileSync(MIGRATION, "utf8").replace(/--[^\n]*/g, "");

describe("migration 0007: enterprise binding uniqueness", () => {
  it("creates one unique index on the registry binding column", () => {
    const creates = [...sql.matchAll(/CREATE\s+UNIQUE\s+INDEX/gi)];
    expect(creates).toHaveLength(1);

    expect(sql).toMatch(
      /CREATE\s+UNIQUE\s+INDEX\s+"tenants_enterprise_binding_unique"\s+ON\s+"tenants"\s*\(\s*"database_binding"\s*\)/i,
    );
  });

  it("applies only to enterprise rows, leaving shared HYPERDRIVE reuse alone", () => {
    expect(sql).toMatch(/WHERE\s+"tier"\s*=\s*'enterprise'/i);
    expect(sql).not.toMatch(/WHERE[\s\S]*"tier"\s*=\s*'shared'/i);
    expect(sql).not.toMatch(/WHERE[\s\S]*"database_binding"\s*=\s*'HYPERDRIVE'/i);
  });

  it("does not drop or alter existing data", () => {
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/\bDELETE\b/i);
    expect(sql).not.toMatch(/\bUPDATE\b/i);
    expect(sql).not.toMatch(/\bINSERT\b/i);
  });
});
