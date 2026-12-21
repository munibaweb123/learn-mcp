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
 * Focused restricted-role proof for identity.review_case_state_consistency
 * (0008 lines 230-234, function 163-228).
 *
 * Two scenarios only, each in its own rolled-back transaction:
 * - a no_merge state with a matching no_merge decision passes;
 * - a rejected state with that same no_merge decision raises 23514.
 *
 * Only the exact schema-qualified constraint is forced; SET CONSTRAINTS ALL
 * is never used. The function is self-contained (no nested helper), so no
 * function EXECUTE is needed. The partial, open-guard and tenant-context
 * constraints queued by the same statements stay deferred.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-state-consistency-a", b: "rls-state-consistency-b" };

const KEY = "a".repeat(64);
const REQUEST_HASH = "c".repeat(64);

const FORCE_CONSISTENCY = "SET CONSTRAINTS identity.review_case_state_consistency IMMEDIATE";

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

const INSERT_DECISION_CASE = `
  INSERT INTO identity.review_decision_cases (org_id, decision_id, case_id)
  VALUES ($1, $2, $3)
`;

const INSERT_STATE = `
  INSERT INTO identity.review_case_state (org_id, case_id, status, effective_decision_id)
  VALUES ($1, $2, $3, $4)
`;

/** Case, no_merge reservation, decision, decision case; returns the ids. */
async function seedDecisionGraph(
  tx: RlsQuery,
  orgId: string,
): Promise<{ caseId: string; decisionId: string }> {
  await setTenantContext(tx, orgId);

  const reviewCase = await tx.query(INSERT_CASE, [orgId, `case ${orgId}`]);
  const caseId = String(reviewCase.rows[0]?.case_id);

  await tx.query(INSERT_RESERVATION, [orgId, KEY, REQUEST_HASH]);
  const decision = await tx.query(INSERT_DECISION, [orgId, caseId, KEY]);
  const decisionId = String(decision.rows[0]?.decision_id);

  await tx.query(INSERT_DECISION_CASE, [orgId, decisionId, caseId]);
  return { caseId, decisionId };
}

async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("case-state consistency as step07_rls_test", () => {
  it("accepts a no_merge state with a matching no_merge decision", async () => {
    await run(async (tx) => {
      const { caseId, decisionId } = await seedDecisionGraph(tx, TENANTS.a);
      await tx.query(INSERT_STATE, [TENANTS.a, caseId, "no_merge", decisionId]);

      await tx.query(FORCE_CONSISTENCY);
    });
  });

  it("rejects a rejected state whose effective decision is no_merge", async () => {
    await run(async (tx) => {
      const { caseId, decisionId } = await seedDecisionGraph(tx, TENANTS.a);
      // The state CHECK and effective FK are satisfied; only the status/type
      // pair is inconsistent.
      await tx.query(INSERT_STATE, [TENANTS.a, caseId, "rejected", decisionId]);

      await expect(
        withSavepoint(tx, "force_consistency", () => tx.query(FORCE_CONSISTENCY)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining(
          "status does not match its effective decision type",
        ),
      });
    });
  });
});
