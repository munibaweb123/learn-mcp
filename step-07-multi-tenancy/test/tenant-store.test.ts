/**
 * Source tests for the D1 tenant store.
 *
 * A recording fake D1 proves what the store asks for: which statement runs and
 * with which bound parameters. No SQL runs, so these tests prove the query's
 * scope and shape, never the database's behavior.
 */
import { describe, expect, it } from "vitest";
import { createTenantStore } from "../src/tenant-store";

type MemberRow = {
  organizationId: string;
  name: string;
  role: string;
  joinedAt: string;
  status: "active" | "suspended" | null;
};

function fakeD1(rows: unknown[], error?: Error, changes = 1) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];

  const database = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return {
            async all() {
              statements.push({ sql, params });
              if (error) throw error;
              return { results: rows, success: true, meta: {} };
            },
            async run() {
              statements.push({ sql, params });
              if (error) throw error;
              return { success: true, meta: { changes } };
            },
          };
        },
      };
    },
  } as unknown as D1Database;

  return { database, statements };
}

function row(overrides: Partial<MemberRow> = {}): MemberRow {
  return {
    organizationId: "org-1",
    name: "Acme",
    role: "member",
    joinedAt: "2026-01-01T00:00:00.000Z",
    status: "active",
    ...overrides,
  };
}

describe("TenantStore.listCompanies", () => {
  it("reads only the given user's memberships, bound as one parameter", async () => {
    const { database, statements } = fakeD1([row()]);

    await createTenantStore(database).listCompanies("user-1");

    expect(statements).toHaveLength(1);
    expect(statements[0]?.params).toEqual(["user-1"]);
    expect(statements[0]?.sql).toContain('WHERE m."userId" = ?');
    expect(statements[0]?.sql).toContain('LEFT JOIN "tenants"');
    // No organization or user ID can be supplied by a caller.
    expect(statements[0]?.sql).not.toMatch(/m\."organizationId"\s*=\s*\?/);
  });

  it("merges duplicate member rows into one company with every role", async () => {
    const { database } = fakeD1([row({ role: "member" }), row({ role: "admin" })]);

    expect(await createTenantStore(database).listCompanies("user-1")).toEqual([
      {
        organizationId: "org-1",
        name: "Acme",
        role: "admin,member",
        membershipCount: 2,
        status: "active",
      },
    ]);
  });

  it("keeps companies apart and reports a missing registry row as null", async () => {
    const { database } = fakeD1([
      row({ organizationId: "org-1", name: "First", role: "owner" }),
      row({ organizationId: "org-2", name: "Second", status: null }),
    ]);

    expect(await createTenantStore(database).listCompanies("user-1")).toEqual([
      {
        organizationId: "org-1",
        name: "First",
        role: "owner",
        membershipCount: 1,
        status: "active",
      },
      {
        organizationId: "org-2",
        name: "Second",
        role: "member",
        membershipCount: 1,
        status: null,
      },
    ]);
  });

  it("propagates a database failure instead of returning an empty list", async () => {
    const { database } = fakeD1([], new Error("d1 down"));

    await expect(createTenantStore(database).listCompanies("user-1")).rejects.toThrow(
      "d1 down",
    );
  });
});

describe("TenantStore.findMemberRows", () => {
  it("scopes the lookup by the verified company and target user", async () => {
    const rows = [
      { id: "member-2", userId: "user-2", email: "member@example.test", role: "member" },
    ];
    const { database, statements } = fakeD1(rows);

    expect(await createTenantStore(database).findMemberRows("org-1", "member-2")).toEqual(
      rows,
    );
    expect(statements[0]?.params).toEqual(["org-1", "member-2"]);
    expect(statements[0]?.sql).toContain('m."organizationId" = ?');
    expect(statements[0]?.sql).toContain('id_target."id" = ?');
  });
});

describe("TenantStore.removeMember", () => {
  const input = {
    memberId: "member-2",
    organizationId: "org-1",
    userId: "user-2",
    expectedRole: "member",
    actorUserId: "user-1",
    actorMembershipId: "member-1",
    actorRoleSnapshot: "admin",
  };

  it("binds the verified company, actor snapshot, target and expected role", async () => {
    const { database, statements } = fakeD1([], undefined, 1);

    expect(await createTenantStore(database).removeMember(input)).toBe(true);

    expect(statements[0]?.params).toEqual([
      "member-2",
      "org-1",
      "user-2",
      "user-1",
      "member",
      "member-1",
      "user-1",
      "admin",
      "user-1",
    ]);
    const sql = statements[0]?.sql ?? "";
    // Organization scope, self-removal, and the exact actor snapshot.
    expect(sql).toContain('"organizationId" = ?');
    expect(sql).toContain('"userId" <> ?');
    expect(sql).toContain('"actor"."id" = ?');
    expect(sql).toContain('"actor"."userId" = ?');
    expect(sql).toContain('"actor"."role" = ?');
    // Registry status is part of the same statement.
    expect(sql).toContain('"tenant"."org_id" = "member"."organizationId"');
    expect(sql).toContain('"tenant"."status" = \'active\'');
    // Last-owner and last-admin protection, correlated to this company only.
    expect(sql).toContain(',owner,');
    expect(sql).toContain(',admin,');
    expect(sql).toContain('"owner_peer"."organizationId" = "member"."organizationId"');
    expect(sql).toContain('"admin_peer"."organizationId" = "member"."organizationId"');
    expect(sql.match(/\) > 1/g)).toHaveLength(2);
  });

  it("does not parse the actor role approximately", async () => {
    const { database, statements } = fakeD1([], undefined, 1);

    await createTenantStore(database).removeMember(input);

    const sql = statements[0]?.sql ?? "";
    const actorBlock =
      sql.match(/SELECT 1 FROM "member" AS "actor"[\s\S]*?\)\s*\n/)?.[0] ?? "";
    expect(actorBlock).not.toBe("");
    expect(actorBlock).not.toMatch(/instr|replace/i);
  });

  // The recording fake does not execute SQL, so these cases simulate the
  // database's zero-row result. The SQL-text test above proves the predicates
  // that would produce it.
  it.each([
    ["membership id", { ...input, actorMembershipId: "member-9" }],
    ["raw role", { ...input, actorRoleSnapshot: "owner" }],
    ["organization", { ...input, organizationId: "org-2" }],
    ["user", { ...input, actorUserId: "user-9" }],
  ])("reports failure for a changed actor %s (simulated zero rows)", async (_label, changed) => {
    const { database } = fakeD1([], undefined, 0);

    expect(await createTenantStore(database).removeMember(changed)).toBe(false);
  });

  it("reports failure for a removed actor membership (simulated zero rows)", async () => {
    const { database } = fakeD1([], undefined, 0);

    expect(await createTenantStore(database).removeMember(input)).toBe(false);
  });

  it("reports failure for an inactive tenant (simulated zero rows)", async () => {
    const { database } = fakeD1([], undefined, 0);

    expect(await createTenantStore(database).removeMember(input)).toBe(false);
  });

  it("reports failure when the conditional delete changes no row", async () => {
    const { database } = fakeD1([], undefined, 0);

    expect(await createTenantStore(database).removeMember(input)).toBe(false);
  });

  it("reports failure when more than one row changed", async () => {
    const { database } = fakeD1([], undefined, 2);

    expect(await createTenantStore(database).removeMember(input)).toBe(false);
  });

  it("propagates a database failure", async () => {
    const { database } = fakeD1([], new Error("d1 down"));

    await expect(createTenantStore(database).removeMember(input)).rejects.toThrow(
      "d1 down",
    );
  });
});
