/**
 * Trusted tenant-context tests, with injected membership and registry lookups
 * so each case breaks exactly one rule and no database is needed.
 */
import { describe, expect, it } from "vitest";
import {
  readIdentityClaims,
  resolveTenantContext,
  type MembershipLookup,
  type RegistryLookup,
  type VerifiedIdentity,
} from "../src/tenant";
import { TenantRegistryError, type TenantRecord } from "../src/tenant-registry";

const identity: VerifiedIdentity = { userId: "user-1", orgId: "org-1" };

function record(overrides: Partial<TenantRecord> = {}): TenantRecord {
  return {
    orgId: "org-1",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
    status: "active",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function memberships(...roles: string[]): MembershipLookup {
  return {
    findMemberships: async () =>
      roles.map((role, index) => ({
        id: `member-${index}`,
        organizationId: "org-1",
        role,
      })),
  };
}

function registry(value: TenantRecord | undefined, error?: Error): RegistryLookup {
  return async () => {
    if (error) throw error;
    return value;
  };
}

const db = {} as D1Database;

async function resolve(input: {
  who?: VerifiedIdentity | null;
  member?: MembershipLookup;
  registry?: RegistryLookup;
}) {
  return resolveTenantContext({
    db,
    identity: input.who === undefined ? identity : input.who,
    memberships: input.member ?? memberships("member"),
    registry: input.registry ?? registry(record()),
  });
}

describe("resolveTenantContext", () => {
  it("builds the context from membership and registry only", async () => {
    const result = await resolve({});
    expect(result).toEqual({
      ok: true,
      context: {
        orgId: "org-1",
        userId: "user-1",
        role: "member",
        tier: "shared",
        membershipId: "member-0",
        roleSnapshot: "member",
      },
      record: record(),
    });
  });

  it("refuses a missing identity", async () => {
    const result = await resolve({ who: null });
    expect(result).toMatchObject({ ok: false, reason: "unauthenticated" });
  });

  it("refuses an empty or malformed identity", async () => {
    const result = await resolve({ who: { userId: "", orgId: "org-1" } });
    expect(result).toMatchObject({ ok: false, reason: "invalid-identity" });
  });

  it("refuses zero memberships", async () => {
    const result = await resolve({ member: memberships() });
    expect(result).toMatchObject({ ok: false, reason: "no-membership" });
  });

  it("refuses multiple memberships", async () => {
    const result = await resolve({ member: memberships("admin", "member") });
    expect(result).toMatchObject({ ok: false, reason: "ambiguous-membership" });
  });

  it("refuses an unsupported role", async () => {
    const result = await resolve({ member: memberships("superuser") });
    expect(result).toMatchObject({ ok: false, reason: "unsupported-role" });
  });

  it("ignores client-supplied role and tier", async () => {
    // Extra fields a forged request might carry.
    const forged = { ...identity, role: "admin", tier: "enterprise" } as VerifiedIdentity;

    const result = await resolve({
      who: forged,
      member: memberships("member"),
      registry: registry(record({ tier: "shared" })),
    });

    expect(result).toEqual({
      ok: true,
      context: {
        orgId: "org-1",
        userId: "user-1",
        role: "member",
        tier: "shared",
        membershipId: "member-0",
        roleSnapshot: "member",
      },
      record: record(),
    });
  });

  it("refuses an inactive tenant", async () => {
    const result = await resolve({
      registry: registry(record({ status: "suspended" })),
    });
    expect(result).toMatchObject({ ok: false, reason: "tenant-inactive" });
  });

  it("refuses a missing registry record without falling back", async () => {
    const result = await resolve({ registry: registry(undefined) });
    expect(result).toMatchObject({ ok: false, reason: "tenant-missing" });
    expect("context" in result).toBe(false);
  });

  it("refuses an invalid registry record", async () => {
    const result = await resolve({
      registry: registry(undefined, new TenantRegistryError("bad")),
    });
    expect(result).toMatchObject({ ok: false, reason: "invalid-registry" });
  });

  it("does not swallow an infrastructure failure as a denial", async () => {
    await expect(
      resolve({ registry: registry(undefined, new Error("d1 down")) }),
    ).rejects.toThrow("d1 down");
  });
});

describe("readIdentityClaims", () => {
  it("reads only sub and org_id", () => {
    expect(
      readIdentityClaims({ sub: "user-1", org_id: "org-1", role: "admin", tier: "enterprise" }),
    ).toEqual({ userId: "user-1", orgId: "org-1" });
  });

  it("returns undefined when part of the identity is missing", () => {
    expect(readIdentityClaims({ sub: "user-1" })).toBeUndefined();
    expect(readIdentityClaims({ org_id: "org-1" })).toBeUndefined();
    expect(readIdentityClaims(null)).toBeUndefined();
  });
});

describe("role validation", () => {
  it("accepts each exact supported role", async () => {
    for (const role of ["owner", "admin", "member"]) {
      expect(await resolve({ member: memberships(role) })).toMatchObject({
        ok: true,
        context: { role },
      });
    }
  });

  it("trims surrounding whitespace", async () => {
    expect(await resolve({ member: memberships(" admin ") })).toMatchObject({
      ok: true,
      context: { role: "admin" },
    });
  });

  it("rejects mixed-case roles instead of normalizing them", async () => {
    for (const role of ["Admin", "OWNER", "Member"]) {
      expect(await resolve({ member: memberships(role) })).toMatchObject({
        ok: false,
        reason: "unsupported-role",
      });
    }
  });

  it("rejects empty and unsupported roles", async () => {
    for (const role of ["", "   ", "superuser"]) {
      expect(await resolve({ member: memberships(role) })).toMatchObject({
        ok: false,
        reason: "unsupported-role",
      });
    }
  });
});
