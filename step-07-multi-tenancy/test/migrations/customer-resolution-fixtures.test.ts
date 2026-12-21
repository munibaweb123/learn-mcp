import { describe, expect, it, vi } from "vitest";
import { buildCustomerResolution } from "../helpers/identity-fixtures";
import type { IdentityCoreFixture } from "../helpers/identity-fixtures";
import { RlsTestConfigError } from "../helpers/rls-test-database";
import type { RlsQueryResult } from "../helpers/rls-test-database";

/**
 * Unit tests for the customer-resolution fixture builder with a mocked
 * client: no database is contacted and no trigger is exercised. The deferred
 * resolution/decision checks are only run by PostgreSQL at COMMIT or
 * SET CONSTRAINTS.
 */

const CORE: IdentityCoreFixture = {
  orgId: "rls-tenant-a",
  stagingLineId: 1001,
  sourceId: "5001",
  customerId: "6001",
  caseId: "6101",
  eventId: "6201",
};

const KEY_DIGEST = "a".repeat(64);
const REQUEST_HASH = "b".repeat(64);

function fakeTx(ids: Record<string, string[]> = { decision_id: ["7101"] }) {
  const calls: Array<{ text: string; values?: unknown[] }> = [];
  const queues = new Map(
    Object.entries(ids).map(([column, values]) => [column, [...values]]),
  );

  const query = vi.fn(
    async (text: string, values?: unknown[]): Promise<RlsQueryResult> => {
      calls.push({ text, values });
      const returning = text.match(/RETURNING\s+([a-z_]+)/i);
      if (!returning) return { rows: [] };
      const column = returning[1] as string;
      const value = queues.get(column)?.shift();
      return { rows: value === undefined ? [] : [{ [column]: value }] };
    },
  );

  return { tx: { query }, calls, query };
}

const INPUT = { core: CORE, keyDigest: KEY_DIGEST, requestHash: REQUEST_HASH };

describe("customer-resolution graph", () => {
  it("parameterizes every statement and keeps org_id as the first parameter", async () => {
    const { tx, calls } = fakeTx();

    await buildCustomerResolution(tx, INPUT);

    expect(calls).toHaveLength(6);
    for (const call of calls) {
      expect(call.text).toMatch(/^\s*(INSERT INTO|UPDATE)/);
      expect(call.values?.[0]).toBe("rls-tenant-a");
      expect(call.text).not.toContain("rls-tenant-a");
      expect(call.text).not.toContain("5001");
      expect(call.text).not.toContain("6101");
      expect(call.text).not.toContain("6001");
      expect(call.text).not.toContain(KEY_DIGEST);
    }
  });

  it("links the decision, its source and the resolution to the same customer", async () => {
    const { tx, calls } = fakeTx();

    const fixture = await buildCustomerResolution(tx, INPUT);

    expect(fixture).toEqual({
      orgId: "rls-tenant-a",
      sourceId: "5001",
      customerId: "6001",
      decisionId: "7101",
      keyDigest: KEY_DIGEST,
    });

    const decision = calls.find((call) =>
      call.text.includes("INSERT INTO identity.review_decisions"),
    );
    expect(decision?.text).toMatch(/confirm_same/);
    expect(decision?.values?.slice(1, 4)).toEqual(["6101", "6001", KEY_DIGEST]);

    const decisionSource = calls.find((call) =>
      call.text.includes("INSERT INTO identity.review_decision_sources"),
    );
    expect(decisionSource?.values).toEqual(["rls-tenant-a", "7101", "5001", "6001"]);

    const resolution = calls.find((call) =>
      call.text.includes("INSERT INTO identity.customer_resolutions"),
    );
    expect(resolution?.values).toEqual(["rls-tenant-a", "5001", "6001", "7101"]);
  });

  it("reuses the core graph and creates no extra case, source or customer", async () => {
    const { tx, calls } = fakeTx();

    await buildCustomerResolution(tx, INPUT);

    const text = calls.map((call) => call.text).join("\n");
    expect(text).not.toContain("INSERT INTO identity.review_cases");
    expect(text).not.toContain("INSERT INTO identity.identity_sources");
    expect(text).not.toContain("INSERT INTO identity.customers");
    expect(text).not.toContain("INSERT INTO staging.sales_lines");
  });

  it("relies on the customer's active default instead of overriding it", async () => {
    const { tx, calls } = fakeTx();

    await buildCustomerResolution(tx, INPUT);

    const resolution = calls.find((call) =>
      call.text.includes("INSERT INTO identity.customer_resolutions"),
    );
    expect(resolution?.text).not.toMatch(/customer_status|status/);
  });

  it("creates no superseding decision", async () => {
    const { tx, calls } = fakeTx();

    await buildCustomerResolution(tx, INPUT);

    const decisions = calls.filter((call) =>
      call.text.includes("INSERT INTO identity.review_decisions"),
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.text).not.toMatch(/supersedes/);
  });

  it("orders reservation, decision, children, resolution, then finalization", async () => {
    const { tx, calls } = fakeTx();

    await buildCustomerResolution(tx, INPUT);

    const index = (fragment: string) =>
      calls.findIndex((call) => call.text.includes(fragment));

    const reservation = index("INSERT INTO identity.idempotency_keys");
    const decision = index("INSERT INTO identity.review_decisions");
    const decisionCase = index("INSERT INTO identity.review_decision_cases");
    const decisionSource = index("INSERT INTO identity.review_decision_sources");
    const resolution = index("INSERT INTO identity.customer_resolutions");
    const finalize = index("UPDATE identity.idempotency_keys");

    expect(reservation).toBe(0);
    expect(calls[reservation]?.text).not.toMatch(/status/);
    expect(decision).toBeGreaterThan(reservation);
    expect(decisionCase).toBeGreaterThan(decision);
    expect(decisionSource).toBeGreaterThan(decisionCase);
    expect(resolution).toBeGreaterThan(decisionSource);
    expect(finalize).toBeGreaterThan(resolution);
    expect(finalize).toBe(calls.length - 1);
    expect(calls[finalize]?.text).toMatch(/status = 'succeeded'/);
  });

  it("passes the generated decision id to every dependent row", async () => {
    const { tx, calls } = fakeTx();

    await buildCustomerResolution(tx, INPUT);

    const dependents = calls.filter(
      (call) =>
        call.text.includes("review_decision_cases") ||
        call.text.includes("review_decision_sources") ||
        call.text.includes("customer_resolutions"),
    );

    expect(dependents).toHaveLength(3);
    for (const call of dependents) {
      expect(call.values).toContain("7101");
    }
  });
});

describe("customer-resolution builder safety", () => {
  it("never copies rows with INSERT ... SELECT", async () => {
    const { tx, calls } = fakeTx();

    await buildCustomerResolution(tx, INPUT);

    for (const call of calls) {
      expect(call.text).not.toMatch(/INSERT\s+INTO[\s\S]*\bSELECT\b/i);
    }
  });

  it("never controls the transaction, tenant context or constraint timing", async () => {
    const { tx, calls } = fakeTx();

    await buildCustomerResolution(tx, INPUT);

    for (const call of calls) {
      expect(call.text).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i);
      expect(call.text).not.toMatch(/SET\s+CONSTRAINTS/i);
      expect(call.text).not.toMatch(/set_config|SET\s+(LOCAL\s+)?ROLE|SET\s+app\./i);
    }
  });

  it("refuses malformed inputs before querying", async () => {
    const { tx, query } = fakeTx();

    await expect(
      buildCustomerResolution(tx, { ...INPUT, core: { ...CORE, orgId: "Tenant A" } }),
    ).rejects.toBeInstanceOf(RlsTestConfigError);
    await expect(
      buildCustomerResolution(tx, { ...INPUT, keyDigest: "short" }),
    ).rejects.toBeInstanceOf(RlsTestConfigError);
    await expect(
      buildCustomerResolution(tx, { ...INPUT, requestHash: "B".repeat(64) }),
    ).rejects.toBeInstanceOf(RlsTestConfigError);

    expect(query).not.toHaveBeenCalled();
  });
});
