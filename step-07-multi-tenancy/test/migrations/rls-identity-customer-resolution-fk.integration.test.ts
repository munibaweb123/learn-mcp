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
 * Focused restricted-role proof for the deferred foreign key
 * identity.customer_resolutions_active_customer_fk (0007 lines 131-134).
 *
 * The child's customer_status is fixed to 'active' by a CHECK, so the parent
 * customer must be active when the constraint is checked. Two scenarios run in
 * separate rolled-back transactions:
 * - active customer: forcing the FK succeeds;
 * - retired customer: forcing the FK raises 23503.
 *
 * Only that exact schema-qualified constraint is forced; SET CONSTRAINTS ALL
 * is never used. A deferred FK is a constraint, not a function, so the
 * four-function EXECUTE allowlist is unaffected.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-resolution-fk-a", b: "rls-resolution-fk-b" };

const LINE_ID = 9701;
const KEY = "a".repeat(64);
const REQUEST_HASH = "c".repeat(64);

const FORCE_CUSTOMER_FK =
  "SET CONSTRAINTS identity.customer_resolutions_active_customer_fk IMMEDIATE";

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

const INSERT_CASE = `
  INSERT INTO identity.review_cases (org_id, candidate_key, candidate_key_version)
  VALUES ($1, $2, 'v1')
  RETURNING case_id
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

const INSERT_DECISION_SOURCE = `
  INSERT INTO identity.review_decision_sources (
    org_id, decision_id, decision_type, source_id, target_customer_id
  ) VALUES ($1, $2, 'confirm_same', $3, $4)
`;

const INSERT_RESOLUTION = `
  INSERT INTO identity.customer_resolutions (org_id, source_id, customer_id, decision_id)
  VALUES ($1, $2, $3, $4)
`;

type Parents = { sourceId: string; customerId: string; decisionId: string };

/** One complete parent chain per tenant, as in the 5F.123 fixture. */
async function seedParents(tx: RlsQuery, orgId: string): Promise<Parents> {
  await setTenantContext(tx, orgId);

  await tx.query(INSERT_STAGING_LINE, [
    orgId,
    LINE_ID,
    `ORD-${orgId}-${LINE_ID}`,
    `resolution-fk-${orgId}@example.test`,
  ]);

  const source = await tx.query(INSERT_IDENTITY_SOURCE, [
    orgId,
    LINE_ID,
    `candidate ${orgId}`,
  ]);
  const sourceId = String(source.rows[0]?.source_id);

  const customer = await tx.query(INSERT_CUSTOMER, [orgId]);
  const customerId = String(customer.rows[0]?.customer_id);

  const reviewCase = await tx.query(INSERT_CASE, [orgId, `case ${orgId}`]);
  const caseId = String(reviewCase.rows[0]?.case_id);

  await tx.query(INSERT_RESERVATION, [orgId, KEY, REQUEST_HASH]);
  const decision = await tx.query(INSERT_DECISION, [orgId, caseId, customerId, KEY]);
  const decisionId = String(decision.rows[0]?.decision_id);

  await tx.query(INSERT_DECISION_SOURCE, [orgId, decisionId, sourceId, customerId]);

  return { sourceId, customerId, decisionId };
}

async function insertResolution(tx: RlsQuery, orgId: string, parents: Parents): Promise<void> {
  await tx.query(INSERT_RESOLUTION, [
    orgId,
    parents.sourceId,
    parents.customerId,
    parents.decisionId,
  ]);
}

async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("customer resolution customer FK as step07_rls_test", () => {
  it("accepts a resolution that references an active customer", async () => {
    await run(async (tx) => {
      const parents = await seedParents(tx, TENANTS.a);
      await insertResolution(tx, TENANTS.a, parents);

      await tx.query(FORCE_CUSTOMER_FK);
    });
  });

  it("rejects a resolution whose customer is retired", async () => {
    await run(async (tx) => {
      const parents = await seedParents(tx, TENANTS.a);
      await insertResolution(tx, TENANTS.a, parents);
      await tx.query("UPDATE identity.customers SET status = 'retired' WHERE org_id = $1", [
        TENANTS.a,
      ]);

      await expect(
        withSavepoint(tx, "force_customer_fk", () => tx.query(FORCE_CUSTOMER_FK)),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "customer_resolutions_active_customer_fk",
      });
    });
  });
});
