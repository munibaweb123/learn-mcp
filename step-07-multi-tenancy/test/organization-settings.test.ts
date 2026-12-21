import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  isIanaTimezone,
  isIso4217Currency,
  organizationCurrencySchema,
  organizationTimezoneSchema,
} from "../src/organization-settings";
import { createTenantStore } from "../src/tenant-store";
import { createAuthFixture } from "./helpers/auth-fixtures";

type D1Migration = { name: string; queries: string[] };

function testMigrations(): D1Migration[] {
  const migrations = (
    env as unknown as { TEST_MIGRATIONS?: D1Migration[] }
  ).TEST_MIGRATIONS;
  if (!migrations) throw new Error("TEST_MIGRATIONS is missing from the test bindings");
  return migrations;
}

describe("organization settings migration", () => {
  it("backfills an existing organization with the approved defaults", async () => {
    const all = testMigrations();
    const index = all.findIndex((migration) =>
      migration.name.includes("organization_currency_timezone"),
    );
    expect(index).toBeGreaterThan(0);

    // Build the pre-0004 schema, add a company, then apply the forward migration.
    await applyD1Migrations(env.AUTH_DB, all.slice(0, index));
    await env.AUTH_DB.prepare(
      `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`,
    )
      .bind("org-existing", "Existing company", "existing-company", new Date().toISOString())
      .run();
    await applyD1Migrations(env.AUTH_DB, all.slice(index));

    const row = await env.AUTH_DB.prepare(
      `SELECT "currency", "timezone" FROM "organization" WHERE "id" = ?`,
    )
      .bind("org-existing")
      .first<{ currency: string; timezone: string }>();

    expect(row).toEqual({ currency: "PKR", timezone: "Asia/Karachi" });
  });

  it("rejects a malformed currency at the database level", async () => {
    const { orgId } = await createAuthFixture();

    await expect(
      env.AUTH_DB.prepare(`UPDATE "organization" SET "currency" = ? WHERE "id" = ?`)
        .bind("pkr", orgId)
        .run(),
    ).rejects.toThrow();
  });

  it("rejects an empty time zone at the database level", async () => {
    const { orgId } = await createAuthFixture();

    await expect(
      env.AUTH_DB.prepare(`UPDATE "organization" SET "timezone" = ? WHERE "id" = ?`)
        .bind("", orgId)
        .run(),
    ).rejects.toThrow();
  });
});

describe("organization settings", () => {
  it("gives a new organization the approved defaults", async () => {
    const { orgId } = await createAuthFixture();

    const settings = await createTenantStore(env.AUTH_DB).getOrganizationSettings(orgId);

    expect(settings).toEqual({ currency: "PKR", timezone: "Asia/Karachi" });
  });

  it("reads persisted alternative values", async () => {
    const { orgId } = await createAuthFixture();

    await env.AUTH_DB.prepare(
      `UPDATE "organization" SET "currency" = ?, "timezone" = ? WHERE "id" = ?`,
    )
      .bind("USD", "America/New_York", orgId)
      .run();

    const settings = await createTenantStore(env.AUTH_DB).getOrganizationSettings(orgId);

    expect(settings).toEqual({ currency: "USD", timezone: "America/New_York" });
  });

  it("returns undefined for an unknown organization", async () => {
    const settings = await createTenantStore(env.AUTH_DB).getOrganizationSettings(
      "org-missing",
    );

    expect(settings).toBeUndefined();
  });

  it("validates ISO 4217 currencies and IANA time zones", () => {
    expect(isIso4217Currency("PKR")).toBe(true);
    expect(isIso4217Currency("USD")).toBe(true);
    expect(isIso4217Currency("pkr")).toBe(false);
    expect(isIso4217Currency("PK")).toBe(false);
    expect(isIso4217Currency("not-a-currency")).toBe(false);

    expect(isIanaTimezone("Asia/Karachi")).toBe(true);
    expect(isIanaTimezone("America/New_York")).toBe(true);
    expect(isIanaTimezone("Mars/Olympus")).toBe(false);
    expect(isIanaTimezone("")).toBe(false);

    expect(organizationCurrencySchema.safeParse("PKR").success).toBe(true);
    expect(organizationCurrencySchema.safeParse("pkr").success).toBe(false);
    expect(organizationTimezoneSchema.safeParse("Asia/Karachi").success).toBe(true);
    expect(organizationTimezoneSchema.safeParse("Mars/Olympus").success).toBe(false);
  });
});
