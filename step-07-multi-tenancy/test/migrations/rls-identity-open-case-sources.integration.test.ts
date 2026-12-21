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
 * RLS proof for identity.review_open_case_sources as step07_rls_test.
 *
 * The table has no immediate trigger, so the shared isolation matrix applies:
 * SELECT isolation, foreign INSERT rejected by RLS WITH CHECK (42501), own
 * UPDATE succeeds, foreign rows are hidden, and an org change is rejected by
 * RLS WITH CHECK.
 *
 * The own DELETE asserted by the matrix succeeds ONLY inside this rolled-back
 * transaction: committed DELETE behaviour is NOT proven, because the deferred
 * validators are never forced.
 *
 * Fixtures per tenant, in order: staging.sales_lines ->
 * identity.identity_sources -> identity.review_cases ->
 * identity.review_case_state (open) -> identity.review_case_sources ->
 * identity.review_open_case_sources.
 *
 * No deferred constraint is forced: every case runs in one transaction that
 * is always rolled back, so review_partial_from_guard,
 * review_guard_from_guard and tenant_context_guard are NOT covered here.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-open-guard-a", b: "rls-open-guard-b" };

// Shared staging line id: the primary keys include org_id.
const LINE_ID = 9801;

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

const INSERT_CASE = `
  INSERT INTO identity.review_cases (org_id, candidate_key, candidate_key_version)
  VALUES ($1, $2, 'v1')
  RETURNING case_id
`;

const INSERT_STATE = `
  INSERT INTO identity.review_case_state (org_id, case_id)
  VALUES ($1, $2)
`;

const INSERT_CASE_SOURCE = `
  INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
  VALUES ($1, $2, $3)
`;

const INSERT_GUARD = `
  INSERT INTO identity.review_open_case_sources (org_id, source_id, case_id)
  VALUES ($1, $2, $3)
`;

type Parents = { sources: Map<string, string>; cases: Map<string, string> };

/** One open case with one proposed source per tenant. */
async function seedParents(tx: RlsQuery): Promise<Parents> {
  const sources = new Map<string, string>();
  const cases = new Map<string, string>();

  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);

    await tx.query(INSERT_STAGING_LINE, [
      orgId,
      LINE_ID,
      `ORD-${orgId}-${LINE_ID}`,
      `open-guard-${orgId}@example.test`,
    ]);

    const source = await tx.query(INSERT_IDENTITY_SOURCE, [
      orgId,
      LINE_ID,
      `candidate ${orgId}`,
    ]);
    sources.set(orgId, String(source.rows[0]?.source_id));

    const reviewCase = await tx.query(INSERT_CASE, [orgId, `case ${orgId}`]);
    const caseId = String(reviewCase.rows[0]?.case_id);
    cases.set(orgId, caseId);

    await tx.query(INSERT_STATE, [orgId, caseId]);
    await tx.query(INSERT_CASE_SOURCE, [orgId, caseId, sources.get(orgId)]);
  }

  return { sources, cases };
}

function guardAdapter(parents: Parents): IsolationAdapter {
  return {
    label: "identity.review_open_case_sources",
    insert: async (tx, orgId) => {
      await tx.query(INSERT_GUARD, [
        orgId,
        parents.sources.get(orgId),
        parents.cases.get(orgId),
      ]);
    },
    count: async (tx, orgId) => {
      const result = await tx.query(
        "SELECT count(*)::int AS n FROM identity.review_open_case_sources WHERE org_id = $1",
        [orgId],
      );
      return Number(result.rows[0]?.n);
    },
    update: async (tx, orgId) =>
      (
        await tx.query(
          `UPDATE identity.review_open_case_sources
           SET created_at = now()
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
    moveOrg: async (tx, from, to) =>
      (
        await tx.query(
          `UPDATE identity.review_open_case_sources
           SET org_id = $2
           WHERE org_id = $1
           RETURNING 1`,
          [from, to],
        )
      ).rows.length,
    remove: async (tx, orgId) =>
      (
        await tx.query(
          `DELETE FROM identity.review_open_case_sources
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
  };
}

describeRls("identity.review_open_case_sources RLS as step07_rls_test", () => {
  it("isolates SELECT, INSERT, UPDATE and DELETE", async () => {
    await withRlsTestClient({}, async (client) => {
      if (client === null) return;

      await withRlsTransaction(client, async (tx) => {
        const parents = await seedParents(tx);
        await runIsolationMatrix(tx, guardAdapter(parents), TENANTS);
      });
    });
  });
});
