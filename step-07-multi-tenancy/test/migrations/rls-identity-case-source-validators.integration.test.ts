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
 * identity.review_guard_from_case_sources (0008 lines 846-859) and
 * identity.review_partial_from_case_sources (0008 lines 777-780).
 *
 * Only the exact schema-qualified constraint is forced, one scenario per
 * rolled-back transaction, and SET CONSTRAINTS ALL is never used. Both
 * validators call nested helpers already granted to the role
 * (identity.assert_open_case_guard_for_org(text) and
 * identity.assert_partial_for_org(text)), so no new grant is needed.
 *
 * The partial invalid fixture deliberately reaches the child-source set check:
 * the child case has a source the residual rows do not, so the helper raises
 * "partial child sources do not match its residual rows" before the later
 * coverage checks.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-case-source-v-a", b: "rls-case-source-v-b" };

const KEY = "a".repeat(64);
const REQUEST_HASH = "c".repeat(64);

const FORCE_GUARD = "SET CONSTRAINTS identity.review_guard_from_case_sources IMMEDIATE";
const FORCE_PARTIAL = "SET CONSTRAINTS identity.review_partial_from_case_sources IMMEDIATE";

const INSERT_CASE = `
  INSERT INTO identity.review_cases (org_id, candidate_key, candidate_key_version, parent_case_id)
  VALUES ($1, $2, 'v1', $3)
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

const INSERT_GUARD = `
  INSERT INTO identity.review_open_case_sources (org_id, source_id, case_id)
  VALUES ($1, $2, $3)
`;

const INSERT_CUSTOMER = `
  INSERT INTO identity.customers (org_id)
  VALUES ($1)
  RETURNING customer_id
`;

const INSERT_RESERVATION = `
  INSERT INTO identity.idempotency_keys (org_id, key_digest, request_hash, operation)
  VALUES ($1, $2, $3, 'confirm_same')
`;

const INSERT_DECISION = `
  INSERT INTO identity.review_decisions (
    org_id, case_id, decision_type, target_customer_id, idempotency_key_digest,
    expected_version, reason, decided_by, role_snapshot, auth_checked_at
  ) VALUES ($1, $2, 'confirm_same', $3, $4, 0, 'RLS test reason', 'rls-user', 'owner', now())
  RETURNING decision_id
`;

const INSERT_DECISION_CASE = `
  INSERT INTO identity.review_decision_cases (org_id, decision_id, case_id)
  VALUES ($1, $2, $3)
`;

const INSERT_DECISION_SOURCE = `
  INSERT INTO identity.review_decision_sources (
    org_id, decision_id, decision_type, source_id, target_customer_id
  ) VALUES ($1, $2, 'confirm_same', $3, $4)
`;

const INSERT_RESIDUAL = `
  INSERT INTO identity.review_decision_residuals (
    org_id, decision_id, source_id, child_case_id
  ) VALUES ($1, $2, $3, $4)
`;

async function insertCase(tx: RlsQuery, orgId: string, parent: string | null = null): Promise<string> {
  const result = await tx.query(INSERT_CASE, [orgId, `case ${orgId} ${parent ?? "root"}`, parent]);
  return String(result.rows[0]?.case_id);
}

async function insertSource(tx: RlsQuery, orgId: string, lineId: number): Promise<string> {
  await tx.query(INSERT_STAGING_LINE, [
    orgId,
    lineId,
    `ORD-${orgId}-${lineId}`,
    `case-source-${orgId}-${lineId}@example.test`,
  ]);
  const result = await tx.query(INSERT_SOURCE, [orgId, lineId, `candidate ${orgId} ${lineId}`]);
  return String(result.rows[0]?.source_id);
}

async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("case-source validators as step07_rls_test", () => {
  it("guard accepts an open case source with a matching guard row", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      const caseId = await insertCase(tx, TENANTS.a);
      await tx.query(INSERT_STATE, [TENANTS.a, caseId]);
      const sourceId = await insertSource(tx, TENANTS.a, 9981);
      await tx.query(INSERT_CASE_SOURCE, [TENANTS.a, caseId, sourceId]);
      await tx.query(INSERT_GUARD, [TENANTS.a, sourceId, caseId]);

      await tx.query(FORCE_GUARD);
    });
  });

  it("guard rejects an open case source with no guard row", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      const caseId = await insertCase(tx, TENANTS.a);
      await tx.query(INSERT_STATE, [TENANTS.a, caseId]);
      const sourceId = await insertSource(tx, TENANTS.a, 9981);
      await tx.query(INSERT_CASE_SOURCE, [TENANTS.a, caseId, sourceId]);

      await expect(
        withSavepoint(tx, "force_guard", () => tx.query(FORCE_GUARD)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("no matching guard"),
      });
    });
  });

  it("partial accepts a case source with no partial state", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      const caseId = await insertCase(tx, TENANTS.a);
      await tx.query(INSERT_STATE, [TENANTS.a, caseId]);
      const sourceId = await insertSource(tx, TENANTS.a, 9981);
      await tx.query(INSERT_CASE_SOURCE, [TENANTS.a, caseId, sourceId]);

      await tx.query(FORCE_PARTIAL);
    });
  });

  it("partial rejects child case sources that do not match its residual rows", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);

      const parent = await insertCase(tx, TENANTS.a);
      const child = await insertCase(tx, TENANTS.a, parent);
      await tx.query(INSERT_STATE, [TENANTS.a, parent]);
      await tx.query(INSERT_STATE, [TENANTS.a, child]);

      const sourceOne = await insertSource(tx, TENANTS.a, 9981);
      const sourceTwo = await insertSource(tx, TENANTS.a, 9982);
      const sourceThree = await insertSource(tx, TENANTS.a, 9983);

      await tx.query(INSERT_CASE_SOURCE, [TENANTS.a, parent, sourceOne]);
      await tx.query(INSERT_CASE_SOURCE, [TENANTS.a, child, sourceTwo]);
      // The extra child source is what the residual rows do not contain.
      await tx.query(INSERT_CASE_SOURCE, [TENANTS.a, child, sourceThree]);

      const customer = await tx.query(INSERT_CUSTOMER, [TENANTS.a]);
      const customerId = String(customer.rows[0]?.customer_id);

      await tx.query(INSERT_RESERVATION, [TENANTS.a, KEY, REQUEST_HASH]);
      const decision = await tx.query(INSERT_DECISION, [
        TENANTS.a,
        parent,
        customerId,
        KEY,
      ]);
      const decisionId = String(decision.rows[0]?.decision_id);

      await tx.query(INSERT_DECISION_CASE, [TENANTS.a, decisionId, parent]);
      await tx.query(INSERT_DECISION_CASE, [TENANTS.a, decisionId, child]);
      await tx.query(INSERT_DECISION_SOURCE, [
        TENANTS.a,
        decisionId,
        sourceOne,
        customerId,
      ]);
      await tx.query(INSERT_RESIDUAL, [
        TENANTS.a,
        decisionId,
        sourceTwo,
        child,
      ]);

      await tx.query(
        `UPDATE identity.review_case_state
         SET status = 'partially_resolved', effective_decision_id = $3
         WHERE org_id = $1 AND case_id = $2`,
        [TENANTS.a, parent, decisionId],
      );

      await expect(
        withSavepoint(tx, "force_partial", () => tx.query(FORCE_PARTIAL)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("partial child sources do not match its residual rows"),
      });
    });
  });
});
