import { describe, expect, it, vi } from "vitest";
import { clearTenantContext, requireFixtureId, runIsolationMatrix } from "../helpers/rls-isolation";
import type { IsolationAdapter, TenantPair } from "../helpers/rls-isolation";
import type { RlsQueryResult } from "../helpers/rls-test-database";

/**
 * Unit tests for the isolation matrix with a toy in-memory adapter that mimics
 * PostgreSQL's RLS rules (USING hides rows, WITH CHECK raises 42501). No
 * database is contacted; this proves the matrix's sequencing and assertions,
 * not PostgreSQL's behavior.
 */

const TENANTS: TenantPair = { a: "tenant-a", b: "tenant-b" };

function fakeRlsTx() {
  const rows: Array<{ orgId: string }> = [];
  const calls: Array<{ text: string; values?: unknown[] }> = [];
  const contexts: Array<string | null> = [];
  let context: string | null = null;

  const query = vi.fn(
    async (text: string, values?: unknown[]): Promise<RlsQueryResult> => {
      calls.push({ text, values });

      if (text.includes("set_config('app.tenant_id'")) {
        context = String(values?.[0]);
        contexts.push(context);
        return { rows: [] };
      }
      if (/RESET app\.tenant_id/.test(text)) {
        context = null;
        contexts.push(null);
        return { rows: [] };
      }
      if (text === "toy:insert") {
        const orgId = String(values?.[0]);
        if (orgId !== context) {
          throw Object.assign(new Error("new row violates row-level security policy"), {
            code: "42501",
          });
        }
        rows.push({ orgId });
        return { rows: [] };
      }
      if (text === "toy:count") {
        const orgId = String(values?.[0]);
        return {
          rows: rows
            .filter((row) => row.orgId === orgId && row.orgId === context)
            .map(() => ({ org_id: orgId })),
        };
      }
      if (text === "toy:count_all") {
        const orgId = String(values?.[0]);
        return { rows: rows.filter((row) => row.orgId === orgId).map(() => ({})) };
      }
      if (text === "toy:update") {
        const orgId = String(values?.[0]);
        return {
          rows: rows
            .filter((row) => row.orgId === orgId && row.orgId === context)
            .map(() => ({})),
        };
      }
      if (text === "toy:move") {
        const from = String(values?.[0]);
        if (from !== context) return { rows: [] };
        throw Object.assign(new Error("new row violates row-level security policy"), {
          code: "42501",
        });
      }
      if (text === "toy:delete" || text === "toy:delete_all") {
        const orgId = String(values?.[0]);
        const matches = (row: { orgId: string }) =>
          row.orgId === orgId && (text === "toy:delete_all" || row.orgId === context);
        const kept = rows.filter((row) => !matches(row));
        const removed = rows.length - kept.length;
        rows.splice(0, rows.length, ...kept);
        return { rows: Array.from({ length: removed }, () => ({})) };
      }
      // SAVEPOINT, RELEASE SAVEPOINT, ROLLBACK TO SAVEPOINT.
      return { rows: [] };
    },
  );

  return { tx: { query }, rows, calls, contexts };
}

const toyAdapter: IsolationAdapter = {
  label: "toy",
  insert: async (tx, orgId) => {
    await tx.query("toy:insert", [orgId]);
  },
  count: async (tx, orgId) => (await tx.query("toy:count", [orgId])).rows.length,
  update: async (tx, orgId) => (await tx.query("toy:update", [orgId])).rows.length,
  moveOrg: async (tx, from, to) => (await tx.query("toy:move", [from, to])).rows.length,
  remove: async (tx, orgId) => (await tx.query("toy:delete", [orgId])).rows.length,
};

describe("isolation matrix", () => {
  it("runs every operation with the matching tenant context", async () => {
    const fake = fakeRlsTx();

    await runIsolationMatrix(fake.tx, toyAdapter, TENANTS);

    // Insert A, insert B, select as A, no context, then A for the write checks.
    expect(fake.contexts).toEqual([TENANTS.a, TENANTS.b, TENANTS.a, null, TENANTS.a]);
    // Only Tenant B's row remains: A deleted its own and never reached B's.
    expect(fake.rows).toEqual([{ orgId: TENANTS.b }]);
  });

  it("isolates an expected INSERT failure in a savepoint and stays usable", async () => {
    const fake = fakeRlsTx();

    await runIsolationMatrix(fake.tx, toyAdapter, TENANTS);

    const texts = fake.calls.map((call) => call.text);
    expect(texts).toContain("ROLLBACK TO SAVEPOINT insert_foreign");
    expect(texts).toContain("RELEASE SAVEPOINT insert_foreign");
    expect(texts).toContain("ROLLBACK TO SAVEPOINT move_org");
    // The matrix reached the final own delete after both failures.
    expect(texts.filter((text) => text === "toy:delete")).toHaveLength(2);
  });

  it("fails when a foreign row is visible", async () => {
    const fake = fakeRlsTx();
    const leaking: IsolationAdapter = {
      ...toyAdapter,
      count: async (tx, orgId) => (await tx.query("toy:count_all", [orgId])).rows.length,
    };

    await expect(runIsolationMatrix(fake.tx, leaking, TENANTS)).rejects.toThrow(
      /foreign row hidden/,
    );
  });

  it("fails when an org change is not rejected", async () => {
    const fake = fakeRlsTx();
    const permissive: IsolationAdapter = {
      ...toyAdapter,
      moveOrg: async () => 0,
    };

    await expect(runIsolationMatrix(fake.tx, permissive, TENANTS)).rejects.toThrow();
  });

  it("fails when a cross-tenant delete removes a row", async () => {
    const fake = fakeRlsTx();
    const leaking: IsolationAdapter = {
      ...toyAdapter,
      remove: async (tx, orgId) => (await tx.query("toy:delete_all", [orgId])).rows.length,
    };

    await expect(runIsolationMatrix(fake.tx, leaking, TENANTS)).rejects.toThrow(
      /foreign delete/,
    );
  });

  it("clears the tenant context transaction-locally", async () => {
    const fake = fakeRlsTx();

    await clearTenantContext(fake.tx);

    expect(fake.calls).toEqual([{ text: "RESET app.tenant_id", values: undefined }]);
  });
});

describe("fixture id lookup", () => {
  it("returns a present id and refuses a missing or empty one", () => {
    const ids = new Map([
      ["tenant-a", "9001"],
      ["tenant-b", ""],
    ]);

    expect(requireFixtureId(ids, "tenant-a", "sales.products category")).toBe("9001");
    expect(() => requireFixtureId(ids, "tenant-c", "sales.products category")).toThrow(
      "The sales.products category fixture is missing.",
    );
    expect(() => requireFixtureId(ids, "tenant-b", "sales.products category")).toThrow(
      "The sales.products category fixture is missing.",
    );
  });
});
