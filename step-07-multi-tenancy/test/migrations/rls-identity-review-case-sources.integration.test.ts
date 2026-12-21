import { describe, expect, it } from "vitest";
import {
  setTenantContext,
  shouldRunRlsSuite,
  withRlsTestClient,
  withRlsTransaction,
  withSavepoint,
} from "../helpers/rls-test-database";
import type { RlsQuery } from "../helpers/rls-test-database";
import { clearTenantContext } from "../helpers/rls-isolation";
import type { TenantPair } from "../helpers/rls-isolation";

/**
 * Bespoke RLS proof for identity.review_case_sources as step07_rls_test.
 *
 * This covers RLS isolation only. The deferred validators
 * (review_partial_from_case_sources, review_guard_from_case_sources and
 * tenant_context_guard) are never forced and are NOT tested here: every case
 * runs in one transaction that is always rolled back.
 *
 * Fixture chain per tenant: staging.sales_lines -> identity.identity_sources
 * -> identity.review_cases -> identity.review_case_state (open) -> this table.
 *
 * The foreign INSERT is rejected by the immediate BEFORE INSERT trigger, not
 * by RLS WITH CHECK: under tenant A the state lookup for tenant B is hidden by
 * RLS, so the trigger sees no open state and raises 23514. Own UPDATE/DELETE
 * and org changes are likewise rejected by the immediate append-only trigger
 * with 23514.
 *
 * A closed-state case is not tested: every closed status requires a non-NULL
 * effective_decision_id, which needs the decision graph outside this phase.
 * The missing-state case covers the same rejection path.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-case-sources-a", b: "rls-case-sources-b" };

// Shared across tenants on purpose: the primary keys include org_id.
const LINE_ID = 9501;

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

const COUNT_CASE_SOURCES = `
  SELECT count(*)::int AS n FROM identity.review_case_sources WHERE org_id = $1
`;

type Parents = {
  cases: Map<string, string>;
  sources: Map<string, string>;
};

async function count(tx: RlsQuery, orgId: string): Promise<number> {
  const result = await tx.query(COUNT_CASE_SOURCES, [orgId]);
  return Number(result.rows[0]?.n);
}

async function insertCaseSource(
  tx: RlsQuery,
  orgId: string,
  parents: Parents,
): Promise<void> {
  await tx.query(INSERT_CASE_SOURCE, [
    orgId,
    parents.cases.get(orgId),
    parents.sources.get(orgId),
  ]);
}

/**
 * One full parent chain per tenant. With `withState`, the case is open; without
 * it, the immediate trigger has no state row to find.
 */
async function seedParents(tx: RlsQuery, withState = true): Promise<Parents> {
  const cases = new Map<string, string>();
  const sources = new Map<string, string>();

  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);

    await tx.query(INSERT_STAGING_LINE, [
      orgId,
      LINE_ID,
      `ORD-${orgId}-${LINE_ID}`,
      `case-sources-${orgId}@example.test`,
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

    if (withState) await tx.query(INSERT_STATE, [orgId, caseId]);
  }

  return { cases, sources };
}

/** One rollback-safe transaction. */
async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("identity.review_case_sources RLS as step07_rls_test", () => {
  it("isolates SELECT by tenant context", async () => {
    await run(async (tx) => {
      const parents = await seedParents(tx);
      for (const orgId of [TENANTS.a, TENANTS.b]) {
        await setTenantContext(tx, orgId);
        await insertCaseSource(tx, orgId, parents);
      }

      await setTenantContext(tx, TENANTS.a);
      expect(await count(tx, TENANTS.a)).toBe(1);
      expect(await count(tx, TENANTS.b)).toBe(0);

      await clearTenantContext(tx);
      expect(await count(tx, TENANTS.a)).toBe(0);
      expect(await count(tx, TENANTS.b)).toBe(0);
    });
  });

  it("accepts an own INSERT with open state and rejects a foreign one with 23514", async () => {
    await run(async (tx) => {
      const parents = await seedParents(tx);
      await setTenantContext(tx, TENANTS.a);

      await insertCaseSource(tx, TENANTS.a, parents);
      expect(await count(tx, TENANTS.a)).toBe(1);

      // Immediate trigger rejection, not direct RLS rejection: under A the
      // B state row is hidden, so the trigger sees no open case.
      await expect(
        withSavepoint(tx, "insert_foreign", () => insertCaseSource(tx, TENANTS.b, parents)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("not open for new sources"),
      });
    });
  });

  it("rejects an own INSERT when the case has no state row", async () => {
    await run(async (tx) => {
      const parents = await seedParents(tx, false);
      await setTenantContext(tx, TENANTS.a);

      await expect(
        withSavepoint(tx, "insert_no_state", () => insertCaseSource(tx, TENANTS.a, parents)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("not open for new sources"),
      });
    });
  });

  it("rejects own UPDATE/DELETE and org changes, and hides foreign rows", async () => {
    await run(async (tx) => {
      const parents = await seedParents(tx);
      for (const orgId of [TENANTS.a, TENANTS.b]) {
        await setTenantContext(tx, orgId);
        await insertCaseSource(tx, orgId, parents);
      }
      await setTenantContext(tx, TENANTS.a);

      const update = (orgId: string) =>
        tx.query(
          `UPDATE identity.review_case_sources
           SET added_at = now()
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        );
      const move = () =>
        tx.query(
          `UPDATE identity.review_case_sources
           SET org_id = $2
           WHERE org_id = $1
           RETURNING 1`,
          [TENANTS.a, TENANTS.b],
        );
      const remove = (orgId: string) =>
        tx.query("DELETE FROM identity.review_case_sources WHERE org_id = $1 RETURNING 1", [
          orgId,
        ]);

      expect((await update(TENANTS.b)).rows.length).toBe(0);
      await expect(withSavepoint(tx, "update_own", () => update(TENANTS.a))).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("immutable history"),
      });

      await expect(withSavepoint(tx, "move_org", move)).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("immutable history"),
      });

      expect((await remove(TENANTS.b)).rows.length).toBe(0);
      await expect(withSavepoint(tx, "delete_own", () => remove(TENANTS.a))).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("immutable history"),
      });
    });
  });
});
