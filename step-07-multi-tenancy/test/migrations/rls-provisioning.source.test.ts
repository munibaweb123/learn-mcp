import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Source-level checks for the operator-run RLS test role provisioning. The
 * script needs a live PostgreSQL to prove its effects, so these tests only
 * pin the guardrails that must never regress: one transaction, no PUBLIC or
 * broad revokes, no password handling, and the exact least-privilege shape.
 */

const STEP = path.resolve(import.meta.dirname, "../..");
const read = (name: string) => readFileSync(path.join(STEP, name), "utf8");

const sql = read("scripts/provision-rls-test-role.sql");
/** Statements only: comments may explain what the script deliberately omits. */
const statements = sql.replace(/--[^\n]*/g, "");
/** Code only: string literals may contain words such as "password" in a notice. */
const code = statements.replace(/'(?:[^']|'')*'/g, "''");
const runbook = read("docs/rls-test-role-provisioning.md");

const ORIGINAL_TABLES = [
  "staging.flat_sales",
  "staging.sales_lines",
  "sales_2nf.order_headers",
  "sales_2nf.product_catalog",
  "identity.customers",
  "sales.customers",
  "sales.categories",
  "sales.products",
];

const ADDED_TABLES = [
  "staging.sales_line_products",
  "sales_2nf.order_lines",
  "sales_2nf.line_products",
  "sales.orders",
  "sales.source_line_registry",
  "sales.order_items",
  "sales.unallocated_order_lines",
  "sales.idempotency_keys",
  "identity.review_cases",
  "identity.review_case_events",
  "identity.identity_sources",
  "identity.idempotency_keys",
  "identity.review_case_state",
  "identity.review_case_sources",
  "identity.review_decisions",
  "identity.review_decision_sources",
  "identity.review_decision_cases",
  "identity.customer_resolutions",
  "identity.review_open_case_sources",
  "identity.review_decision_residuals",
];

/** The allowlist in order: each added table follows its parent. */
const ALL_TABLES = [
  "staging.flat_sales",
  "staging.sales_lines",
  "staging.sales_line_products",
  "sales_2nf.order_headers",
  "sales_2nf.order_lines",
  "sales_2nf.product_catalog",
  "sales_2nf.line_products",
  "identity.customers",
  "identity.identity_sources",
  "identity.idempotency_keys",
  "identity.review_case_state",
  "identity.review_case_sources",
  "identity.review_decisions",
  "identity.review_decision_sources",
  "identity.review_decision_cases",
  "identity.customer_resolutions",
  "identity.review_open_case_sources",
  "identity.review_decision_residuals",
  "identity.review_cases",
  "identity.review_case_events",
  "sales.customers",
  "sales.orders",
  "sales.source_line_registry",
  "sales.order_items",
  "sales.unallocated_order_lines",
  "sales.idempotency_keys",
  "sales.categories",
  "sales.products",
];

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** The table list of the one DML grant statement, normalized. */
function grantedTables(): string[] {
  const match = /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE([\s\S]*?)TO step07_rls_test;/.exec(
    statements,
  );
  if (match === null) return [];
  return (match[1] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** The table list in the runbook's "exact allowlist" section. */
function documentedTables(): string[] {
  const match =
    /exactly these [a-z]+ tables:([\s\S]*?)- `USAGE` on the `staging\.flat_sales\.row_id` sequence/.exec(
      runbook,
    );
  if (match === null) return [];
  return [...(match[1] ?? "").matchAll(/- `([a-z0-9_]+\.[a-z0-9_]+)`/g)].map(
    (entry) => entry[1] as string,
  );
}

describe("RLS test role provisioning script", () => {
  it("is one transaction that commits only after the postconditions", () => {
    expect(statements.match(/\bBEGIN;/g)).toHaveLength(1);
    expect(statements.match(/\bCOMMIT;/g)).toHaveLength(1);
    expect(statements.indexOf("BEGIN;")).toBeLessThan(statements.indexOf("DO $preconditions$"));
    expect(statements.indexOf("Postconditions passed")).toBeLessThan(
      statements.indexOf("COMMIT;"),
    );
    expect(statements).toContain("\\set ON_ERROR_STOP on");
  });

  it("never revokes from PUBLIC or uses a broad grant or revoke", () => {
    expect(statements).not.toMatch(/FROM\s+PUBLIC/i);
    expect(statements).not.toMatch(/REVOKE\s+ALL/i);
    expect(statements).not.toMatch(/GRANT\s+ALL/i);
    expect(statements).not.toMatch(/ALTER\s+ROLE/i);
    expect(statements).not.toMatch(/DROP\s+ROLE/i);
    expect(statements).not.toMatch(/GRANT\b[^;]*\bBYPASSRLS/i);
  });

  it("never handles a password or a connection string", () => {
    expect(code).not.toMatch(/PASSWORD/i);
    expect(sql).not.toMatch(/postgres(?:ql)?:\/\//i);
    expect(runbook).not.toMatch(/postgres(?:ql)?:\/\//i);
  });

  it("requires the exact local database, server and owner", () => {
    expect(statements).toContain("current_database() <> v_database");
    expect(statements).toContain("'127.0.0.1'");
    expect(statements).toContain("55432");
    expect(statements).toContain("current_user <> v_owner OR session_user <> v_owner");
    expect(statements).toContain("'learn_mcp_step07_test'");
    expect(statements).toContain("'step07_owner'");
  });

  it("requires forced RLS on the seven tables before granting", () => {
    expect(statements).toMatch(/AND c\.relrowsecurity\s+AND c\.relforcerowsecurity/);
  });

  it("serializes concurrent runs with a transaction-scoped lock", () => {
    expect(statements).toContain("pg_advisory_xact_lock(707001)");
  });

  it("keeps an allowlisted privilege only when it has no grant option", () => {
    expect(statements).toMatch(
      /CONTINUE WHEN v_item\.reloid = v_sequence\s+AND v_item\.privilege_type = 'USAGE'\s+AND NOT v_item\.is_grantable;/,
    );
    expect(statements).toMatch(
      /CONTINUE WHEN v_item\.reloid = ANY \(v_tables\)\s+AND v_item\.privilege_type IN \('SELECT', 'INSERT', 'UPDATE', 'DELETE'\)\s+AND NOT v_item\.is_grantable;/,
    );
    expect(statements).toMatch(
      /CONTINUE WHEN v_item\.nspname = ANY \(v_schemas\)\s+AND v_item\.privilege_type = 'USAGE'\s+AND NOT v_item\.is_grantable;/,
    );
    expect(statements).toMatch(
      /CONTINUE WHEN v_item\.privilege_type = 'CONNECT'\s+AND NOT v_item\.is_grantable;/,
    );
  });

  it("checks grant options on every direct ACL class", () => {
    for (const [relation, acl] of [
      ["pg_database d", "d.datacl"],
      ["pg_namespace n", "n.nspacl"],
      ["pg_class c", "c.relacl"],
      ["pg_attribute a", "a.attacl"],
      ["pg_proc p", "p.proacl"],
    ]) {
      expect(statements).toMatch(
        new RegExp(
          `${relation.replace(".", "\\.")}\\s+CROSS JOIN LATERAL aclexplode\\(${acl.replace(".", "\\.")}\\) acl\\s+WHERE acl\\.grantee = v_role_oid AND acl\\.is_grantable`,
        ),
      );
    }
  });

  it("grants exactly the documented allowlist", () => {
    expect(statements).toContain(
      "GRANT CONNECT ON DATABASE learn_mcp_step07_test TO step07_rls_test;",
    );
    expect(statements).toContain(
      "GRANT USAGE ON SCHEMA staging, sales_2nf, identity, sales TO step07_rls_test;",
    );
    expect(statements).toContain(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE",
    );
    for (const table of ALL_TABLES) {
      expect(statements).toContain(table);
    }
    expect(statements).toContain(
      "GRANT USAGE ON SEQUENCE %s TO %I",
    );
    expect(statements).toContain(
      "pg_get_serial_sequence('staging.flat_sales', 'row_id')",
    );
  });

  it("lists each added table in all four allowlist copies", () => {
    for (const table of ADDED_TABLES) {
      expect(occurrences(statements, table), table).toBe(4);
    }
  });

  it("documents exactly the twenty-eight allowlisted tables", () => {
    expect(documentedTables()).toEqual(ALL_TABLES);
  });

  it("grants exactly the four intended DML privileges to the allowlist", () => {
    expect(grantedTables()).toEqual(ALL_TABLES);
    expect(code).not.toMatch(/GRANT\s+(ALL|TRUNCATE|REFERENCES|TRIGGER)\b/i);
    expect(code).not.toMatch(/WITH GRANT OPTION/i);
    expect(code).not.toMatch(/ALTER TABLE[^;]*OWNER TO/i);
  });

  it("keeps the original eight allowlist entries in every copy", () => {
    for (const table of ORIGINAL_TABLES) {
      expect(occurrences(statements, table), table).toBeGreaterThanOrEqual(4);
    }
  });

  it("grants EXECUTE only on the four reviewed helpers", () => {
    const expected = [
      "identity.assert_tenant_context(text)",
      "sales.check_source_line_disposition(text, bigint)",
      "identity.assert_partial_for_org(text)",
      "identity.assert_open_case_guard_for_org(text)",
    ];
    for (const helper of expected) {
      expect(statements).toContain(`GRANT EXECUTE ON FUNCTION ${helper} TO step07_rls_test;`);
    }
    const grantedFunctions = [
      ...statements.matchAll(
        /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+([a-z_]+\.[a-z_0-9]+\([^)]*\))/gi,
      ),
    ].map((match) => match[1]);
    expect(grantedFunctions).toEqual(expected);
  });

  it("keeps only the reviewed helpers in cleanup and verifies them exactly", () => {
    for (const helper of [
      "identity.assert_tenant_context(text)",
      "sales.check_source_line_disposition(text, bigint)",
      "identity.assert_partial_for_org(text)",
      "identity.assert_open_case_guard_for_org(text)",
    ]) {
      const escaped = helper.replace(/[().]/g, "\\$&");
      expect(statements).toMatch(
        new RegExp(
          `CONTINUE WHEN v_item\\.func_oid = '${escaped}'::regprocedure\\s+AND v_item\\.privilege_type = 'EXECUTE'\\s+AND NOT v_item\\.is_grantable;`,
        ),
      );
    }
    expect(statements).toContain("unnest(v_functions) f");
    expect(statements).toContain("FOREACH v_func IN ARRAY v_functions LOOP");
  });

  it("registers the customer-resolutions integration test with the shared conventions", () => {
    const source = read(
      "test/migrations/rls-identity-customer-resolutions.integration.test.ts",
    );
    expect(source).toContain("shouldRunRlsSuite()");
    expect(source).toContain("withRlsTransaction");
    expect(source).toContain("runIsolationMatrix");
    expect(source).toContain("identity.customer_resolutions");
  });

  it("registers the open-case-sources integration test with the shared conventions", () => {
    const source = read(
      "test/migrations/rls-identity-open-case-sources.integration.test.ts",
    );
    expect(source).toContain("shouldRunRlsSuite()");
    expect(source).toContain("withRlsTransaction");
    expect(source).toContain("runIsolationMatrix");
    expect(source).toContain("identity.review_open_case_sources");
  });

  it("registers the decision-residuals integration test with the shared conventions", () => {
    const source = read(
      "test/migrations/rls-identity-review-decision-residuals.integration.test.ts",
    );
    expect(source).toContain("shouldRunRlsSuite()");
    expect(source).toContain("withRlsTransaction");
    expect(source).toContain("withSavepoint");
    expect(source).toContain("identity.review_decision_residuals");
  });

  it("registers the disposition-validator integration test with the shared conventions", () => {
    const source = read("test/migrations/rls-disposition-validators.integration.test.ts");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    expect(source).toContain("shouldRunRlsSuite()");
    expect(source).toContain("withRlsTransaction");
    expect(source).toContain("withSavepoint");
    expect(code).toContain("SET CONSTRAINTS");
    expect(code).not.toContain("SET CONSTRAINTS ALL");
  });

  it("registers the customer-resolution FK integration test with the shared conventions", () => {
    const source = read(
      "test/migrations/rls-identity-customer-resolution-fk.integration.test.ts",
    );
    expect(source).toContain("shouldRunRlsSuite()");
    expect(source).toContain("withRlsTransaction");
    expect(source).toContain("withSavepoint");
    expect(source).toContain("identity.customer_resolutions_active_customer_fk");
    expect(source).toContain("23503");
  });

  it("registers the customer-resolution supersession test with the shared conventions", () => {
    const source = read(
      "test/migrations/rls-identity-customer-resolution-superseded.integration.test.ts",
    );
    expect(source).toContain("shouldRunRlsSuite()");
    expect(source).toContain("withRlsTransaction");
    expect(source).toContain("withSavepoint");
    expect(source).toContain("identity.customer_resolutions_not_superseded");
    expect(source).toContain("supersedes_decision_id");
  });

  it("registers the supersession-projection integration test with both failure paths", () => {
    const source = read(
      "test/migrations/rls-identity-supersession-projection.integration.test.ts",
    );
    expect(source).toContain("shouldRunRlsSuite()");
    expect(source).toContain("withRlsTransaction");
    expect(source).toContain("withSavepoint");
    expect(source).toContain("case state still references superseded decision");
    expect(source).toContain("customer resolution still references superseded decision");
  });
});

describe("RLS test role provisioning runbook", () => {
  it("passes -X to both psql invocations", () => {
    expect(runbook.match(/psql\.exe" -X -h 127\.0\.0\.1/g)).toHaveLength(2);
  });

  it("does not recommend stopping a shared Windows service", () => {
    expect(runbook).not.toContain("Stop-Service");
    expect(runbook).toContain("pg_ctl.exe");
    expect(runbook).toContain("stop -m fast");
    expect(runbook).toContain("Test-NetConnection");
  });

  it("explains the \u005cpassword authority limit and the aborted transaction", () => {
    expect(runbook).toContain("ADMIN OPTION");
    expect(runbook).toContain("CREATEROLE");
    expect(runbook).toMatch(/aborted/i);
    expect(runbook).toContain("ROLLBACK");
  });
});
