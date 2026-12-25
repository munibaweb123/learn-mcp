import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { backfill as productionBackfill, registrySnapshot, runSettingsBackfill, settingsMode } from "../../scripts/company-settings";
import { expectedSharedIdentity } from "../../scripts/migrate";
import { createCompanySettingsStore } from "../../src/company-settings-store";
import { selectTenantConnection } from "../../src/tenant-router";
import { parseTenantRecord } from "../../src/tenant-registry";
import { runTenantTransaction } from "../../src/db/client";

const shared = { org_id: "alpha", tier: "shared", database_binding: "HYPERDRIVE",
  status: "active", created_at: 1, updated_at: 1, currency: "USD", timezone: "UTC" };
const enterprise = { ...shared, org_id: "bravo", tier: "enterprise",
  database_binding: "HYPERDRIVE_ENT_1", status: "provisioning", currency: "PKR", timezone: "Asia/Karachi" };
const approvedBranch = "br-synthetic-enterprise";
const wrongBranch = "br-synthetic-other";
const fingerprint = createHash("sha256").update(approvedBranch).digest("hex");
const backfill = runSettingsBackfill.bind(null, fingerprint);
const sharedBranch = expectedSharedIdentity("production").branch;
const config = {
  DATABASE_URL_STEP07_PRODUCTION: "shared",
  DATABASE_URL_STEP07_PRODUCTION_HYPERDRIVE_ENT_1: "dedicated",
  EXPECTED_DATABASE_STEP07_PRODUCTION_HYPERDRIVE_ENT_1: "neondb",
  EXPECTED_BRANCH_STEP07_PRODUCTION_HYPERDRIVE_ENT_1: approvedBranch,
};
function fixture(observedBranch = approvedBranch, observedDatabase = "neondb") {
  const rows = new Map<string, Record<string, unknown>>();
  const writes: string[] = [];
  const query = async (sql: string) => {
    expect(sql).toMatch(/^SELECT [^\r\n;]+$/);
    return [shared, enterprise];
  };
  const connect = vi.fn(async (database: string) => {
    let org = "";
    return {
      async end() {},
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes("current_database()")) return { rows: [{ database_name: database === "shared" ? "neondb" : observedDatabase,
          branch_id: database === "shared" ? sharedBranch : observedBranch }] };
        if (sql.includes("set_config")) org = String(params[0]);
        const key = database + "/" + org;
        if (sql.startsWith("INSERT")) {
          expect(sql).toContain("ON CONFLICT (org_id) DO NOTHING");
          expect(params[0]).toBe(org);
          writes.push(key);
          rows.set(key, { currency: params[1], timezone: params[2], fiscalYearStart: "01-01", salesThreshold: "0.00" });
        }
        if (sql.includes("FROM sales.company_settings")) {
          expect(params).toEqual([org]);
          return { rows: rows.has(key) ? [rows.get(key)!] : [] };
        }
        return { rows: [] };
      },
    };
  });
  return { rows, writes, query, connect };
}

it("previews, initializes shared and provisioning enterprise settings once and reports later drift", async () => {
  const { query, connect, rows, writes } = fixture();
  expect(await backfill(query, "preview", connect, config)).toEqual({ missing: 2, diverged: 0 });
  expect(writes).toEqual([]);
  expect(await backfill(query, "apply", connect, config)).toEqual({ missing: 0, diverged: 0 });
  rows.get("dedicated/bravo")!.currency = "EUR";
  expect(await backfill(query, "apply", connect, config)).toEqual({ missing: 0, diverged: 1 });
  expect(writes).toEqual(["shared/alpha", "dedicated/bravo"]);
  expect(rows.get("dedicated/bravo")!.currency).toBe("EUR");
});

it("refuses a mismatched enterprise identity before any writes", async () => {
  const { query, connect, writes } = fixture(wrongBranch);
  await expect(backfill(query, "apply", connect, config)).rejects.toThrow();
  await expect(backfill(query, "apply", connect, { ...config,
    EXPECTED_BRANCH_STEP07_PRODUCTION_HYPERDRIVE_ENT_1: wrongBranch })).rejects.toThrow("pin");
  expect(writes).toEqual([]);
});

it.each([undefined, "", "   ", "invalid", "br-", "br-invalid/path", " " + approvedBranch,
  approvedBranch + "\n", wrongBranch, sharedBranch, expectedSharedIdentity("development").branch])
("rejects invalid or unapproved configured branches before connecting (case %#)", async branch => {
  const { connect, writes } = fixture();
  await expect(backfill(async () => [enterprise], "apply", connect, {
    ...config, EXPECTED_BRANCH_STEP07_PRODUCTION_HYPERDRIVE_ENT_1: branch,
  })).rejects.toThrow(/Target unavailable|Identity pin mismatch/);
  expect(connect).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
});

it("refuses a wrong destination even if its configured and observed identities agree", async () => {
  const { connect, writes } = fixture(wrongBranch);
  await expect(backfill(async () => [enterprise], "apply", connect, {
    ...config, DATABASE_URL_STEP07_PRODUCTION_HYPERDRIVE_ENT_1: "other",
    EXPECTED_BRANCH_STEP07_PRODUCTION_HYPERDRIVE_ENT_1: wrongBranch,
  })).rejects.toThrow(/^Identity pin mismatch$/);
  expect(connect).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
});

it("refuses a configured database name change before connecting", async () => {
  const { connect } = fixture();
  await expect(backfill(async () => [enterprise], "preview", connect, {
    ...config, EXPECTED_DATABASE_STEP07_PRODUCTION_HYPERDRIVE_ENT_1: "other",
  })).rejects.toThrow(/^Identity pin mismatch$/);
  expect(connect).not.toHaveBeenCalled();
});

it.each([
  [wrongBranch, "neondb", "branch"],
  [approvedBranch, "other-database", "database"],
  [expectedSharedIdentity("development").branch, "neondb", "branch"],
])("checks the observed identity and sanitizes errors (case %#)", async (branch, database, field) => {
  const { connect, writes } = fixture(branch, database);
  await expect(backfill(async () => [enterprise], "apply", connect, config)).rejects.toThrow(
    new RegExp('^Refusing to run migrations for target "HYPERDRIVE_ENT_1": the connected ' +
      field + ' did not match the expected Step 07 ' + field + '\\. No migration was run\\.$'));
  expect(connect).toHaveBeenCalledTimes(1);
  expect(writes).toEqual([]);
});

it.each(["shared", "enterprise"])("rejects %s connection substitution", async destination => {
  const { connect, writes } = fixture();
  const useShared = destination === "shared";
  await expect(backfill(async () => [useShared ? enterprise : shared], "apply", connect, {
    ...config, DATABASE_URL_STEP07_PRODUCTION: "dedicated",
    DATABASE_URL_STEP07_PRODUCTION_HYPERDRIVE_ENT_1: "shared",
  })).rejects.toThrow(/connected branch did not match/);
  expect(writes).toEqual([]);
});

it("never falls back to development configuration", async () => {
  const { connect } = fixture();
  await expect(backfill(async () => [enterprise], "preview", connect, {
    DATABASE_URL_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1: "dedicated",
    EXPECTED_DATABASE_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1: "neondb",
    EXPECTED_BRANCH_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1: approvedBranch,
  })).rejects.toThrow(/^Target unavailable$/);
  expect(connect).not.toHaveBeenCalled();
});

it("keeps the CLI policy fixed against environment and registry overrides", async () => {
  const { connect } = fixture();
  const env = { ...config, ENTERPRISE_BRANCH_SHA256: fingerprint,
    EXPECTED_BRANCH_SHA256_STEP07_PRODUCTION_HYPERDRIVE_ENT_1: fingerprint };
  await expect(productionBackfill(async () => [enterprise], "preview", connect, env))
    .rejects.toThrow(/^Identity pin mismatch$/);
  await expect(productionBackfill(async () => [{ ...enterprise, enterpriseBranchSha256: fingerprint }],
    "apply", connect, env)).rejects.toThrow();
  expect(connect).not.toHaveBeenCalled();
});

it("accepts only the reviewed CLI modes and requires explicit production confirmation", () => {
  expect(settingsMode([])).toBe("preview");
  expect(settingsMode(["--preview"])).toBe("preview");
  expect(settingsMode(["--reconcile"])).toBe("reconcile");
  expect(settingsMode(["--apply", "--confirm-production"])).toBe("apply");
  for (const args of [["--apply"], ["--apply", "--confirm-development"],
    ["--preview", "--fingerprint", fingerprint], ["--apply", "--confirm-production", fingerprint]]) {
    expect(() => settingsMode(args)).toThrow(/^Invalid configuration$/);
  }
});

it("rejects duplicate enterprise assignments, invalid source data and unreviewed slots", async () => {
  for (const row of [{ ...enterprise, org_id: "charlie" }, { ...shared, currency: null },
    { ...enterprise, org_id: "charlie", database_binding: "HYPERDRIVE_ENT_2" }]) {
    await expect(registrySnapshot(async () => [enterprise, row])).rejects.toThrow();
  }
});

it("refuses a stale registry snapshot before initialization", async () => {
  const { connect, writes } = fixture();
  let calls = 0;
  await expect(backfill(async () => [++calls < 3 ? shared : { ...shared, updated_at: 2 }],
    "apply", connect, config)).rejects.toThrow("changed");
  expect(writes).toEqual([]);
});

it("reads an active enterprise company's settings through the dedicated route", async () => {
  const record = parseTenantRecord({ ...enterprise, status: "active" });
  const context = { orgId: record.orgId, tier: record.tier, userId: "u", membershipId: "m",
    role: "member", roleSnapshot: "member" };
  const route = selectTenantConnection({ context, record, env: {
    HYPERDRIVE: { connectionString: "shared" }, HYPERDRIVE_ENT_1: { connectionString: "dedicated" },
  } });
  const calls: string[] = [];
  const store = createCompanySettingsStore({} as D1Database, record, (work, readOnly) =>
    runTenantTransaction({ async query(sql, params) {
      calls.push(sql);
      if (sql.includes("set_config") || sql.includes("company_settings")) expect(params).toEqual(["bravo"]);
      return { rows: sql.includes("company_settings") ? [{
        currency: route.connectionString === "dedicated" ? "PKR" : "USD",
        timezone: "UTC", salesThreshold: "0.00", fiscalYearStart: "01-01",
      }] : [] };
    } }, context, work, { readOnly }));
  expect((await store.get(context.orgId))?.currency).toBe("PKR");
  expect(calls[0]).toBe("BEGIN READ ONLY");
  expect(calls[1]).toContain("set_config('app.tenant_id', $1, true)");
  expect(calls.at(-1)).toBe("COMMIT");
});

it("rejects absent or mismatched settings context before opening a transaction", async () => {
  const run = vi.fn();
  const store = createCompanySettingsStore({} as D1Database, {
    orgId: "bravo", tier: "enterprise", databaseBinding: "HYPERDRIVE_ENT_1",
  }, run);
  for (const id of ["", "alpha"]) await expect(store.get(id)).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
});
