import { describe, expect, it } from "vitest";
import {
  setTenantContext,
  shouldRunRlsSuite,
  withRlsTestClient,
  withRlsTransaction,
  withSavepoint,
} from "../helpers/rls-test-database";
import type { RlsQuery } from "../helpers/rls-test-database";
import { clearTenantContext } from "../helpers/rls-isolation";
import type { TenantPair } from "../helpers/rls-isolation";

/**
 * Bespoke RLS proof for identity.review_decisions as step07_rls_test.
 *
 * This covers RLS isolation only. The deferred validators
 * (review_decisions_reservation_succeeded, review_decision_supersession_projection,
 * review_decision_integrity, review_distinct_partitions,
 * review_partial_from_decisions and tenant_context_guard) are never forced and
 * are NOT covered here: every case runs in one transaction that is always
 * rolled back.
 *
 * Fixture per tenant: a review case, an in_progress idempotency reservation
 * whose operation is 'no_merge', then a no_merge decision (target NULL,
 * expected_version 0). The reservation stays in_progress on purpose.
 *
 * Foreign INSERT reaches RLS WITH CHECK (there is no immediate INSERT trigger)
 * and is rejected with 42501. Own UPDATE/DELETE and org changes are rejected
 * first by the immediate append-only trigger with 23514.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-decisions-a", b: "rls-decisions-b" };

// Distinct 64-character lowercase hexadecimal digests.
const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const KEY_FOREIGN = "d".repeat(64);
const REQUEST_HASH = "c".repeat(64);
const OPERATION = "no_merge";

const INSERT_CASE = `
  INSERT INTO identity.review_cases (org_id, candidate_key, candidate_key_version)
  VALUES ($1, $2, 'v1')
  RETURNING case_id
`;

const INSERT_RESERVATION = `
  INSERT INTO identity.idempotency_keys (org_id, key_digest, request_hash, operation)
  VALUES ($1, $2, $3, 'no_merge')
`;

const INSERT_DECISION = `
  INSERT INTO identity.review_decisions (
    org_id, case_id, decision_type, idempotency_key_digest, expected_version,
    reason, decided_by, role_snapshot, auth_checked_at
  ) VALUES ($1, $2, 'no_merge', $3, 0, 'RLS test reason', 'rls-user', 'owner', now())
  RETURNING decision_id
`;

const COUNT_DECISIONS = `
  SELECT count(*)::int AS n FROM identity.review_decisions WHERE org_id = $1
`;

async function count(tx: RlsQuery, orgId: string): Promise<number> {
  const result = await tx.query(COUNT_DECISIONS, [orgId]);
  return Number(result.rows[0]?.n);
}

/** Case plus matching in_progress reservation; returns the case id. */
async function seedParents(tx: RlsQuery, orgId: string, keyDigest: string): Promise<string> {
  await setTenantContext(tx, orgId);
  const reviewCase = await tx.query(INSERT_CASE, [orgId, `case ${orgId}`]);
  const caseId = String(reviewCase.rows[0]?.case_id);
  await tx.query(INSERT_RESERVATION, [orgId, keyDigest, REQUEST_HASH]);
  return caseId;
}

async function insertDecision(
  tx: RlsQuery,
  orgId: string,
  caseId: string,
  keyDigest: string,
): Promise<void> {
  await tx.query(INSERT_DECISION, [orgId, caseId, keyDigest]);
}

/** One decision per tenant, with its parents. */
async function seedDecisions(tx: RlsQuery): Promise<void> {
  for (const [orgId, keyDigest] of [
    [TENANTS.a, KEY_A],
    [TENANTS.b, KEY_B],
  ] as const) {
    const caseId = await seedParents(tx, orgId, keyDigest);
    await insertDecision(tx, orgId, caseId, keyDigest);
  }
}

/** One rollback-safe transaction. */
async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("identity.review_decisions RLS as step07_rls_test", () => {
  it("isolates SELECT by tenant context", async () => {
    await run(async (tx) => {
      await seedDecisions(tx);

      await setTenantContext(tx, TENANTS.a);
      expect(await count(tx, TENANTS.a)).toBe(1);
      expect(await count(tx, TENANTS.b)).toBe(0);

      await clearTenantContext(tx);
      expect(await count(tx, TENANTS.a)).toBe(0);
      expect(await count(tx, TENANTS.b)).toBe(0);
    });
  });

  it("accepts an own INSERT and rejects a foreign one with 42501", async () => {
    await run(async (tx) => {
      const caseA = await seedParents(tx, TENANTS.a, KEY_A);
      await insertDecision(tx, TENANTS.a, caseA, KEY_A);
      expect(await count(tx, TENANTS.a)).toBe(1);

      // No immediate INSERT trigger: RLS WITH CHECK is what rejects this.
      const caseB = await seedParents(tx, TENANTS.b, KEY_FOREIGN);
      await setTenantContext(tx, TENANTS.a);

      await expect(
        withSavepoint(tx, "insert_foreign", () =>
          insertDecision(tx, TENANTS.b, caseB, KEY_FOREIGN),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("rejects own UPDATE/DELETE and org changes, and hides foreign rows", async () => {
    await run(async (tx) => {
      await seedDecisions(tx);
      await setTenantContext(tx, TENANTS.a);

      const update = (orgId: string) =>
        tx.query(
          `UPDATE identity.review_decisions
           SET reason = reason || 'x'
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        );
      const move = () =>
        tx.query(
          `UPDATE identity.review_decisions
           SET org_id = $2
           WHERE org_id = $1
           RETURNING 1`,
          [TENANTS.a, TENANTS.b],
        );
      const remove = (orgId: string) =>
        tx.query("DELETE FROM identity.review_decisions WHERE org_id = $1 RETURNING 1", [orgId]);

      expect((await update(TENANTS.b)).rows.length).toBe(0);
      await expect(withSavepoint(tx, "update_own", () => update(TENANTS.a))).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("immutable history"),
      });

      await expect(withSavepoint(tx, "move_org", move)).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("immutable history"),
      });

      expect((await remove(TENANTS.b)).rows.length).toBe(0);
      await expect(withSavepoint(tx, "delete_own", () => remove(TENANTS.a))).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("immutable history"),
      });
    });
  });
});
