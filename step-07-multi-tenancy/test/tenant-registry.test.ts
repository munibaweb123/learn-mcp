/**
 * Tenant registry tests.
 *
 * They run against the real local D1 from cloudflare.config.ts (migration
 * 0006 creates `tenants`) plus pure parsing checks for rows the CHECK
 * constraints would never allow.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  getTenantRecord,
  isActiveTenant,
  parseTenantRecord,
  TenantRegistryError,
} from "../src/tenant-registry";
import { migrateDatabase } from "./helpers/auth-fixtures";

const now = Math.floor(Date.now() / 1000);

async function insertTenant(input: {
  orgId: string;
  tier: string;
  binding: string;
  status?: string;
}): Promise<void> {
  await env.AUTH_DB.prepare(
    `INSERT INTO "tenants" ("org_id","tier","database_binding","status","created_at","updated_at")
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(input.orgId, input.tier, input.binding, input.status ?? "active", now, now)
    .run();
}

beforeAll(async () => {
  await migrateDatabase();
});

describe("tenant registry (D1)", () => {
  it("returns an active shared-tier record", async () => {
    await insertTenant({ orgId: "org-shared", tier: "shared", binding: "HYPERDRIVE" });
    const record = await getTenantRecord(env.AUTH_DB, "org-shared");
    expect(record?.tier).toBe("shared");
    expect(record?.databaseBinding).toBe("HYPERDRIVE");
    expect(record && isActiveTenant(record)).toBe(true);
  });

  it("returns an active enterprise-tier record", async () => {
    await insertTenant({
      orgId: "org-enterprise",
      tier: "enterprise",
      binding: "HYPERDRIVE_ENT_1",
    });
    const record = await getTenantRecord(env.AUTH_DB, "org-enterprise");
    expect(record?.tier).toBe("enterprise");
    expect(record?.databaseBinding).toBe("HYPERDRIVE_ENT_1");
  });

  it("distinguishes a missing organization from an inactive one", async () => {
    expect(await getTenantRecord(env.AUTH_DB, "org-absent")).toBeUndefined();

    await insertTenant({
      orgId: "org-suspended",
      tier: "shared",
      binding: "HYPERDRIVE",
      status: "suspended",
    });
    const suspended = await getTenantRecord(env.AUTH_DB, "org-suspended");
    expect(suspended).toBeDefined();
    expect(suspended && isActiveTenant(suspended)).toBe(false);
  });

  it("never treats a stored ID as SQL", async () => {
    await insertTenant({ orgId: "org-a", tier: "shared", binding: "HYPERDRIVE" });
    await insertTenant({ orgId: "org-b", tier: "shared", binding: "HYPERDRIVE" });

    // A value with SQL in it is refused at the boundary, before any query.
    await expect(getTenantRecord(env.AUTH_DB, "org-a' OR 1=1 --")).rejects.toThrow(
      TenantRegistryError,
    );
    // A legitimate lookup returns only its own row.
    expect((await getTenantRecord(env.AUTH_DB, "org-a"))?.orgId).toBe("org-a");
  });

  it("rejects rows the schema would not normally hold", () => {
    const base = {
      org_id: "org-x",
      tier: "shared",
      database_binding: "HYPERDRIVE",
      status: "active",
      created_at: now,
      updated_at: now,
    };
    expect(() => parseTenantRecord({ ...base, tier: "pool" })).toThrow(TenantRegistryError);
    expect(() => parseTenantRecord({ ...base, status: "maybe" })).toThrow(TenantRegistryError);
    expect(() =>
      parseTenantRecord({ ...base, database_binding: "ARBITRARY_DB" }),
    ).toThrow(TenantRegistryError);
    expect(() =>
      parseTenantRecord({ ...base, tier: "enterprise" }),
    ).toThrow(TenantRegistryError);
    expect(() =>
      parseTenantRecord({ ...base, org_id: "bad id!" }),
    ).toThrow(TenantRegistryError);
    expect(() =>
      parseTenantRecord({ ...base, created_at: now, updated_at: now - 1 }),
    ).toThrow(TenantRegistryError);
  });
});
