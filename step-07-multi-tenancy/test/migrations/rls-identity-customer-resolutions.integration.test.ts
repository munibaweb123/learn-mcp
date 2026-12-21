import { describe, expect, it } from "vitest";
import {
  setTenantContext,
  shouldRunRlsSuite,
  withRlsTestClient,
  withRlsTransaction,
} from "../helpers/rls-test-database";
import type { RlsQuery } from "../helpers/rls-test-database";
import { runIsolationMatrix } from "../helpers/rls-isolation";
import type { IsolationAdapter, TenantPair } from "../helpers/rls-isolation";

/**
 * RLS proof for identity.customer_resolutions as step07_rls_test.
 *
 * The table has no immediate trigger, so the shared isolation matrix applies:
 * SELECT isolation, foreign INSERT rejected by RLS WITH CHECK (42501), own
 * UPDATE/DELETE succeed, foreign rows are hidden, and an org change is
 * rejected by RLS WITH CHECK.
 *
 * Parent fixtures per tenant, in order: staging.sales_lines ->
 * identity.identity_sources -> identity.customers -> identity.review_cases ->
 * identity.idempotency_keys (confirm_same, in_progress) ->
 * identity.review_decisions (confirm_same, target customer) ->
 * identity.review_decision_sources (same source and target) ->
 * identity.customer_resolutions.
 *
 * No deferred constraint is forced: every case runs in one transaction that
 * is always rolled back, so the not-superseded trigger, the tenant-context
 * guard and the deferred customer foreign key are NOT covered here.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-resolutions-a", b: "rls-resolutions-b" };

// Shared staging line id: the primary keys include org_id.
const LINE_ID = 9701;

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const REQUEST_HASH = "c".repeat(64);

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

type Parents = {
  sources: Map<string, string>;
  customers: Map<string, string>;
  decisions: Map<string, string>;
};

function keyFor(orgId: string): string {
  return orgId === TENANTS.a ? KEY_A : KEY_B;
}

/** One complete parent chain per tenant. */
async function seedParents(tx: RlsQuery): Promise<Parents> {
  const sources = new Map<string, string>();
  const customers = new Map<string, string>();
  const decisions = new Map<string, string>();

  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);

    await tx.query(INSERT_STAGING_LINE, [
      orgId,
      LINE_ID,
      `ORD-${orgId}-${LINE_ID}`,
      `resolutions-${orgId}@example.test`,
    ]);

    const source = await tx.query(INSERT_IDENTITY_SOURCE, [
      orgId,
      LINE_ID,
      `candidate ${orgId}`,
    ]);
    sources.set(orgId, String(source.rows[0]?.source_id));

    const customer = await tx.query(INSERT_CUSTOMER, [orgId]);
    const customerId = String(customer.rows[0]?.customer_id);
    customers.set(orgId, customerId);

    const reviewCase = await tx.query(INSERT_CASE, [orgId, `case ${orgId}`]);
    const caseId = String(reviewCase.rows[0]?.case_id);

    await tx.query(INSERT_RESERVATION, [orgId, keyFor(orgId), REQUEST_HASH]);

    const decision = await tx.query(INSERT_DECISION, [
      orgId,
      caseId,
      customerId,
      keyFor(orgId),
    ]);
    const decisionId = String(decision.rows[0]?.decision_id);
    decisions.set(orgId, decisionId);

    await tx.query(INSERT_DECISION_SOURCE, [
      orgId,
      decisionId,
      sources.get(orgId),
      customerId,
    ]);
  }

  return { sources, customers, decisions };
}

function resolutionAdapter(parents: Parents): IsolationAdapter {
  return {
    label: "identity.customer_resolutions",
    insert: async (tx, orgId) => {
      await tx.query(INSERT_RESOLUTION, [
        orgId,
        parents.sources.get(orgId),
        parents.customers.get(orgId),
        parents.decisions.get(orgId),
      ]);
    },
    count: async (tx, orgId) => {
      const result = await tx.query(
        "SELECT count(*)::int AS n FROM identity.customer_resolutions WHERE org_id = $1",
        [orgId],
      );
      return Number(result.rows[0]?.n);
    },
    update: async (tx, orgId) =>
      (
        await tx.query(
          `UPDATE identity.customer_resolutions
           SET resolved_at = now()
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
    moveOrg: async (tx, from, to) =>
      (
        await tx.query(
          `UPDATE identity.customer_resolutions
           SET org_id = $2
           WHERE org_id = $1
           RETURNING 1`,
          [from, to],
        )
      ).rows.length,
    remove: async (tx, orgId) =>
      (
        await tx.query(
          `DELETE FROM identity.customer_resolutions
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
  };
}

describeRls("identity.customer_resolutions RLS as step07_rls_test", () => {
  it("isolates SELECT, INSERT, UPDATE and DELETE", async () => {
    await withRlsTestClient({}, async (client) => {
      if (client === null) return;

      await withRlsTransaction(client, async (tx) => {
        const parents = await seedParents(tx);
        await runIsolationMatrix(tx, resolutionAdapter(parents), TENANTS);
      });
    });
  });
});
