import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Source-level checks for 0023 and 0026. It parses the migration's actual statements
 * (attributes, grant entries) instead of only searching for keywords.
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const DIR = path.join(ROOT, "db/migrations");
const files = readdirSync(DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort();
const read = (name: string) => readFileSync(path.join(DIR, name), "utf8");

const migration = read("0023_mcp_connector_role.sql");
const sql = migration.replace(/--[^\n]*/g, "");

const EXPECTED_GRANTS = new Set([
  "USAGE SCHEMA SALES",
  "USAGE SCHEMA SALES_2NF",
  "SELECT sales.customers",
  "SELECT sales.categories",
  "SELECT sales.products",
  "SELECT sales.orders",
  "SELECT sales.order_items",
  "SELECT sales.source_line_registry",
  "SELECT sales.unallocated_order_lines",
  "SELECT sales_2nf.order_lines",
  "SELECT sales_2nf.line_products",
]);

function parsedGrants(): Set<string> {
  const grants = new Set<string>();
  const pattern = /GRANT\s+([A-Z]+)\s+ON\s+([^;]+?)\s+TO\s+mcp_connector;/g;
  for (const match of sql.matchAll(pattern)) {
    const privilege = match[1] as string;
    const objects = (match[2] as string).trim();
    if (objects.toUpperCase().startsWith("SCHEMA ")) {
      grants.add(`${privilege} ${objects.toUpperCase()}`);
      continue;
    }
    for (const object of objects.split(",").map((part) => part.trim()).filter(Boolean)) {
      grants.add(`${privilege} ${object}`);
    }
  }
  return grants;
}

describe("0023 mcp_connector role", () => {
  it("is the migration right after 0022", () => {
    expect(files.indexOf("0023_mcp_connector_role.sql")).toBe(
      files.indexOf("0022_tenant_row_level_security.sql") + 1,
    );
  });

  it("creates the role with exactly the intended attributes", () => {
    const statement = sql.match(/CREATE ROLE\s+mcp_connector\s+([^;']+)/i)?.[1] ?? "";
    const attributes = new Set(
      statement.trim().split(/\s+/).map((attribute) => attribute.toUpperCase()),
    );

    expect(attributes).toEqual(
      new Set([
        "LOGIN",
        "NOSUPERUSER",
        "NOBYPASSRLS",
        "NOCREATEDB",
        "NOCREATEROLE",
        "NOREPLICATION",
      ]),
    );
  });

  it("grants exactly the privileges of the original sales queries", () => {
    expect(parsedGrants()).toEqual(EXPECTED_GRANTS);
  });

  it("grants nothing beyond SELECT and schema USAGE", () => {
    for (const entry of parsedGrants()) {
      expect(entry.startsWith("SELECT ") || entry.startsWith("USAGE SCHEMA ")).toBe(true);
    }
  });

  it("has no blanket, write, DDL or ledger privileges", () => {
    expect(sql).not.toMatch(/\bALL\b/);
    for (const forbidden of ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "CREATE", "CONNECT", "TEMPORARY"]) {
      expect(sql).not.toMatch(new RegExp(`GRANT\\s+${forbidden}\\b`, "i"));
    }
    expect(sql).not.toContain("schema_migrations");
  });

  it("has no role membership, ownership or password", () => {
    expect(sql).not.toMatch(/neon_superuser|neon_service|cloud_admin/i);
    expect(sql).not.toMatch(/OWNER TO/i);
    expect(sql).not.toMatch(/PASSWORD/i);
    expect(sql).not.toMatch(/WITH\s+ADMIN\s+OPTION/i);
    expect(sql).not.toMatch(/SET\s+ROLE/i);
    // Every "TO mcp_connector" belongs to a parsed object grant.
    const targets = [...sql.matchAll(/TO\s+mcp_connector/g)].length;
    expect(targets).toBe([...sql.matchAll(/GRANT\s+[A-Z]+\s+ON\s+[^;]+?TO\s+mcp_connector;/g)].length);
  });

  it("leaves migrations 0001-0022 in place", () => {
    expect(files.filter((name) => Number(name.slice(0, 4)) <= 22)).toHaveLength(22);
  });
});

describe("current Worker surface", () => {
  it("registers only approved tools, with no PostgreSQL sales writes", () => {
    const server = readFileSync(path.join(ROOT, "src/server.ts"), "utf8");
    const names = [...server.matchAll(/registerTool\(\s*\n?\s*"([a-z_]+)"/g)].map(
      (match) => match[1],
    );

    expect(names.sort()).toEqual(
      [
        "answer_business_question",
        "compare_designs",
        "describe_schema",
        "get_company_settings",
        "invite_member",
        "list_company_members",
        "list_my_companies",
        "remove_member",
        "update_company_settings",
        "whoami",
      ].sort(),
    );
    // Membership writes are confined to Better Auth D1.
    expect(names.filter((name) => /create|insert|update|delete|seed/.test(name))).toEqual([
      "update_company_settings",
    ]);
  });

  it("exposes no write method on the sales store", () => {
    const store = readFileSync(path.join(ROOT, "src/sales-store.ts"), "utf8");
    const block = store.match(/export type SalesStore = \{([\s\S]*?)\n\};/)?.[1] ?? "";
    const methods = [...block.matchAll(/^\s{2}([a-zA-Z]+)\(/gm)].map((match) => match[1]);

    expect(methods.sort()).toEqual(
      ["answerBusinessQuestion", "compareDesigns", "describeSchema"].sort(),
    );
  });
});

it("limits new grants to the settings projection and four editable columns", () => {
  const sql = read("0026_company_settings.sql").replace(/\s+/g, " ");
  expect(sql.match(/GRANT .*?;/gi)).toEqual([
    "GRANT SELECT (org_id, currency, timezone, fiscal_year_start, sales_threshold), UPDATE (currency, timezone, fiscal_year_start, sales_threshold) ON sales.company_settings TO mcp_connector;",
  ]);
  expect(sql).not.toMatch(/ALTER ROLE|OWNER TO|BYPASSRLS|SECURITY DEFINER/i);
  expect(sql).toContain("WITH CHECK (org_id = current_setting('app.tenant_id', true))");
});
