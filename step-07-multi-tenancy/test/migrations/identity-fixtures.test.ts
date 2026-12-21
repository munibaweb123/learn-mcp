import { describe, expect, it, vi } from "vitest";
import { buildIdentityCore } from "../helpers/identity-fixtures";
import { RlsTestConfigError } from "../helpers/rls-test-database";
import type { RlsQueryResult } from "../helpers/rls-test-database";

/**
 * Unit tests for the identity-core fixture builders with a mocked client: no
 * database is contacted and no trigger is exercised. Deferred trigger rules
 * are only checked by PostgreSQL at COMMIT or SET CONSTRAINTS.
 */

const DEFAULT_IDS: Record<string, string[]> = {
  source_id: ["5001"],
  customer_id: ["6001"],
  case_id: ["6101"],
  event_id: ["6201"],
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

const insertCalls = (calls: Array<{ text: string; values?: unknown[] }>) =>
  calls.filter((call) => /^\s*INSERT INTO/i.test(call.text));

function position(calls: Array<{ text: string }>, fragment: string): number {
  return calls.findIndex((call) => call.text.includes(fragment));
}

describe("identity core graph", () => {
  it("parameterizes every value and scopes every insert to the tenant", async () => {
    const { tx, calls } = fakeTx();

    await buildIdentityCore(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });

    expect(insertCalls(calls)).toHaveLength(8);
    for (const call of insertCalls(calls)) {
      expect(call.values?.[0]).toBe("rls-tenant-a");
      expect(call.text).not.toContain("rls-tenant-a");
      expect(call.text).not.toContain("candidate a");
      expect(call.text).not.toContain("1001");
    }
  });

  it("returns generated ids and passes them to the child rows", async () => {
    const { tx, calls } = fakeTx();

    const fixture = await buildIdentityCore(tx, {
      orgId: "rls-tenant-a",
      suffix: "a",
      lineId: 1001,
    });

    expect(fixture).toEqual({
      orgId: "rls-tenant-a",
      stagingLineId: 1001,
      sourceId: "5001",
      customerId: "6001",
      caseId: "6101",
      eventId: "6201",
    });

    const caseSource = calls.find((call) =>
      call.text.includes("INSERT INTO identity.review_case_sources"),
    );
    expect(caseSource?.values).toEqual(["rls-tenant-a", "6101", "5001"]);

    const guard = calls.find((call) =>
      call.text.includes("INSERT INTO identity.review_open_case_sources"),
    );
    expect(guard?.values).toEqual(["rls-tenant-a", "5001", "6101"]);

    const event = calls.find((call) =>
      call.text.includes("INSERT INTO identity.review_case_events"),
    );
    expect(event?.values?.[1]).toBe("6101");
  });

  it("inserts every parent before its children", async () => {
    const { tx, calls } = fakeTx();

    await buildIdentityCore(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });

    const before = (parent: string, child: string) => {
      expect(position(calls, parent)).toBeGreaterThanOrEqual(0);
      expect(position(calls, child)).toBeGreaterThan(position(calls, parent));
    };

    before("INSERT INTO staging.sales_lines", "INSERT INTO identity.identity_sources");
    before("INSERT INTO identity.identity_sources", "INSERT INTO identity.review_case_sources");
    before("INSERT INTO identity.review_cases", "INSERT INTO identity.review_case_state");
    before("INSERT INTO identity.review_case_state", "INSERT INTO identity.review_case_sources");
    before("INSERT INTO identity.review_case_sources", "INSERT INTO identity.review_open_case_sources");
    before("INSERT INTO identity.review_cases", "INSERT INTO identity.review_case_events");
  });

  it("creates one guard row per open case source", async () => {
    const { tx, calls } = fakeTx();

    await buildIdentityCore(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });

    const caseSources = calls.filter((call) =>
      call.text.includes("INSERT INTO identity.review_case_sources"),
    );
    const guards = calls.filter((call) =>
      call.text.includes("INSERT INTO identity.review_open_case_sources"),
    );

    expect(caseSources).toHaveLength(1);
    expect(guards).toHaveLength(1);
    // Case source: (org, case_id, source_id); guard: (org, source_id, case_id).
    expect(guards[0]?.values).toEqual([
      caseSources[0]?.values?.[0],
      caseSources[0]?.values?.[2],
      caseSources[0]?.values?.[1],
    ]);
  });

  it("creates no decisions or idempotency reservations", async () => {
    const { tx, calls } = fakeTx();

    await buildIdentityCore(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });

    const text = calls.map((call) => call.text).join("\n");
    for (const forbidden of [
      "identity.review_decisions",
      "identity.review_decision_sources",
      "identity.review_decision_cases",
      "identity.review_decision_residuals",
      "identity.idempotency_keys",
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

describe("tenant isolation of the identity fixtures", () => {
  it("uses distinct identifiers for Tenant A and Tenant B", async () => {
    const a = fakeTx();
    const b = fakeTx();

    await buildIdentityCore(a.tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });
    await buildIdentityCore(b.tx, { orgId: "rls-tenant-b", suffix: "b", lineId: 2001 });

    const valuesOf = (calls: Array<{ values?: unknown[] }>) =>
      calls.flatMap((call) => (call.values ?? []).map(String));

    const aValues = valuesOf(a.calls);
    const bValues = valuesOf(b.calls);

    for (const marker of ["rls-tenant-a", "candidate a", "identity-a@example.test", "ORD-A-IDENTITY"]) {
      expect(aValues).toContain(marker);
      expect(bValues).not.toContain(marker);
    }
    for (const marker of ["rls-tenant-b", "candidate b", "identity-b@example.test", "ORD-B-IDENTITY"]) {
      expect(bValues).toContain(marker);
      expect(aValues).not.toContain(marker);
    }
  });

  it("never copies rows with INSERT ... SELECT", async () => {
    const { tx, calls } = fakeTx();

    await buildIdentityCore(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });

    for (const call of insertCalls(calls)) {
      expect(call.text).not.toMatch(/INSERT\s+INTO[\s\S]*\bSELECT\b/i);
    }
  });
});

describe("transaction and tenant-context neutrality", () => {
  it("never controls the transaction or changes the tenant context", async () => {
    const { tx, calls } = fakeTx();

    await buildIdentityCore(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });

    for (const call of calls) {
      expect(call.text).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i);
      expect(call.text).not.toMatch(/set_config|SET\s+(LOCAL\s+)?ROLE|SET\s+app\./i);
    }
  });

  it("refuses malformed fixture inputs before querying", async () => {
    const { tx, query } = fakeTx();

    await expect(
      buildIdentityCore(tx, { orgId: "Tenant A", suffix: "a", lineId: 1 }),
    ).rejects.toBeInstanceOf(RlsTestConfigError);
    await expect(
      buildIdentityCore(tx, { orgId: "rls-tenant-a", suffix: "has space", lineId: 1 }),
    ).rejects.toBeInstanceOf(RlsTestConfigError);
    await expect(
      buildIdentityCore(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: -1 }),
    ).rejects.toBeInstanceOf(RlsTestConfigError);

    expect(query).not.toHaveBeenCalled();
  });
});
