/**
 * Static tenant router tests.
 *
 * Pure functions with injected values: no database, no binding and no network.
 * These tests prove selection and refusal logic, not PostgreSQL RLS or real
 * Hyperdrive connectivity.
 */
import { describe, expect, it } from "vitest";
import { runTenantTransaction } from "../src/db/client";
import type { TenantContext } from "../src/tenant";
import type { TenantRecord } from "../src/tenant-registry";
import {
  selectTenantConnection,
  TenantRoutingError,
  type HyperdriveBindings,
} from "../src/tenant-router";

const SHARED_CONNECTION = "postgres://shared.example/db";
const ENTERPRISE_CONNECTIONS = {
  HYPERDRIVE_ENT_1: "postgres://ent-1.example/db",
  HYPERDRIVE_ENT_2: "postgres://ent-2.example/db",
  HYPERDRIVE_ENT_3: "postgres://ent-3.example/db",
} as const;

function context(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    orgId: "org-1",
    userId: "user-1",
    role: "member",
    tier: "shared",
    membershipId: "member-1",
    roleSnapshot: "member",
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

function enterpriseRecord(
  binding: TenantRecord["databaseBinding"] = "HYPERDRIVE_ENT_1",
): TenantRecord {
  return record({ tier: "enterprise", databaseBinding: binding });
}

const env: HyperdriveBindings = {
  HYPERDRIVE: { connectionString: SHARED_CONNECTION },
  HYPERDRIVE_ENT_1: { connectionString: ENTERPRISE_CONNECTIONS.HYPERDRIVE_ENT_1 },
  HYPERDRIVE_ENT_2: { connectionString: ENTERPRISE_CONNECTIONS.HYPERDRIVE_ENT_2 },
  HYPERDRIVE_ENT_3: { connectionString: ENTERPRISE_CONNECTIONS.HYPERDRIVE_ENT_3 },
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

describe("selectTenantConnection (enterprise tier)", () => {
  const slots = [
    ["HYPERDRIVE_ENT_1", ENTERPRISE_CONNECTIONS.HYPERDRIVE_ENT_1],
    ["HYPERDRIVE_ENT_2", ENTERPRISE_CONNECTIONS.HYPERDRIVE_ENT_2],
    ["HYPERDRIVE_ENT_3", ENTERPRISE_CONNECTIONS.HYPERDRIVE_ENT_3],
  ] as const;

  for (const [binding, connectionString] of slots) {
    it(`selects ${binding} for an enterprise tenant`, () => {
      expect(
        selectTenantConnection({
          context: context({ tier: "enterprise" }),
          record: enterpriseRecord(binding),
          env,
        }),
      ).toEqual({ connectionString, tier: "enterprise" });
    });
  }

  it("ignores caller-supplied routing hints", () => {
    const forgedContext = {
      ...context({ tier: "enterprise" }),
      requestedBinding: "HYPERDRIVE_ENT_2",
      requestedTier: "shared",
    } as TenantContext;
    const forgedRecord = {
      ...enterpriseRecord("HYPERDRIVE_ENT_1"),
      requestedBinding: "HYPERDRIVE_ENT_2",
    } as TenantRecord;

    const route = selectTenantConnection({
      context: forgedContext,
      record: forgedRecord,
      env,
    });

    expect(route.connectionString).toBe(ENTERPRISE_CONNECTIONS.HYPERDRIVE_ENT_1);
    expect(route.tier).toBe("enterprise");
  });

  it("never falls back to the shared binding", () => {
    expect(() =>
      selectTenantConnection({
        context: context({ tier: "enterprise" }),
        record: enterpriseRecord("HYPERDRIVE_ENT_1"),
        env: { HYPERDRIVE: { connectionString: SHARED_CONNECTION } },
      }),
    ).toThrow(TenantRoutingError);
  });

  it("does not put identifiers, bindings or connection strings in errors", () => {
    try {
      selectTenantConnection({
        context: context({ tier: "enterprise" }),
        record: enterpriseRecord("HYPERDRIVE_ENT_1"),
        env: {},
      });
      expect.unreachable();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).not.toContain("org-1");
      expect(message).not.toContain("HYPERDRIVE");
      expect(message).not.toContain("postgres");
      expect(message).not.toContain("ent-1");
    }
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
      "enterprise binding on a shared tier",
      {
        context: context(),
        record: record({ databaseBinding: "HYPERDRIVE_ENT_1" }),
        env,
      },
    ],
    [
      "enterprise tenant using the shared binding",
      {
        context: context({ tier: "enterprise" }),
        record: enterpriseRecord("HYPERDRIVE"),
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
      "context and registry tier disagree",
      {
        context: context({ tier: "shared" }),
        record: enterpriseRecord("HYPERDRIVE_ENT_1"),
        env,
      },
    ],
    [
      "inactive enterprise tenant",
      {
        context: context({ tier: "enterprise" }),
        record: { ...enterpriseRecord("HYPERDRIVE_ENT_1"), status: "suspended" },
        env,
      },
    ],
    [
      "missing enterprise binding",
      {
        context: context({ tier: "enterprise" }),
        record: enterpriseRecord("HYPERDRIVE_ENT_2"),
        env: {
          HYPERDRIVE: { connectionString: SHARED_CONNECTION },
          HYPERDRIVE_ENT_1: { connectionString: ENTERPRISE_CONNECTIONS.HYPERDRIVE_ENT_1 },
        },
      },
    ],
    [
      "empty enterprise connection string",
      {
        context: context({ tier: "enterprise" }),
        record: enterpriseRecord("HYPERDRIVE_ENT_1"),
        env: { HYPERDRIVE_ENT_1: { connectionString: "   " } },
      },
    ],
    [
      "missing shared binding",
      { context: context(), record: record(), env: {} },
    ],
    [
      "empty shared connection string",
      { context: context(), record: record(), env: { HYPERDRIVE: { connectionString: "  " } } },
    ],
  ];

  for (const [label, input] of cases) {
    it(`refuses: ${label}`, () => {
      expect(() => selectTenantConnection(input)).toThrow(TenantRoutingError);
    });
  }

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
