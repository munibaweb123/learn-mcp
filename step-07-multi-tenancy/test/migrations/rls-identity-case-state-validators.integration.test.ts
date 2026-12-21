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
 * Focused restricted-role proof for the case-state deferred validators
 * identity.review_partial_from_case_state and
 * identity.review_guard_from_case_state (0008 lines 767-770 and 851-854).
 *
 * Only the exact schema-qualified constraint is forced, one validator per
 * rolled-back transaction, and SET CONSTRAINTS ALL is never used. The nested
 * helpers identity.assert_partial_for_org(text) and
 * identity.assert_open_case_guard_for_org(text) need EXECUTE; without it the
 * force would fail with 42501, which is never treated as validator rejection.
 *
 * Valid cases use a pending case state with no projections. The invalid
 * partial case uses a decision that touches one case instead of two. The
 * invalid guard case uses an open case source with no guard row.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-state-v-a", b: "rls-state-v-b" };

const LINE_ID = 9971;
const KEY = "a".repeat(64);
const REQUEST_HASH = "c".repeat(64);

const FORCE_PARTIAL = "SET CONSTRAINTS identity.review_partial_from_case_state IMMEDIATE";
const FORCE_GUARD = "SET CONSTRAINTS identity.review_guard_from_case_state IMMEDIATE";

const INSERT_CASE = `
  INSERT INTO identity.review_cases (org_id, candidate_key, candidate_key_version)
  VALUES ($1, $2, 'v1')
  RETURNING case_id
`;

const INSERT_STATE = `
  INSERT INTO identity.review_case_state (org_id, case_id)
  VALUES ($1, $2)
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

const INSERT_STAGING_LINE = `
  INSERT INTO staging.sales_lines (
    org_id, line_id, order_id, order_date, customer_name, customer_email, customer_city,
    unit_price, quantity
  ) VALUES ($1, $2, $3, '2026-01-15', 'RLS Customer', $4, 'Lahore', 10, 1)
`;

const INSERT_IDENTITY_SOURCE = `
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

async function insertCase(tx: RlsQuery, orgId: string): Promise<string> {
  const result = await tx.query(INSERT_CASE, [orgId, `case ${orgId}`]);
  return String(result.rows[0]?.case_id);
}

async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("case-state deferred validators as step07_rls_test", () => {
  it("accepts a pending state when review_partial_from_case_state is forced", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      const caseId = await insertCase(tx, TENANTS.a);
      await tx.query(INSERT_STATE, [TENANTS.a, caseId]);

      await tx.query(FORCE_PARTIAL);
    });
  });

  it("accepts a pending state when review_guard_from_case_state is forced", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      const caseId = await insertCase(tx, TENANTS.a);
      await tx.query(INSERT_STATE, [TENANTS.a, caseId]);

      await tx.query(FORCE_GUARD);
    });
  });

  it("rejects a partial state whose decision touches one case", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      const caseId = await insertCase(tx, TENANTS.a);
      await tx.query(INSERT_STATE, [TENANTS.a, caseId]);

      await tx.query(INSERT_RESERVATION, [TENANTS.a, KEY, REQUEST_HASH]);
      const decision = await tx.query(INSERT_DECISION, [TENANTS.a, caseId, KEY]);
      const decisionId = String(decision.rows[0]?.decision_id);
      await tx.query(INSERT_DECISION_CASE, [TENANTS.a, decisionId, caseId]);

      await tx.query(
        `UPDATE identity.review_case_state
         SET status = 'partially_resolved', effective_decision_id = $3
         WHERE org_id = $1 AND case_id = $2`,
        [TENANTS.a, caseId, decisionId],
      );

      await expect(
        withSavepoint(tx, "force_partial", () => tx.query(FORCE_PARTIAL)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("must touch exactly two cases"),
      });
    });
  });

  it("rejects an open case source with no guard row", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);

      await tx.query(INSERT_STAGING_LINE, [
        TENANTS.a,
        LINE_ID,
        `ORD-${TENANTS.a}-${LINE_ID}`,
        `state-v-${TENANTS.a}@example.test`,
      ]);
      const source = await tx.query(INSERT_IDENTITY_SOURCE, [
        TENANTS.a,
        LINE_ID,
        `candidate ${TENANTS.a}`,
      ]);
      const caseId = await insertCase(tx, TENANTS.a);
      await tx.query(INSERT_STATE, [TENANTS.a, caseId]);
      await tx.query(INSERT_CASE_SOURCE, [
        TENANTS.a,
        caseId,
        String(source.rows[0]?.source_id),
      ]);

      await expect(
        withSavepoint(tx, "force_guard", () => tx.query(FORCE_GUARD)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("no matching guard"),
      });
    });
  });
});
