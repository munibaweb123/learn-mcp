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
 * Focused restricted-role proof for identity.review_decision_integrity
 * (0008 lines 465-469, function replaced by 0012 lines 20-180).
 *
 * Only that exact schema-qualified constraint is forced, one scenario per
 * rolled-back transaction, and SET CONSTRAINTS ALL is never used. Other
 * validators queued by the same inserts (reservation success, supersession,
 * distinct partitions, partial confirmation, tenant context) stay deferred.
 *
 * Fixture per scenario: case -> open state -> staging line -> customer source
 * -> case source -> no_merge reservation -> decision -> decision case ->
 * decision source. The invalid scenario adds a second case source that the
 * decision does not cover.
 *
 * The function is self-contained, so no function EXECUTE is needed beyond the
 * existing four-function allowlist.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-integrity-a", b: "rls-integrity-b" };

const KEY = "a".repeat(64);
const REQUEST_HASH = "c".repeat(64);

const FORCE_INTEGRITY = "SET CONSTRAINTS identity.review_decision_integrity IMMEDIATE";

const INSERT_CASE = `
  INSERT INTO identity.review_cases (org_id, candidate_key, candidate_key_version)
  VALUES ($1, $2, 'v1')
  RETURNING case_id
`;

const INSERT_STATE = `
  INSERT INTO identity.review_case_state (org_id, case_id)
  VALUES ($1, $2)
`;

const INSERT_STAGING_LINE = `
  INSERT INTO staging.sales_lines (
    org_id, line_id, order_id, order_date, customer_name, customer_email, customer_city,
    unit_price, quantity
  ) VALUES ($1, $2, $3, '2026-01-15', 'RLS Customer', $4, 'Lahore', 10, 1)
`;

const INSERT_SOURCE = `
  INSERT INTO identity.identity_sources (
    org_id, entity_type, source_table, source_line_id, candidate_key,
    candidate_key_version, display_values, provenance
  ) VALUES ($1, 'customer', 'staging.sales_lines', $2, $3, 'v1', '{}'::jsonb, '{}'::jsonb)
  RETURNING source_id
`;

const INSERT_CASE_SOURCE = `
  INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
  VALUES ($1, $2, $3)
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

const INSERT_DECISION_SOURCE = `
  INSERT INTO identity.review_decision_sources (
    org_id, decision_id, decision_type, source_id
  ) VALUES ($1, $2, 'no_merge', $3)
`;

type Graph = { caseId: string; sourceId: string; decisionId: string };

/**
 * Builds the valid decision graph. With `extraCaseSource`, a second case
 * source is added to the parent case but not to the decision.
 */
async function seedDecisionGraph(tx: RlsQuery, extraCaseSource = false): Promise<Graph> {
  await setTenantContext(tx, TENANTS.a);

  const reviewCase = await tx.query(INSERT_CASE, [TENANTS.a, `case ${TENANTS.a}`]);
  const caseId = String(reviewCase.rows[0]?.case_id);
  await tx.query(INSERT_STATE, [TENANTS.a, caseId]);

  await tx.query(INSERT_STAGING_LINE, [
    TENANTS.a,
    9995,
    `ORD-${TENANTS.a}-9995`,
    `integrity-${TENANTS.a}-9995@example.test`,
  ]);
  const source = await tx.query(INSERT_SOURCE, [TENANTS.a, 9995, `candidate ${TENANTS.a} 9995`]);
  const sourceId = String(source.rows[0]?.source_id);
  await tx.query(INSERT_CASE_SOURCE, [TENANTS.a, caseId, sourceId]);

  if (extraCaseSource) {
    await tx.query(INSERT_STAGING_LINE, [
      TENANTS.a,
      9996,
      `ORD-${TENANTS.a}-9996`,
      `integrity-${TENANTS.a}-9996@example.test`,
    ]);
    const extra = await tx.query(INSERT_SOURCE, [
      TENANTS.a,
      9996,
      `candidate ${TENANTS.a} 9996`,
    ]);
    await tx.query(INSERT_CASE_SOURCE, [
      TENANTS.a,
      caseId,
      String(extra.rows[0]?.source_id),
    ]);
  }

  await tx.query(INSERT_RESERVATION, [TENANTS.a, KEY, REQUEST_HASH]);
  const decision = await tx.query(INSERT_DECISION, [TENANTS.a, caseId, KEY]);
  const decisionId = String(decision.rows[0]?.decision_id);

  await tx.query(INSERT_DECISION_CASE, [TENANTS.a, decisionId, caseId]);
  await tx.query(INSERT_DECISION_SOURCE, [TENANTS.a, decisionId, sourceId]);

  return { caseId, sourceId, decisionId };
}

async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("decision integrity as step07_rls_test", () => {
  it("accepts a decision that covers every case source", async () => {
    await run(async (tx) => {
      await seedDecisionGraph(tx);
      await tx.query(FORCE_INTEGRITY);
    });
  });

  it("rejects a decision that leaves a case source uncovered", async () => {
    await run(async (tx) => {
      await seedDecisionGraph(tx, true);

      await expect(
        withSavepoint(tx, "force_integrity", () => tx.query(FORCE_INTEGRITY)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("does not cover every case source"),
      });
    });
  });
});
