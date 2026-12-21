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
 * Bespoke RLS proof for identity.review_decision_residuals as step07_rls_test.
 *
 * The table is append-only, so the shared isolation matrix is not used: own
 * UPDATE/DELETE must be rejected with 23514 by the immediate trigger, while
 * foreign UPDATE/DELETE affect zero rows. SELECT and INSERT are tested for
 * tenant isolation.
 *
 * This covers RLS isolation only. The deferred review_partial_from_residuals
 * and tenant_context_guard validators are never forced and are NOT covered:
 * every case runs in one transaction that is always rolled back.
 *
 * Fixture per tenant, in order: staging.sales_lines ->
 * identity.identity_sources -> identity.review_cases (decision case) ->
 * identity.review_cases (child case) -> identity.review_case_state (child,
 * pending) -> identity.idempotency_keys -> identity.review_decisions ->
 * identity.review_case_sources -> identity.review_decision_residuals.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-residuals-a", b: "rls-residuals-b" };

// Shared staging line id: the primary keys include org_id.
const LINE_ID = 9901;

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

const INSERT_CASE_SOURCE = `
  INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
  VALUES ($1, $2, $3)
`;

const INSERT_RESIDUAL = `
  INSERT INTO identity.review_decision_residuals (
    org_id, decision_id, source_id, child_case_id
  ) VALUES ($1, $2, $3, $4)
`;

type Parents = {
  sources: Map<string, string>;
  decisions: Map<string, string>;
  childCases: Map<string, string>;
};

function keyFor(orgId: string): string {
  return orgId === TENANTS.a ? KEY_A : KEY_B;
}

/** One complete parent chain per tenant, without the residual itself. */
async function seedParents(tx: RlsQuery): Promise<Parents> {
  const sources = new Map<string, string>();
  const decisions = new Map<string, string>();
  const childCases = new Map<string, string>();

  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);

    await tx.query(INSERT_STAGING_LINE, [
      orgId,
      LINE_ID,
      `ORD-${orgId}-${LINE_ID}`,
      `residuals-${orgId}@example.test`,
    ]);

    const source = await tx.query(INSERT_IDENTITY_SOURCE, [
      orgId,
      LINE_ID,
      `candidate ${orgId}`,
    ]);
    sources.set(orgId, String(source.rows[0]?.source_id));

    const decisionCase = await tx.query(INSERT_CASE, [orgId, `decision case ${orgId}`]);
    const decisionCaseId = String(decisionCase.rows[0]?.case_id);

    const childCase = await tx.query(INSERT_CASE, [orgId, `child case ${orgId}`]);
    const childCaseId = String(childCase.rows[0]?.case_id);
    childCases.set(orgId, childCaseId);

    await tx.query(INSERT_STATE, [orgId, childCaseId]);
    await tx.query(INSERT_RESERVATION, [orgId, keyFor(orgId), REQUEST_HASH]);

    const decision = await tx.query(INSERT_DECISION, [
      orgId,
      decisionCaseId,
      keyFor(orgId),
    ]);
    decisions.set(orgId, String(decision.rows[0]?.decision_id));

    await tx.query(INSERT_CASE_SOURCE, [orgId, childCaseId, sources.get(orgId)]);
  }

  return { sources, decisions, childCases };
}

async function insertResidual(tx: RlsQuery, orgId: string, parents: Parents): Promise<void> {
  await tx.query(INSERT_RESIDUAL, [
    orgId,
    parents.decisions.get(orgId),
    parents.sources.get(orgId),
    parents.childCases.get(orgId),
  ]);
}

async function countResiduals(tx: RlsQuery, orgId: string): Promise<number> {
  const result = await tx.query(
    "SELECT count(*)::int AS n FROM identity.review_decision_residuals WHERE org_id = $1",
    [orgId],
  );
  return Number(result.rows[0]?.n);
}

/** One rollback-safe transaction. */
async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("identity.review_decision_residuals RLS as step07_rls_test", () => {
  it("isolates SELECT by tenant context", async () => {
    await run(async (tx) => {
      const parents = await seedParents(tx);
      for (const orgId of [TENANTS.a, TENANTS.b]) {
        await setTenantContext(tx, orgId);
        await insertResidual(tx, orgId, parents);
      }

      await setTenantContext(tx, TENANTS.a);
      expect(await countResiduals(tx, TENANTS.a)).toBe(1);
      expect(await countResiduals(tx, TENANTS.b)).toBe(0);

      await clearTenantContext(tx);
      expect(await countResiduals(tx, TENANTS.a)).toBe(0);
      expect(await countResiduals(tx, TENANTS.b)).toBe(0);
    });
  });

  it("accepts an own INSERT and rejects a foreign one with 42501", async () => {
    await run(async (tx) => {
      const parents = await seedParents(tx);
      await setTenantContext(tx, TENANTS.a);

      await insertResidual(tx, TENANTS.a, parents);
      expect(await countResiduals(tx, TENANTS.a)).toBe(1);

      // No immediate INSERT trigger: RLS WITH CHECK rejects this.
      await expect(
        withSavepoint(tx, "insert_foreign", () => insertResidual(tx, TENANTS.b, parents)),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("rejects own UPDATE/DELETE and org changes, and hides foreign rows", async () => {
    await run(async (tx) => {
      const parents = await seedParents(tx);
      for (const orgId of [TENANTS.a, TENANTS.b]) {
        await setTenantContext(tx, orgId);
        await insertResidual(tx, orgId, parents);
      }
      await setTenantContext(tx, TENANTS.a);

      const update = (orgId: string) =>
        tx.query(
          `UPDATE identity.review_decision_residuals
           SET source_id = source_id
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        );
      const move = () =>
        tx.query(
          `UPDATE identity.review_decision_residuals
           SET org_id = $2
           WHERE org_id = $1
           RETURNING 1`,
          [TENANTS.a, TENANTS.b],
        );
      const remove = (orgId: string) =>
        tx.query(
          "DELETE FROM identity.review_decision_residuals WHERE org_id = $1 RETURNING 1",
          [orgId],
        );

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
