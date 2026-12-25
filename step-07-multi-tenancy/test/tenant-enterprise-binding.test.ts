/**
 * D1 behavior of migration 0007: one enterprise organization per Hyperdrive
 * binding, while shared-tier rows keep sharing HYPERDRIVE.
 *
 * Runs against the local test D1 from cloudflare.config.ts with the project's
 * real migrations applied. It is not evidence about any deployed database.
 */
import { env } from "cloudflare:workers";
import { beforeEach, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "./helpers/auth-fixtures";

it("keeps shared and configured enterprise Hyperdrive endpoints local and distinct", () => {
  // Miniflare rewrites the loopback host and port to its per-binding proxy.
  function checkProxy(connection: string | undefined, name: string) {
    const url = new URL(connection ?? "");
    expect(url.hostname.endsWith(".hyperdrive.local")).toBe(true);
    expect(url.username).toBe("vitest");
    expect(url.pathname).toBe("/" + name);
  }
  checkProxy(env.HYPERDRIVE.connectionString, "HYPERDRIVE");
  if ((env as typeof env & { TEST_ENTERPRISE_SLOT_1: boolean }).TEST_ENTERPRISE_SLOT_1) {
    checkProxy(env.HYPERDRIVE_ENT_1?.connectionString, "HYPERDRIVE_ENT_1");
  }
});

const now = Math.floor(Date.now() / 1000);
let suffix = "";

async function insertTenant(orgId: string, tier: string, binding: string): Promise<void> {
  await env.AUTH_DB.prepare(
    `INSERT INTO "tenants" ("org_id","tier","database_binding","status","created_at","updated_at")
     VALUES (?, ?, ?, 'active', ?, ?)`,
  )
    .bind(orgId, tier, binding, now, now)
    .run();
}

function org(name: string): string {
  return `${name}-${suffix}`;
}

beforeAll(async () => {
  await migrateDatabase();
  suffix = crypto.randomUUID();
});

beforeEach(async () => {
  // Each test starts with no enterprise rows, so the slot sequence is exact.
  // Shared rows are left alone: they are outside the index.
  await env.AUTH_DB.prepare('DELETE FROM "tenants" WHERE "tier" = ?')
    .bind("enterprise")
    .run();
});

describe("enterprise binding uniqueness (local D1)", () => {
  it("allows many shared tenants to use HYPERDRIVE", async () => {
    await insertTenant(org("shared-a"), "shared", "HYPERDRIVE");
    await insertTenant(org("shared-b"), "shared", "HYPERDRIVE");

    const row = await env.AUTH_DB.prepare(
      'SELECT COUNT(*) AS "count" FROM "tenants" WHERE "tier" = ? AND "database_binding" = ?',
    )
      .bind("shared", "HYPERDRIVE")
      .first<{ count: number }>();

    expect(Number(row?.count)).toBeGreaterThanOrEqual(2);
  });

  it("allows the first enterprise assignment to HYPERDRIVE_ENT_1", async () => {
    await insertTenant(org("ent-a"), "enterprise", "HYPERDRIVE_ENT_1");

    const row = await env.AUTH_DB.prepare(
      'SELECT "org_id" FROM "tenants" WHERE "tier" = ? AND "database_binding" = ?',
    )
      .bind("enterprise", "HYPERDRIVE_ENT_1")
      .first<{ org_id: string }>();

    expect(row?.org_id).toBe(org("ent-a"));
  });

  it("rejects a second enterprise assignment to HYPERDRIVE_ENT_1", async () => {
    await insertTenant(org("ent-b"), "enterprise", "HYPERDRIVE_ENT_1");

    await expect(
      insertTenant(org("ent-c"), "enterprise", "HYPERDRIVE_ENT_1"),
    ).rejects.toThrow(/unique/i);
  });

  it("allows a different enterprise binding", async () => {
    await insertTenant(org("ent-d"), "enterprise", "HYPERDRIVE_ENT_1");
    await insertTenant(org("ent-e"), "enterprise", "HYPERDRIVE_ENT_2");

    const row = await env.AUTH_DB.prepare(
      'SELECT COUNT(*) AS "count" FROM "tenants" WHERE "tier" = ?',
    )
      .bind("enterprise")
      .first<{ count: number }>();

    expect(Number(row?.count)).toBe(2);
  });

  it("rejects updating a shared tenant to an already-assigned enterprise binding", async () => {
    await insertTenant(org("ent-f"), "enterprise", "HYPERDRIVE_ENT_1");
    await insertTenant(org("shared-c"), "shared", "HYPERDRIVE");

    await expect(
      env.AUTH_DB.prepare(
        'UPDATE "tenants" SET "tier" = ?, "database_binding" = ? WHERE "org_id" = ?',
      )
        .bind("enterprise", "HYPERDRIVE_ENT_1", org("shared-c"))
        .run(),
    ).rejects.toThrow(/unique/i);
  });
});
