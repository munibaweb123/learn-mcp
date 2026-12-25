import { createCompanySettingsStore } from "../src/company-settings-store";
import { runTenantTransaction } from "../src/db/client";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createTenantStore, type OrganizationSettings } from "../src/tenant-store";
import {
  createAuthFixture,
  signInCookie,
  type AuthFixture,
} from "./helpers/auth-fixtures";

/**
 * The real Better Auth API must refuse even valid legacy D1 settings updates.
 */

let userA: AuthFixture;
let userB: AuthFixture;
let cookieA: string;

beforeAll(async () => {
  userA = await createAuthFixture();
  userB = await createAuthFixture();
  // One sign-in per user: repeated sign-ins would hit the auth rate limit.
  cookieA = await signInCookie(userA);
});

function updateOrganization(
  fixture: AuthFixture,
  organizationId: string,
  data: { currency?: string; timezone?: string },
) {
  return fixture.auth.api.updateOrganization({
    body: { organizationId, data },
    headers: new Headers({ cookie: cookieA }),
  });
}

async function readSettings(organizationId: string): Promise<OrganizationSettings | undefined> {
  return createTenantStore(env.AUTH_DB).getOrganizationSettings(organizationId);
}

describe("Better Auth organization update API", () => {
  it("blocks HTTP organization updates even with an authenticated cookie", async () => {
    const before = await readSettings(userA.orgId);
    const origin = env.BETTER_AUTH_URL;
    const response = await userA.auth.handler(new Request(origin + "/api/auth/organization/update", {
      method: "POST", headers: { cookie: cookieA, origin, "content-type": "application/json" },
      body: JSON.stringify({ organizationId: userA.orgId, data: { currency: "USD" } }),
    }));
    expect(response.status).toBe(404);
    expect(await readSettings(userA.orgId)).toEqual(before);
  });

  it("rolls back if local D1 authority changes during the Neon write", async () => {
    const { orgId, userId } = await createAuthFixture();
    const member = await env.AUTH_DB.prepare("SELECT id, role FROM member WHERE organizationId=? AND userId=?")
      .bind(orgId, userId).first<{ id: string; role: string }>();
    const statements: string[] = [];
    const store = createCompanySettingsStore(env.AUTH_DB, {
      orgId, tier: "shared", databaseBinding: "HYPERDRIVE",
    }, (work, readOnly) => runTenantTransaction({
      async query(sql) {
        statements.push(sql);
        if (sql.includes("UPDATE sales.company_settings")) {
          await env.AUTH_DB.prepare("UPDATE member SET role='member' WHERE id=?").bind(member!.id).run();
          return { rows: [{ currency: "EUR", timezone: "UTC", salesThreshold: "0.00", fiscalYearStart: "01-01" }] };
        }
        return { rows: [] };
      },
    }, { orgId }, work, { readOnly }));
    const actor = { userId, membershipId: member!.id, roleSnapshot: member!.role };
    expect(await store.update(orgId, { currency: "EUR" }, actor)).toEqual({ ok: false, reason: "forbidden" });
    expect(statements.at(-1)).toBe("ROLLBACK");
    expect(statements).not.toContain("COMMIT");
    expect(await store.update(orgId, { currency: "EUR" }, actor)).toEqual({ ok: false, reason: "forbidden" });
    expect(statements.filter(s => s === "BEGIN")).toHaveLength(1);
  });

  it.each([
    { currency: "USD" },
    { timezone: "America/New_York" },
    { currency: "USD", timezone: "America/New_York" },
  ])("blocks even valid legacy D1 updates %o", async values => {
    const before = await readSettings(userA.orgId);
    await expect(updateOrganization(userA, userA.orgId, values)).rejects.toThrow();
    expect(await readSettings(userA.orgId)).toEqual(before);
  });

  it("rejects an invalid currency through the API", async () => {
    const before = await readSettings(userA.orgId);

    await expect(
      updateOrganization(userA, userA.orgId, { currency: "pkr" }),
    ).rejects.toThrow();

    expect(await readSettings(userA.orgId)).toEqual(before);
  });

  it("rejects an invalid time zone through the API", async () => {
    const before = await readSettings(userA.orgId);

    await expect(
      updateOrganization(userA, userA.orgId, { timezone: "Mars/Olympus" }),
    ).rejects.toThrow();

    expect(await readSettings(userA.orgId)).toEqual(before);
  });

  it("refuses to change another organization's settings", async () => {
    const before = await readSettings(userB.orgId);

    await expect(
      updateOrganization(userA, userB.orgId, { currency: "USD" }),
    ).rejects.toThrow();

    expect(await readSettings(userB.orgId)).toEqual(before);
  });
});
