import { describe, expect, it, vi } from "vitest";
import { buildPartialConfirmation } from "../helpers/identity-fixtures";
import { RlsTestConfigError } from "../helpers/rls-test-database";
import type { RlsQueryResult } from "../helpers/rls-test-database";

/**
 * Unit tests for the partial-confirmation fixture builder with a mocked
 * client: no database is contacted and no trigger is exercised. The deferred
 * partial/guard/decision rules are only run by PostgreSQL at COMMIT or
 * SET CONSTRAINTS.
 */

const KEY_DIGEST = "a".repeat(64);
const REQUEST_HASH = "b".repeat(64);

const DEFAULT_IDS: Record<string, string[]> = {
  source_id: ["5001", "5002"],
  customer_id: ["6001"],
  case_id: ["6101", "6102"],
  decision_id: ["7101"],
};

function fakeTx(ids: Record<string, string[]> = DEFAULT_IDS) {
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

function position(calls: Array<{ text: string }>, fragment: string, from = 0): number {
  return calls.findIndex((call, index) => index >= from && call.text.includes(fragment));
}

function matching(calls: Array<{ text: string; values?: unknown[] }>, fragment: string) {
  return calls.filter((call) => call.text.includes(fragment));
}

const INPUT = {
  orgId: "rls-tenant-a",
  suffix: "a",
  lineId: 1001,
  keyDigest: KEY_DIGEST,
  requestHash: REQUEST_HASH,
};

describe("partial-confirmation graph", () => {
  it("parameterizes every statement and keeps org_id as the first parameter", async () => {
    const { tx, calls } = fakeTx();

    await buildPartialConfirmation(tx, INPUT);

    expect(calls).toHaveLength(20);
    for (const call of calls) {
      expect(call.text).toMatch(/^\s*(INSERT INTO|UPDATE)/);
      expect(call.values?.[0]).toBe("rls-tenant-a");
      expect(call.text).not.toContain("rls-tenant-a");
      expect(call.text).not.toContain("5001");
      expect(call.text).not.toContain("6101");
      expect(call.text).not.toContain(KEY_DIGEST);
    }
  });

  it("links the child case to the parent and gives both a state row", async () => {
    const { tx, calls } = fakeTx();

    const fixture = await buildPartialConfirmation(tx, INPUT);

    expect(fixture.parentCaseId).toBe("6101");
    expect(fixture.childCaseId).toBe("6102");

    const childCase = calls.find((call) => call.text.includes("parent_case_id"));
    expect(childCase?.values).toEqual(["rls-tenant-a", "child a", "v1", "6101"]);

    const stateInserts = matching(calls, "INSERT INTO identity.review_case_state");
    expect(stateInserts.map((call) => call.values?.[1])).toEqual(["6101", "6102"]);

    const guard = matching(calls, "INSERT INTO identity.review_open_case_sources");
    expect(guard).toHaveLength(1);
    expect(guard[0]?.values).toEqual(["rls-tenant-a", "5002", "6102"]);
  });

  it("has exactly two decision cases: the parent and the child", async () => {
    const { tx, calls } = fakeTx();

    await buildPartialConfirmation(tx, INPUT);

    const decisionCases = matching(calls, "INSERT INTO identity.review_decision_cases");
    expect(decisionCases).toHaveLength(2);
    expect(decisionCases.map((call) => call.values?.[2])).toEqual(["6101", "6102"]);
    expect(decisionCases.map((call) => call.values?.[1])).toEqual(["7101", "7101"]);
  });

  it("splits the parent sources into disjoint confirmed and residual sets", async () => {
    const { tx, calls } = fakeTx();

    await buildPartialConfirmation(tx, INPUT);

    const parentSources = matching(calls, "INSERT INTO identity.review_case_sources")
      .filter((call) => call.values?.[1] === "6101")
      .map((call) => String(call.values?.[2]));

    const confirmed = matching(calls, "INSERT INTO identity.review_decision_sources").map(
      (call) => String(call.values?.[2]),
    );
    const residual = matching(calls, "INSERT INTO identity.review_decision_residuals").map(
      (call) => String(call.values?.[2]),
    );

    expect(parentSources.sort()).toEqual(["5001", "5002"]);
    expect(confirmed).toEqual(["5001"]);
    expect(residual).toEqual(["5002"]);

    const confirmedSet = new Set(confirmed);
    const residualSet = new Set(residual);
    for (const source of confirmedSet) expect(residualSet.has(source)).toBe(false);

    const union = new Set([...confirmedSet, ...residualSet]);
    expect([...union].sort()).toEqual([...parentSources].sort());
  });

  it("uses an active identity customer as the confirmation target", async () => {
    const { tx, calls } = fakeTx();

    await buildPartialConfirmation(tx, INPUT);

    const customer = calls.find((call) =>
      call.text.includes("INSERT INTO identity.customers"),
    );
    // No status column: the table default 'active' applies.
    expect(customer?.text).not.toMatch(/status/);

    const decision = calls.find((call) =>
      call.text.includes("INSERT INTO identity.review_decisions"),
    );
    expect(decision?.text).toMatch(/confirm_same/);
    expect(decision?.values?.[2]).toBe("6001");

    const decisionSource = calls.find((call) =>
      call.text.includes("INSERT INTO identity.review_decision_sources"),
    );
    expect(decisionSource?.values?.[3]).toBe("6001");
  });

  it("keeps the reservation in_progress until every child, residual and state row exists, then finalizes it last", async () => {
    const { tx, calls } = fakeTx();

    await buildPartialConfirmation(tx, INPUT);

    const reservation = position(calls, "INSERT INTO identity.idempotency_keys");
    const decision = position(calls, "INSERT INTO identity.review_decisions");
    const firstChild = position(calls, "INSERT INTO identity.review_decision_cases");
    const source = position(calls, "INSERT INTO identity.review_decision_sources");
    const residual = position(calls, "INSERT INTO identity.review_decision_residuals");
    const closeState = position(calls, "UPDATE identity.review_case_state");
    const finalize = position(calls, "UPDATE identity.idempotency_keys");

    expect(reservation).toBeGreaterThanOrEqual(0);
    expect(calls[reservation]?.text).not.toMatch(/status/);
    expect(decision).toBeGreaterThan(reservation);
    expect(firstChild).toBeGreaterThan(decision);
    expect(source).toBeGreaterThan(firstChild);
    expect(residual).toBeGreaterThan(source);
    expect(closeState).toBeGreaterThan(residual);
    expect(finalize).toBeGreaterThan(closeState);
    expect(finalize).toBe(calls.length - 1);
    expect(calls[finalize]?.text).toMatch(/status = 'succeeded'/);
  });

  it("inserts parents before children across the whole graph", async () => {
    const { tx, calls } = fakeTx();

    await buildPartialConfirmation(tx, INPUT);

    const before = (parent: string, child: string, from = 0) => {
      const parentAt = position(calls, parent, from);
      expect(parentAt).toBeGreaterThanOrEqual(0);
      expect(position(calls, child, parentAt + 1)).toBeGreaterThan(parentAt);
    };

    before("INSERT INTO staging.sales_lines", "INSERT INTO identity.identity_sources");
    before("INSERT INTO identity.identity_sources", "INSERT INTO identity.review_cases");
    before("INSERT INTO identity.review_cases", "INSERT INTO identity.review_case_state");
    before("INSERT INTO identity.review_case_state", "INSERT INTO identity.review_case_sources");
    before("INSERT INTO identity.review_case_sources", "INSERT INTO identity.review_open_case_sources");
    before("INSERT INTO identity.review_cases", "parent_case_id");
    before("INSERT INTO identity.review_cases", "INSERT INTO identity.review_decisions");
    before("INSERT INTO identity.review_decisions", "INSERT INTO identity.review_decision_residuals");
  });
});

describe("partial-confirmation builder safety", () => {
  it("never copies rows with INSERT ... SELECT", async () => {
    const { tx, calls } = fakeTx();

    await buildPartialConfirmation(tx, INPUT);

    for (const call of calls) {
      expect(call.text).not.toMatch(/INSERT\s+INTO[\s\S]*\bSELECT\b/i);
    }
  });

  it("never controls the transaction, tenant context or constraint timing", async () => {
    const { tx, calls } = fakeTx();

    await buildPartialConfirmation(tx, INPUT);

    for (const call of calls) {
      expect(call.text).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i);
      expect(call.text).not.toMatch(/SET\s+CONSTRAINTS/i);
      expect(call.text).not.toMatch(/set_config|SET\s+(LOCAL\s+)?ROLE|SET\s+app\./i);
    }
  });

  it("refuses malformed inputs before querying", async () => {
    const { tx, query } = fakeTx();

    await expect(buildPartialConfirmation(tx, { ...INPUT, orgId: "Tenant A" })).rejects.toBeInstanceOf(RlsTestConfigError);
    await expect(buildPartialConfirmation(tx, { ...INPUT, suffix: "has space" })).rejects.toBeInstanceOf(RlsTestConfigError);
    await expect(buildPartialConfirmation(tx, { ...INPUT, lineId: 0 })).rejects.toBeInstanceOf(RlsTestConfigError);
    await expect(buildPartialConfirmation(tx, { ...INPUT, keyDigest: "short" })).rejects.toBeInstanceOf(RlsTestConfigError);

    expect(query).not.toHaveBeenCalled();
  });
});
