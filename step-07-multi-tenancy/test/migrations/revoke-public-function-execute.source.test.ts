import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Source-level checks for 0024. It parses the actual REVOKE statements and
 * cross-checks each signature against the function definitions in 0001-0023.
 * Real ACL state requires a database test.
 */

const DIR = path.resolve(import.meta.dirname, "../../db/migrations");
const files = readdirSync(DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort();
const read = (name: string) => readFileSync(path.join(DIR, name), "utf8");

const migration = read("0024_revoke_public_function_execute.sql");
/** Statements only: comments may explain what is deliberately not done. */
const sql = migration.replace(/--[^\n]*/g, "");
const baseline = files
  .filter((name) => Number(name.slice(0, 4)) <= 23)
  .map(read)
  .join("\n");

const EXPECTED = [
  "identity.idempotency_keys_transition_guard()",
  "identity.identity_sources_immutable()",
  "identity.review_history_append_only()",
  "sales.assert_idempotency_final()",
  "sales.assert_order_item_origin()",
  "sales.assert_staging_line_disposition()",
  "sales.check_source_line_disposition(text, bigint)",
  "sales.idempotency_keys_transition_guard()",
  "sales.orders_origin_immutable()",
];

const revokes = [...migration.matchAll(/REVOKE EXECUTE ON FUNCTION\s+([^;]+?)\s+FROM PUBLIC;/g)].map(
  (match) => (match[1] as string).replace(/\s+/g, " ").trim(),
);

/** The last definition of a function, with its argument types normalized. */
function definedArgumentTypes(name: string): string[] | undefined {
  const pattern = new RegExp(
    `CREATE (?:OR REPLACE )?FUNCTION ${name.replace(".", "\\.")}\\s*\\(([\\s\\S]*?)\\)\\s*\\nRETURNS`,
    "g",
  );
  const matches = [...baseline.matchAll(pattern)];
  if (matches.length === 0) return undefined;

  const params = (matches.at(-1) as RegExpMatchArray)[1] as string;
  if (params.trim().length === 0) return [];
  return params
    .split(",")
    .map((param) => param.trim().split(/\s+/).slice(1).join(" ").toUpperCase())
    .filter(Boolean);
}

function signatureArgumentTypes(signature: string): string[] {
  const args = signature.slice(signature.indexOf("(") + 1, signature.lastIndexOf(")")).trim();
  if (args.length === 0) return [];
  return args.split(",").map((arg) => arg.trim().toUpperCase());
}

describe("0024 revoke PUBLIC execute", () => {
  it("is the migration right after 0023", () => {
    expect(files.indexOf("0024_revoke_public_function_execute.sql")).toBe(
      files.indexOf("0023_mcp_connector_role.sql") + 1,
    );
  });

  it("revokes exactly the nine reviewed functions, each once", () => {
    expect(revokes.sort()).toEqual([...EXPECTED].sort());
    expect(new Set(revokes).size).toBe(9);
  });

  it("matches every signature against its actual definition", () => {
    for (const signature of EXPECTED) {
      const name = signature.slice(0, signature.indexOf("("));
      expect(definedArgumentTypes(name), name).toEqual(signatureArgumentTypes(signature));
    }
  });

  it("uses no blanket revoke and adds no grant", () => {
    expect(sql).not.toMatch(/ALL\s+(FUNCTIONS|ROUTINES)/i);
    expect(sql).not.toMatch(/\bGRANT\b/i);
    expect(sql).not.toMatch(/FROM\s+mcp_connector/i);
  });

  it("changes no function body, owner, trigger, policy, role or table", () => {
    expect(sql).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?FUNCTION/i);
    expect(sql).not.toMatch(/ALTER\s+FUNCTION/i);
    expect(sql).not.toMatch(/(CREATE|DROP|ALTER)\s+TRIGGER/i);
    expect(sql).not.toMatch(/POLICY/i);
    expect(sql).not.toMatch(/CREATE\s+ROLE|ALTER\s+ROLE/i);
    expect(sql).not.toMatch(/ALTER\s+TABLE/i);
    expect(sql).not.toMatch(/DEFAULT\s+PRIVILEGES/i);
  });

  it("leaves migrations 0001-0023 in place", () => {
    expect(files.filter((name) => Number(name.slice(0, 4)) <= 23)).toHaveLength(23);
  });
});
