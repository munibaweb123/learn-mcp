import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { runTenantTransaction, type TenantQueryClient } from "../src/db/client.ts";
import { readCompanySettings } from "../src/company-settings-store.ts";
import { companySettingsSchema } from "../src/organization-settings.ts";
import { parseTenantRecord } from "../src/tenant-registry.ts";
import { createCfD1Query, type D1Query } from "./lib/operator-seed.ts";
import { resolveAllTenantTargets } from "./lib/all-tenant-migrations.ts";
import { connectMigrationClient, verifyExpectedDatabaseIdentity } from "./migrate.ts";

const sharedBranch = "br-soft-dew-bik6lqbt";
// Reviewed independently of the operator environment and the connected database.
const enterpriseBranchSha256 = "9bc1b2950d633b13e7b9214d68d1d7c1e680fc052939b0aad78edfad9378f014";
const registrySql = "SELECT t.org_id,t.tier,t.database_binding,t.status,t.created_at,t.updated_at,o.currency,o.timezone FROM tenants t LEFT JOIN organization o ON o.id=t.org_id ORDER BY t.org_id";
const source = companySettingsSchema.pick({ currency: true, timezone: true });

export async function registrySnapshot(query: D1Query) {
  const seen = new Set<string>();
  const dedicated = new Set<string>();
  const rows = await query(registrySql);
  const entries = rows.flatMap(row => {
    const route = parseTenantRecord(row);
    if (seen.has(route.orgId)) throw Error("Duplicate tenant");
    seen.add(route.orgId);
    if (route.tier === "enterprise") {
      if (dedicated.has(route.databaseBinding)) throw Error("Duplicate slot");
      dedicated.add(route.databaseBinding);
    }
    if (!["active", "provisioning"].includes(route.status)) return [];
    if (route.databaseBinding !== "HYPERDRIVE" && route.databaseBinding !== "HYPERDRIVE_ENT_1") {
      throw Error("Unreviewed binding");
    }
    const settings = source.parse({ currency: row.currency, timezone: row.timezone });
    return [{ ...route, ...settings }];
  });
  if (!entries.length) throw Error("No eligible companies");
  return entries;
}

type Entry = Awaited<ReturnType<typeof registrySnapshot>>[number];

export async function initializeSettings(client: TenantQueryClient, entry: Entry, apply: boolean) {
  const { orgId, currency, timezone } = entry;
  const before = await readCompanySettings(client, orgId);
  if (!before && !apply) return "missing";
  if (!before) {
    await client.query(
      "INSERT INTO sales.company_settings (org_id, currency, timezone) VALUES ($1, $2, $3) ON CONFLICT (org_id) DO NOTHING",
      [orgId, currency, timezone]);
  }
  const current = before ?? await readCompanySettings(client, orgId);
  if (!current) throw Error("Initialization failed");
  if (!before && (current.fiscalYearStart !== "01-01" || current.salesThreshold !== "0.00" ||
      current.currency !== currency || current.timezone !== timezone)) throw Error("Concurrent change");
  return current.currency === currency && current.timezone === timezone ? "matched" : "diverged";
}

export async function runSettingsBackfill(
  approvedEnterpriseSha256: string,
  query: D1Query, mode: "preview" | "apply" | "reconcile",
  connect: typeof connectMigrationClient, env: Record<string, string | undefined>,
) {
  const entries = await registrySnapshot(query);
  async function assertUnchanged() {
    if (JSON.stringify(await registrySnapshot(query)) !== JSON.stringify(entries)) {
      throw Error("Registry or legacy values changed");
    }
  }
  async function pass(stage: typeof mode) {
    let missing = 0, diverged = 0;
    for (const entry of entries) {
      const binding = entry.databaseBinding;
      const [resolution] = resolveAllTenantTargets([{ kind: entry.tier, binding }], "production", env);
      if (!resolution.ok) throw Error("Target unavailable");
      const { connectionString, expectedIdentity } = resolution.target;
      const branch = expectedIdentity.branch;
      const approved = binding === "HYPERDRIVE"
        ? branch === sharedBranch
        : binding === "HYPERDRIVE_ENT_1" &&
          branch === env.EXPECTED_BRANCH_STEP07_PRODUCTION_HYPERDRIVE_ENT_1 &&
          /^br-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(branch) &&
          branch !== sharedBranch &&
          createHash("sha256").update(branch, "utf8").digest("hex") === approvedEnterpriseSha256;
      if (expectedIdentity.database !== "neondb" || !approved) {
        throw Error("Identity pin mismatch");
      }
      const client = await connect(connectionString);
      try {
        await verifyExpectedDatabaseIdentity(client, binding, expectedIdentity);
        const result = await runTenantTransaction(client, entry, async tx => {
          if (stage === "apply") await assertUnchanged();
          const outcome = await initializeSettings(tx, entry, stage === "apply");
          if (stage === "apply") await assertUnchanged();
          return outcome;
        }, { readOnly: stage !== "apply" });
        if (result === "missing") missing++;
        if (result === "diverged") diverged++;
        console.log(stage, binding, result);
      } finally {
        await client.end();
      }
    }
    await assertUnchanged();
    if (stage === "reconcile" && missing) throw Error("Missing settings");
    console.log(stage, { total: entries.length, missing, diverged });
    return { missing, diverged };
  }
  const preview = await pass(mode === "reconcile" ? mode : "preview");
  if (mode !== "apply") return preview;
  await pass("apply");
  return pass("reconcile");
}

// The CLI always uses this bound policy. No input can supply its fingerprint.
export const backfill = runSettingsBackfill.bind(null, enterpriseBranchSha256);

export function settingsMode(args: string[]) {
  if (!args.length || (args.length === 1 && args[0] === "--preview")) return "preview";
  if (args.length === 1 && args[0] === "--reconcile") return "reconcile";
  if (args.length === 2 && args[0] === "--apply" && args[1] === "--confirm-production") return "apply";
  throw Error("Invalid configuration");
}

async function main() {
  const mode = settingsMode(process.argv.slice(2));
  if (process.env.STEP07_AUTH_D1_DATABASE !== "learn-mcp-step-07-auth") throw Error("Invalid configuration");
  const result = await backfill(createCfD1Query("learn-mcp-step-07-auth"),
    mode, connectMigrationClient, process.env);
  if (result.diverged) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Settings operation stopped. Check target configuration and run read-only reconciliation before retrying.");
    process.exitCode = 1;
  });
}
