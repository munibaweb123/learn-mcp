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
 * identity.review_decision_supersession_projection (0008 lines 270-274,
 * function 239-268), case-state path only.
 *
 * Only that exact schema-qualified constraint is forced, one scenario per
 * rolled-back transaction, and SET CONSTRAINTS ALL is never used. The other
 * decision validators (reservation success, integrity, distinct partitions,
 * partial confirmation, tenant context) stay deferred.
 *
 * Fixture: case P, two no_merge reservations, D1, then D2 superseding D1. The
 * invalid scenario also inserts a decision-case row for D1 and a case state
 * whose effective decision is still D1.
 *
 * The function is self-contained, so the existing four-function EXECUTE
 * allowlist is sufficient.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-supersession-a", b: "rls-supersession-b" };

const KEY_ONE = "a".repeat(64);
const KEY_TWO = "b".repeat(64);
const REQUEST_HASH = "c".repeat(64);

const FORCE_SUPERSESSION =
  "SET CONSTRAINTS identity.review_decision_supersession_projection IMMEDIATE";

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
    org_id, case_id, decision_type, idempotency_key_digest, supersedes_decision_id,
    expected_version, reason, decided_by, role_snapshot, auth_checked_at
  ) VALUES ($1, $2, 'no_merge', $3, $4, 0, 'RLS test reason', 'rls-user', 'owner', now())
  RETURNING decision_id
`;

const INSERT_DECISION_CASE = `
  INSERT INTO identity.review_decision_cases (org_id, decision_id, case_id)
  VALUES ($1, $2, $3)
`;

const INSERT_STATE = `
  INSERT INTO identity.review_case_state (org_id, case_id, status, effective_decision_id)
  VALUES ($1, $2, 'no_merge', $3)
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

const INSERT_CUSTOMER = `
  INSERT INTO identity.customers (org_id)
  VALUES ($1)
  RETURNING customer_id
`;

const INSERT_SAME_RESERVATION = `
  INSERT INTO identity.idempotency_keys (org_id, key_digest, request_hash, operation)
  VALUES ($1, $2, $3, 'confirm_same')
`;

const INSERT_SAME_DECISION = `
  INSERT INTO identity.review_decisions (
    org_id, case_id, decision_type, target_customer_id, idempotency_key_digest,
    expected_version, reason, decided_by, role_snapshot, auth_checked_at
  ) VALUES ($1, $2, 'confirm_same', $3, $4, 0, 'RLS test reason', 'rls-user', 'owner', now())
  RETURNING decision_id
`;

const INSERT_DECISION_SOURCE = `
  INSERT INTO identity.review_decision_sources (
    org_id, decision_id, decision_type, source_id, target_customer_id
  ) VALUES ($1, $2, 'confirm_same', $3, $4)
`;

const INSERT_RESOLUTION = `
  INSERT INTO identity.customer_resolutions (org_id, source_id, customer_id, decision_id)
  VALUES ($1, $2, $3, $4)
`;

/**
 * Case P, D1, and D2 superseding D1. With `stateReferencesFirst`, a case state
 * still points at D1.
 */
async function seedSupersession(tx: RlsQuery, stateReferencesFirst: boolean): Promise<void> {
  await setTenantContext(tx, TENANTS.a);

  const reviewCase = await tx.query(INSERT_CASE, [TENANTS.a, `case ${TENANTS.a}`]);
  const caseId = String(reviewCase.rows[0]?.case_id);

  await tx.query(INSERT_RESERVATION, [TENANTS.a, KEY_ONE, REQUEST_HASH]);
  const first = await tx.query(INSERT_DECISION, [TENANTS.a, caseId, KEY_ONE, null]);
  const firstId = String(first.rows[0]?.decision_id);

  await tx.query(INSERT_RESERVATION, [TENANTS.a, KEY_TWO, REQUEST_HASH]);
  await tx.query(INSERT_DECISION, [TENANTS.a, caseId, KEY_TWO, firstId]);

  if (stateReferencesFirst) {
    await tx.query(INSERT_DECISION_CASE, [TENANTS.a, firstId, caseId]);
    await tx.query(INSERT_STATE, [TENANTS.a, caseId, firstId]);
  }
}

/**
 * D1 is a valid confirm_same decision with a customer resolution referencing
 * it, and D2 supersedes D1. No case state references D1, so only the
 * customer-resolution path can fire.
 */
async function seedResolutionSupersession(tx: RlsQuery): Promise<void> {
  await setTenantContext(tx, TENANTS.a);

  const reviewCase = await tx.query(INSERT_CASE, [TENANTS.a, `case ${TENANTS.a}`]);
  const caseId = String(reviewCase.rows[0]?.case_id);

  await tx.query(INSERT_STAGING_LINE, [
    TENANTS.a,
    9702,
    `ORD-${TENANTS.a}-9702`,
    `supersession-${TENANTS.a}@example.test`,
  ]);
  const source = await tx.query(INSERT_IDENTITY_SOURCE, [
    TENANTS.a,
    9702,
    `candidate ${TENANTS.a}`,
  ]);
  const sourceId = String(source.rows[0]?.source_id);

  const customer = await tx.query(INSERT_CUSTOMER, [TENANTS.a]);
  const customerId = String(customer.rows[0]?.customer_id);

  await tx.query(INSERT_SAME_RESERVATION, [TENANTS.a, KEY_ONE, REQUEST_HASH]);
  const first = await tx.query(INSERT_SAME_DECISION, [
    TENANTS.a,
    caseId,
    customerId,
    KEY_ONE,
  ]);
  const firstId = String(first.rows[0]?.decision_id);

  await tx.query(INSERT_DECISION_SOURCE, [TENANTS.a, firstId, sourceId, customerId]);
  await tx.query(INSERT_RESOLUTION, [TENANTS.a, sourceId, customerId, firstId]);

  await tx.query(INSERT_RESERVATION, [TENANTS.a, KEY_TWO, REQUEST_HASH]);
  await tx.query(INSERT_DECISION, [TENANTS.a, caseId, KEY_TWO, firstId]);
}

async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("supersession projection as step07_rls_test", () => {
  it("accepts a superseding decision when no case state references the old one", async () => {
    await run(async (tx) => {
      await seedSupersession(tx, false);
      await tx.query(FORCE_SUPERSESSION);
    });
  });

  it("rejects a superseding decision while a case state still references the old one", async () => {
    await run(async (tx) => {
      await seedSupersession(tx, true);

      await expect(
        withSavepoint(tx, "force_supersession", () => tx.query(FORCE_SUPERSESSION)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("case state still references superseded decision"),
      });
    });
  });

  it("rejects a superseding decision while a customer resolution references the old one", async () => {
    await run(async (tx) => {
      await seedResolutionSupersession(tx);

      await expect(
        withSavepoint(tx, "force_supersession", () => tx.query(FORCE_SUPERSESSION)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining(
          "customer resolution still references superseded decision",
        ),
      });
    });
  });
});
