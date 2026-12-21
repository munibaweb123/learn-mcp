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
 * Focused restricted-role proof for identity.customer_resolutions_not_superseded
 * (0008 lines 294-298, function 276-292).
 *
 * Two scenarios in separate rolled-back transactions:
 * - no decision supersedes D1: forcing the validator passes;
 * - D2 supersedes D1: forcing it raises 23514.
 *
 * Only that exact schema-qualified constraint is forced; the supersession
 * projection and every other deferred validator stay deferred, and
 * SET CONSTRAINTS ALL is never used. The function is self-contained, so the
 * four-function EXECUTE allowlist is sufficient.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-resolution-superseded-a", b: "rls-resolution-superseded-b" };

const LINE_ID = 9701;
const KEY_ONE = "a".repeat(64);
const KEY_TWO = "b".repeat(64);
const REQUEST_HASH = "c".repeat(64);

const FORCE_NOT_SUPERSEDED =
  "SET CONSTRAINTS identity.customer_resolutions_not_superseded IMMEDIATE";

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
  VALUES ($1, $2, $3, $4)
`;

const INSERT_DECISION = `
  INSERT INTO identity.review_decisions (
    org_id, case_id, decision_type, target_customer_id, idempotency_key_digest,
    supersedes_decision_id, expected_version, reason, decided_by, role_snapshot,
    auth_checked_at
  ) VALUES ($1, $2, $3, $4, $5, $6, 0, 'RLS test reason', 'rls-user', 'owner', now())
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

type Parents = {
  sourceId: string;
  customerId: string;
  decisionId: string;
  caseId: string;
};

/** One complete D1 parent chain, as in the 5F.197 fixture. */
async function seedParents(tx: RlsQuery, orgId: string): Promise<Parents> {
  await setTenantContext(tx, orgId);

  await tx.query(INSERT_STAGING_LINE, [
    orgId,
    LINE_ID,
    `ORD-${orgId}-${LINE_ID}`,
    `resolution-superseded-${orgId}@example.test`,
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

  await tx.query(INSERT_RESERVATION, [orgId, KEY_ONE, REQUEST_HASH, "confirm_same"]);
  const decision = await tx.query(INSERT_DECISION, [
    orgId,
    caseId,
    "confirm_same",
    customerId,
    KEY_ONE,
    null,
  ]);
  const decisionId = String(decision.rows[0]?.decision_id);

  await tx.query(INSERT_DECISION_SOURCE, [orgId, decisionId, sourceId, customerId]);

  return { sourceId, customerId, decisionId, caseId };
}

async function insertResolution(tx: RlsQuery, orgId: string, parents: Parents): Promise<void> {
  await tx.query(INSERT_RESOLUTION, [
    orgId,
    parents.sourceId,
    parents.customerId,
    parents.decisionId,
  ]);
}

/** D2 supersedes D1, with its own valid reservation and case. */
async function insertSupersedingDecision(
  tx: RlsQuery,
  orgId: string,
  parents: Parents,
): Promise<void> {
  await tx.query(INSERT_RESERVATION, [orgId, KEY_TWO, REQUEST_HASH, "no_merge"]);
  await tx.query(INSERT_DECISION, [
    orgId,
    parents.caseId,
    "no_merge",
    null,
    KEY_TWO,
    parents.decisionId,
  ]);
}

async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("customer resolution supersession as step07_rls_test", () => {
  it("accepts a resolution whose decision is not superseded", async () => {
    await run(async (tx) => {
      const parents = await seedParents(tx, TENANTS.a);
      await insertResolution(tx, TENANTS.a, parents);

      await tx.query(FORCE_NOT_SUPERSEDED);
    });
  });

  it("rejects a resolution whose decision is superseded", async () => {
    await run(async (tx) => {
      const parents = await seedParents(tx, TENANTS.a);
      await insertResolution(tx, TENANTS.a, parents);
      await insertSupersedingDecision(tx, TENANTS.a, parents);

      await expect(
        withSavepoint(tx, "force_not_superseded", () => tx.query(FORCE_NOT_SUPERSEDED)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("customer resolution references a superseded decision"),
      });
    });
  });
});
