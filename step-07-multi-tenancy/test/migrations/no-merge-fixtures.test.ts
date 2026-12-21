import { describe, expect, it, vi } from "vitest";
import { buildNoMergeDecision } from "../helpers/identity-fixtures";
import type { IdentityCoreFixture } from "../helpers/identity-fixtures";
import { RlsTestConfigError } from "../helpers/rls-test-database";
import type { RlsQueryResult } from "../helpers/rls-test-database";

/**
 * Unit tests for the no-merge decision builder with a mocked client: no
 * database is contacted and no trigger is exercised. The deferred decision
 * checks are only run by PostgreSQL at COMMIT or SET CONSTRAINTS.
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

function position(calls: Array<{ text: string }>, fragment: string): number {
  return calls.findIndex((call) => call.text.includes(fragment));
}

describe("no-merge decision graph", () => {
  it("binds every value and keeps org_id as the first parameter", async () => {
    const { tx, calls } = fakeTx();

    await buildNoMergeDecision(tx, {
      core: CORE,
      keyDigest: KEY_DIGEST,
      requestHash: REQUEST_HASH,
    });

    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call.text).toMatch(/^\s*(INSERT INTO|UPDATE)/);
      expect(call.values?.[0]).toBe("rls-tenant-a");
      expect(call.text).not.toContain("rls-tenant-a");
      expect(call.text).not.toContain(KEY_DIGEST);
      expect(call.text).not.toContain("6101");
    }
  });

  it("passes the generated decision id to both child rows", async () => {
    const { tx, calls } = fakeTx();

    const fixture = await buildNoMergeDecision(tx, {
      core: CORE,
      keyDigest: KEY_DIGEST,
      requestHash: REQUEST_HASH,
    });

    expect(fixture.decisionId).toBe("7101");

    const decisionCase = calls.find((call) =>
      call.text.includes("INSERT INTO identity.review_decision_cases"),
    );
    const decisionSource = calls.find((call) =>
      call.text.includes("INSERT INTO identity.review_decision_sources"),
    );

    expect(decisionCase?.values).toEqual(["rls-tenant-a", "7101", "6101"]);
    expect(decisionSource?.values).toEqual(["rls-tenant-a", "7101", "5001"]);
  });

  it("orders reservation, decision, children, then finalization", async () => {
    const { tx, calls } = fakeTx();

    await buildNoMergeDecision(tx, {
      core: CORE,
      keyDigest: KEY_DIGEST,
      requestHash: REQUEST_HASH,
    });

    const reservation = position(calls, "INSERT INTO identity.idempotency_keys");
    const decision = position(calls, "INSERT INTO identity.review_decisions");
    const decisionCase = position(calls, "INSERT INTO identity.review_decision_cases");
    const decisionSource = position(calls, "INSERT INTO identity.review_decision_sources");
    const finalize = position(calls, "UPDATE identity.idempotency_keys");

    expect(reservation).toBe(0);
    expect(decision).toBeGreaterThan(reservation);
    expect(decisionCase).toBeGreaterThan(decision);
    expect(decisionSource).toBeGreaterThan(decision);
    expect(finalize).toBeGreaterThan(decisionCase);
    expect(finalize).toBeGreaterThan(decisionSource);
  });

  it("keeps the reservation in_progress until both children exist", async () => {
    const { tx, calls } = fakeTx();

    await buildNoMergeDecision(tx, {
      core: CORE,
      keyDigest: KEY_DIGEST,
      requestHash: REQUEST_HASH,
    });

    const reservation = calls[0];
    expect(reservation?.text).not.toMatch(/status/);

    const finalize = calls.find((call) => call.text.includes("UPDATE identity.idempotency_keys"));
    expect(finalize?.text).toMatch(/status = 'succeeded'/);
    expect(finalize?.text).toMatch(/completed_at = now\(\)/);
    expect(finalize?.values).toEqual(["rls-tenant-a", KEY_DIGEST]);
  });

  it("leaves the target customer as SQL NULL", async () => {
    const { tx, calls } = fakeTx();

    await buildNoMergeDecision(tx, {
      core: CORE,
      keyDigest: KEY_DIGEST,
      requestHash: REQUEST_HASH,
    });

    const decision = calls.find((call) =>
      call.text.includes("INSERT INTO identity.review_decisions"),
    );

    expect(decision?.text).not.toMatch(/target_customer_id/);
    expect(decision?.values).not.toContain("6001");
  });

  it("adds no partial, confirm-same, rejection or resolution rows", async () => {
    const { tx, calls } = fakeTx();

    await buildNoMergeDecision(tx, {
      core: CORE,
      keyDigest: KEY_DIGEST,
      requestHash: REQUEST_HASH,
    });

    const text = calls.map((call) => call.text).join("\n");
    for (const forbidden of [
      "partially_resolved",
      "confirm_same",
      "reject_candidate",
      "review_decision_residuals",
      "customer_resolutions",
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

describe("no-merge builder safety", () => {
  it("never copies rows with INSERT ... SELECT", async () => {
    const { tx, calls } = fakeTx();

    await buildNoMergeDecision(tx, {
      core: CORE,
      keyDigest: KEY_DIGEST,
      requestHash: REQUEST_HASH,
    });

    for (const call of calls) {
      expect(call.text).not.toMatch(/INSERT\s+INTO[\s\S]*\bSELECT\b/i);
    }
  });

  it("never controls the transaction or changes the tenant context", async () => {
    const { tx, calls } = fakeTx();

    await buildNoMergeDecision(tx, {
      core: CORE,
      keyDigest: KEY_DIGEST,
      requestHash: REQUEST_HASH,
    });

    for (const call of calls) {
      expect(call.text).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i);
      expect(call.text).not.toMatch(/set_config|SET\s+(LOCAL\s+)?ROLE|SET\s+app\./i);
    }
  });

  it("refuses malformed inputs before querying", async () => {
    const { tx, query } = fakeTx();

    await expect(
      buildNoMergeDecision(tx, {
        core: { ...CORE, orgId: "Tenant A" },
        keyDigest: KEY_DIGEST,
        requestHash: REQUEST_HASH,
      }),
    ).rejects.toBeInstanceOf(RlsTestConfigError);

    await expect(
      buildNoMergeDecision(tx, {
        core: CORE,
        keyDigest: "short",
        requestHash: REQUEST_HASH,
      }),
    ).rejects.toBeInstanceOf(RlsTestConfigError);

    await expect(
      buildNoMergeDecision(tx, {
        core: CORE,
        keyDigest: KEY_DIGEST,
        requestHash: "B".repeat(64),
      }),
    ).rejects.toBeInstanceOf(RlsTestConfigError);

    expect(query).not.toHaveBeenCalled();
  });
});
