/**
 * Static shared-tier router tests.
 *
 * Pure functions with injected values: no database, no binding and no network.
 * These tests prove selection and refusal logic, not PostgreSQL RLS.
 */
import { describe, expect, it } from "vitest";
import { runTenantTransaction } from "../src/db/client";
import type { TenantContext } from "../src/tenant";
import type { TenantRecord } from "../src/tenant-registry";
import { selectTenantConnection, TenantRoutingError } from "../src/tenant-router";

const SHARED_CONNECTION = "postgres://shared.example/db";

function context(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    orgId: "org-1",
    userId: "user-1",
    role: "member",
    tier: "shared",
    ...overrides,
  };
}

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

const env = {
  HYPERDRIVE: { connectionString: SHARED_CONNECTION },
  HYPERDRIVE_ENT_1: { connectionString: "postgres://ent.example/db" },
};

describe("selectTenantConnection (shared tier)", () => {
  it("selects the shared binding for an active shared tenant", () => {
    expect(selectTenantConnection({ context: context(), record: record(), env })).toEqual({
      connectionString: SHARED_CONNECTION,
      tier: "shared",
    });
  });

  it("does not need any enterprise binding for a shared tenant", () => {
    const route = selectTenantConnection({
      context: context(),
      record: record(),
      env: { HYPERDRIVE: { connectionString: SHARED_CONNECTION } },
    });
    expect(route.connectionString).toBe(SHARED_CONNECTION);
  });

  it("passes the trusted organization to the tenant-scoped helper", async () => {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const client = {
      query: async (text: string, values?: unknown[]) => {
        calls.push({ text, values });
        return { rows: [] };
      },
    };

    const route = selectTenantConnection({ context: context(), record: record(), env });
    await runTenantTransaction(client, { orgId: context().orgId }, async () => undefined);

    expect(route.tier).toBe("shared");
    expect(calls[1]).toEqual({
      text: "SELECT set_config('app.tenant_id', $1, true)",
      values: ["org-1"],
    });
    // No session-level SET and no unscoped query path.
    expect(calls.some((call) => /^\s*SET\b/i.test(call.text))).toBe(false);
  });
});

describe("selectTenantConnection (refusals)", () => {
  const cases: Array<[string, Parameters<typeof selectTenantConnection>[0]]> = [
    ["missing context", { context: undefined, record: record(), env }],
    ["malformed context", { context: context({ orgId: "" }), record: record(), env }],
    ["missing registry record", { context: context(), record: undefined, env }],
    ["organization mismatch", { context: context(), record: record({ orgId: "org-2" }), env }],
    ["inactive tenant", { context: context(), record: record({ status: "suspended" }), env }],
    [
      "invalid tier",
      { context: context(), record: record({ tier: "pool" as TenantRecord["tier"] }), env },
    ],
    [
      "enterprise tier",
      {
        context: context(),
        record: record({ tier: "enterprise", databaseBinding: "HYPERDRIVE_ENT_1" }),
        env,
      },
    ],
    [
      "enterprise binding on a shared tier",
      {
        context: context(),
        record: record({ databaseBinding: "HYPERDRIVE_ENT_1" }),
        env,
      },
    ],
    [
      "arbitrary binding name",
      {
        context: context(),
        record: record({ databaseBinding: "EVIL_DB" as TenantRecord["databaseBinding"] }),
        env,
      },
    ],
    [
      "missing shared binding",
      { context: context(), record: record(), env: {} },
    ],
    [
      "empty connection string",
      { context: context(), record: record(), env: { HYPERDRIVE: { connectionString: "  " } } },
    ],
  ];

  for (const [label, input] of cases) {
    it(`refuses: ${label}`, () => {
      expect(() => selectTenantConnection(input)).toThrow(TenantRoutingError);
    });
  }

  it("never falls back to shared for an enterprise tenant", () => {
    // Both bindings exist; the enterprise tenant is still refused.
    expect(() =>
      selectTenantConnection({
        context: context({ tier: "enterprise" }),
        record: record({ tier: "enterprise", databaseBinding: "HYPERDRIVE_ENT_1" }),
        env,
      }),
    ).toThrow(TenantRoutingError);
  });

  it("ignores client-supplied binding, tier and organization fields", () => {
    const forgedContext = { ...context(), requestedBinding: "HYPERDRIVE_ENT_1" } as TenantContext;
    const forgedRecord = { ...record(), requestedBinding: "HYPERDRIVE_ENT_1" } as TenantRecord;

    const route = selectTenantConnection({
      context: forgedContext,
      record: forgedRecord,
      env,
    });

    // Selection follows the registry record and the context org, not extras.
    expect(route.connectionString).toBe(SHARED_CONNECTION);
    expect(route.tier).toBe("shared");
  });

  it("does not put identifiers, bindings or connection strings in errors", () => {
    try {
      selectTenantConnection({
        context: context(),
        record: record({ orgId: "org-2" }),
        env,
      });
      expect.unreachable();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).not.toContain("org-1");
      expect(message).not.toContain("org-2");
      expect(message).not.toContain("HYPERDRIVE");
      expect(message).not.toContain("postgres");
    }
  });
});
