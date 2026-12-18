import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createTenantStore, type OrganizationSettings } from "../src/tenant-store";
import {
  createAuthFixture,
  signInCookie,
  type AuthFixture,
} from "./helpers/auth-fixtures";

/**
 * The real Better Auth organization update API, not a standalone schema test.
 * `auth.api.updateOrganization` checks the session, the membership and the
 * `organization:update` permission before it applies the additional-field
 * validators (currency and time zone).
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
  it("accepts a valid ISO 4217 currency and persists it", async () => {
    await updateOrganization(userA, userA.orgId, { currency: "USD" });

    expect((await readSettings(userA.orgId))?.currency).toBe("USD");
  });

  it("accepts a valid IANA time zone and persists it", async () => {
    await updateOrganization(userA, userA.orgId, { timezone: "America/New_York" });

    expect((await readSettings(userA.orgId))?.timezone).toBe("America/New_York");
  });

  it("persists both values together", async () => {
    await updateOrganization(userA, userA.orgId, {
      currency: "PKR",
      timezone: "Asia/Karachi",
    });

    expect(await readSettings(userA.orgId)).toEqual({
      currency: "PKR",
      timezone: "Asia/Karachi",
    });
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
