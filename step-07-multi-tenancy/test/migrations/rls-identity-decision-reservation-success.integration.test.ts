import { describe, expect, it } from "vitest";
import {
  setTenantContext,
  shouldRunRlsSuite,
  withRlsTestClient,
  withRlsTransaction,
  withSavepoint,
} from "../helpers/rls-test-database";
import type { RlsQuery } from "../helpers/rls-test-database";
import type { TenantPair } from "../helpers/rls-isolation";

/**
 * Focused restricted-role proof for
 * identity.review_decisions_reservation_succeeded (0008 lines 79-83,
 * function 57-77).
 *
 * Two scenarios in separate rolled-back transactions:
 * - the reservation is succeeded, so forcing the constraint passes;
 * - the reservation is legally rejected, so forcing it raises 23514 with
 *   "requires a succeeded idempotency reservation".
 *
 * Only the exact schema-qualified constraint is forced; SET CONSTRAINTS ALL
 * is never used. The function is self-contained (no nested helper), so no
 * function EXECUTE is needed.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-reservation-a", b: "rls-reservation-b" };

const KEY = "a".repeat(64);
const REQUEST_HASH = "c".repeat(64);

const FORCE_RESERVATION = "SET CONSTRAINTS identity.review_decisions_reservation_succeeded IMMEDIATE";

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

/** Case + reservation (in_progress) for tenant A; returns the case id. */
async function seedParents(tx: RlsQuery): Promise<string> {
  await setTenantContext(tx, TENANTS.a);

  const reviewCase = await tx.query(INSERT_CASE, [TENANTS.a, `case ${TENANTS.a}`]);
  const caseId = String(reviewCase.rows[0]?.case_id);

  await tx.query(INSERT_RESERVATION, [TENANTS.a, KEY, REQUEST_HASH]);
  return caseId;
}

async function insertDecision(tx: RlsQuery, caseId: string): Promise<void> {
  await tx.query(INSERT_DECISION, [TENANTS.a, caseId, KEY]);
}

async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("decision reservation success as step07_rls_test", () => {
  it("accepts a decision whose reservation is succeeded", async () => {
    await run(async (tx) => {
      const caseId = await seedParents(tx);
      await tx.query(
        `UPDATE identity.idempotency_keys
         SET status = 'succeeded', completed_at = now()
         WHERE org_id = $1 AND key_digest = $2`,
        [TENANTS.a, KEY],
      );
      await insertDecision(tx, caseId);

      await tx.query(FORCE_RESERVATION);
    });
  });

  it("rejects a decision whose reservation is rejected", async () => {
    await run(async (tx) => {
      const caseId = await seedParents(tx);
      // rejected is a legal final state, so the final-at-commit check would
      // pass; only the succeeded requirement is violated.
      await tx.query(
        `UPDATE identity.idempotency_keys
         SET status = 'rejected', reason_code = 'TEST_REJECTED', completed_at = now()
         WHERE org_id = $1 AND key_digest = $2`,
        [TENANTS.a, KEY],
      );
      await insertDecision(tx, caseId);

      await expect(
        withSavepoint(tx, "force_reservation", () => tx.query(FORCE_RESERVATION)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("requires a succeeded idempotency reservation"),
      });
    });
  });
});
