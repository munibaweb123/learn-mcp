import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Source guards for two database surfaces that are intentionally narrow:
 * the latent seed write helper (not exposed) and `describe_schema` (catalog
 * metadata only). Behavioral proof still needs the unit and PostgreSQL suites.
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

/** Every TypeScript file in the application source tree. */
function allSrcFiles(): string[] {
  return readdirSync(path.join(ROOT, "src"), {
    recursive: true,
    encoding: "utf8",
  }).filter((name) => name.endsWith(".ts"));
}

describe("seed helper exposure guard", () => {
  it("registers no seed_demo_sales MCP tool", () => {
    const server = read("src/server.ts");
    expect(server).not.toMatch(/registerTool\(\s*\n?\s*"seed_demo_sales"/);
    expect(server).not.toContain("runSeedDemoSales");
  });

  it("is not imported or wired into the Worker request path", () => {
    const srcFiles = readdirSync(path.join(ROOT, "src"), {
      recursive: true,
      encoding: "utf8",
    }).filter((name) => name.endsWith(".ts"));

    expect(srcFiles.length).toBeGreaterThan(0);
    for (const file of srcFiles) {
      // The definition itself lives here; every other file must not use it.
      if (file.endsWith("sales-store.ts")) continue;
      expect(read(path.join("src", file)), file).not.toContain("runSeedDemoSales");
    }

    // It still exists for its tests and is deliberately not on the store type.
    const store = read("src/sales-store.ts");
    expect(store).toContain("export async function runSeedDemoSales");
    const surface = store.match(/export type SalesStore = \{([\s\S]*?)\n\};/)?.[1] ?? "";
    expect(surface).not.toMatch(/seed/i);
  });

  it("has no alternative unauthenticated request path in the seed CLI", () => {
    const cli = read("scripts/seed-demo-sales.ts");

    // The CLI is an OAuth MCP client for /mcp, like any other connector.
    expect(cli).toContain("StreamableHTTPClientTransport");
    expect(cli).toContain("/mcp");

    // It must not open its own database connection or call the write helper.
    for (const forbidden of [
      "withPgClient",
      "forTenant",
      "runSeedDemoSales",
      "DATABASE_URL",
      "HYPERDRIVE",
      'from "pg"',
    ]) {
      expect(cli, `seed CLI must not use ${forbidden}`).not.toContain(forbidden);
    }
  });
});

describe("describe_schema catalog guard", () => {
  const store = read("src/sales-store.ts");

  function statement(name: string): string {
    return store.match(new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`))?.[1] ?? "";
  }

  const statements = [
    statement("DESCRIBE_TABLES_SQL"),
    statement("DESCRIBE_CONSTRAINTS_SQL"),
    statement("DESCRIBE_INDEXES_SQL"),
  ];

  it("keeps all three catalog statements", () => {
    expect(statements.every((sql) => sql.length > 0)).toBe(true);
  });

  it("reads only the intended PostgreSQL metadata catalogs", () => {
    const allowed = new Set([
      "pg_class",
      "pg_namespace",
      "pg_attribute",
      "pg_constraint",
      "pg_indexes",
    ]);

    for (const sql of statements) {
      const sources = [...sql.matchAll(/\b(?:FROM|JOIN)\s+([a-z_][a-z0-9_]*)/gi)].map(
        (match) => match[1] as string,
      );
      expect(sources.length).toBeGreaterThan(0);
      for (const source of sources) expect(allowed.has(source), source).toBe(true);
    }
  });

  it("keeps the schema scope fixed to sales, sales_2nf and staging", () => {
    for (const sql of statements) {
      expect(sql).toContain("IN ('sales', 'sales_2nf', 'staging')");
    }
  });

  it("takes no caller-controlled filters or SQL parameters", () => {
    for (const sql of statements) expect(sql).not.toMatch(/\$\d/);
    expect(store).toMatch(/client\.query\(DESCRIBE_TABLES_SQL\)/);
    expect(store).toMatch(/client\.query\(DESCRIBE_CONSTRAINTS_SQL\)/);
    expect(store).toMatch(/client\.query\(DESCRIBE_INDEXES_SQL\)/);
  });

  it("queries no tenant business table", () => {
    for (const sql of statements) {
      expect(sql).not.toMatch(/FROM\s+(sales|sales_2nf|staging)\./i);
    }
  });

  it("accepts no tool arguments", () => {
    const server = read("src/server.ts");
    const block =
      server.match(/"describe_schema",[\s\S]*?inputSchema:\s*z\.object\(\{\}\),/)?.[0] ?? "";
    expect(block).not.toBe("");
    expect(block).toContain("inputSchema: z.object({})");
  });
});

describe("OAuth selection write helper exposure guard", () => {
  const HELPERS = [
    "createPendingOAuthOrgSelection",
    "consumePendingOAuthOrgSelection",
    "findPendingOAuthOrgSelection",
  ];

  it("allows selection storage only inside the browser authorization module", () => {
    const approved = read("src/company-selection.ts");
    for (const helper of HELPERS) expect(approved).toContain(helper);
    expect(approved).not.toMatch(/registerTool|export\s+\*|export\s*\{/);
    for (const file of allSrcFiles()) {
      if (file === "oauth-org-selection-store.ts" || file === "company-selection.ts") continue;
      const source = read(path.join("src", file));
      if (!["auth.ts", "auth-options.ts", "index.ts"].includes(file)) {
        expect(source, file).not.toContain("company-selection");
      }
      expect(source, file).not.toContain("oauth_org_selection");
      for (const helper of HELPERS) {
        expect(source, `${file} exposes ${helper}`).not.toContain(helper);
      }
      expect(
        source,
        `${file} imports the OAuth selection store`,
      ).not.toContain("oauth-org-selection-store");
    }
  });

  it("is not registered as a tool or referenced by a Worker route", () => {
    for (const entry of ["src/server.ts", "src/index.ts"]) {
      const source = read(entry);
      for (const helper of HELPERS) {
        expect(source, `${entry} exposes ${helper}`).not.toContain(helper);
      }
      expect(source, `${entry} references the selection table`).not.toContain(
        "oauth_org_selection",
      );
    }
  });
});

describe("settings cache setter exposure guard", () => {
  it("is only invoked by the settings reader", () => {
    for (const file of allSrcFiles()) {
      if (file === "server.ts" || file.endsWith("settings-cache.ts")) continue;
      const source = read(path.join("src", file));
      expect(
        source,
        `${file} invokes a settings cache setter`,
      ).not.toMatch(/\b(?:deps\.cache|settingsCache|cache)\.set\s*\(/);
    }
  });

  it("populates after a read and invalidates after a committed update", () => {
    const server = read("src/server.ts");
    expect(server).toContain("deps.cache.invalidate(");
    expect(server.match(/\b(?:deps\.cache|settingsCache|cache)\.set\s*\(/g)).toHaveLength(1);
    expect(server.match(/deps\.cache\.set\(/g)).toHaveLength(1);
    expect(server).toMatch(/await deps\.settings\.get\(scope\.orgId\)[\s\S]*await deps\.cache\.set\(scope, settings\)/);
    expect(server).toMatch(/await deps\.settings\.update\([\s\S]*const saved = outcome.settings[\s\S]*await deps\.cache\.invalidate/);
  });

  it("constructs the cache only in the Worker entry point", () => {
    for (const file of allSrcFiles()) {
      if (file.endsWith("settings-cache.ts")) continue;
      const source = read(path.join("src", file));
      const constructed = (source.match(/createSettingsCache\s*\(/g) ?? []).length;
      expect(
        constructed,
        `${file} constructs the settings cache`,
      ).toBe(file.endsWith("index.ts") ? 1 : 0);
    }
  });
});
