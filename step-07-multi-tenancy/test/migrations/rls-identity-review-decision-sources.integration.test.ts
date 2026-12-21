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
 * Bespoke RLS proof for identity.review_decision_sources as step07_rls_test.
 *
 * This covers RLS isolation only. The parent decision's deferred validators
 * (reservation-success, supersession, decision integrity, distinct partitions,
 * partial confirmation) and any tenant-context guard on other tables are never
 * forced and are NOT covered here: every case runs in one transaction that is
 * always rolled back.
 *
 * Fixture per tenant: a review case, an in_progress idempotency reservation
 * (operation 'no_merge'), a no_merge decision, a staging line and its customer
 * identity source, then the decision source.
 *
 * The foreign INSERT is rejected by the immediate reservation trigger, NOT by
 * RLS WITH CHECK: under tenant A the parent decision and reservation rows of
 * tenant B are hidden, so the trigger sees no reservation and raises 23514.
 * Own UPDATE/DELETE and org changes are rejected by the immediate append-only
 * trigger with 23514.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-dec-sources-a", b: "rls-dec-sources-b" };

// Shared across tenants on purpose: the primary keys include org_id.
const LINE_ID = 9601;

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const REQUEST_HASH = "c".repeat(64);
const OPERATION = "no_merge";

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
    org_id, case_id, decision_type, idempotency_key_digest, expected_version,
    reason, decided_by, role_snapshot, auth_checked_at
  ) VALUES ($1, $2, 'no_merge', $3, 0, 'RLS test reason', 'rls-user', 'owner', now())
  RETURNING decision_id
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

const INSERT_DECISION_SOURCE = `
  INSERT INTO identity.review_decision_sources (
    org_id, decision_id, decision_type, source_id
  ) VALUES ($1, $2, 'no_merge', $3)
`;

const COUNT_DECISION_SOURCES = `
  SELECT count(*)::int AS n FROM identity.review_decision_sources WHERE org_id = $1
`;

type Parents = { decisionId: string; sourceId: string };

async function count(tx: RlsQuery, orgId: string): Promise<number> {
  const result = await tx.query(COUNT_DECISION_SOURCES, [orgId]);
  return Number(result.rows[0]?.n);
}

/** Full parent chain for one tenant; returns the decision and source ids. */
async function seedParents(tx: RlsQuery, orgId: string, keyDigest: string): Promise<Parents> {
  await setTenantContext(tx, orgId);

  const reviewCase = await tx.query(INSERT_CASE, [orgId, `case ${orgId}`]);
  const caseId = String(reviewCase.rows[0]?.case_id);

  await tx.query(INSERT_RESERVATION, [orgId, keyDigest, REQUEST_HASH]);

  const decision = await tx.query(INSERT_DECISION, [orgId, caseId, keyDigest]);
  const decisionId = String(decision.rows[0]?.decision_id);

  await tx.query(INSERT_STAGING_LINE, [
    orgId,
    LINE_ID,
    `ORD-${orgId}-${LINE_ID}`,
    `dec-sources-${orgId}@example.test`,
  ]);
  const source = await tx.query(INSERT_IDENTITY_SOURCE, [
    orgId,
    LINE_ID,
    `candidate ${orgId}`,
  ]);

  return { decisionId, sourceId: String(source.rows[0]?.source_id) };
}

async function insertDecisionSource(
  tx: RlsQuery,
  orgId: string,
  parents: Parents,
): Promise<void> {
  await tx.query(INSERT_DECISION_SOURCE, [orgId, parents.decisionId, parents.sourceId]);
}

/** One decision source per tenant, with its full parent chain. */
async function seedDecisionSources(tx: RlsQuery): Promise<void> {
  for (const [orgId, keyDigest] of [
    [TENANTS.a, KEY_A],
    [TENANTS.b, KEY_B],
  ] as const) {
    const parents = await seedParents(tx, orgId, keyDigest);
    await insertDecisionSource(tx, orgId, parents);
  }
}

/** One rollback-safe transaction. */
async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("identity.review_decision_sources RLS as step07_rls_test", () => {
  it("isolates SELECT by tenant context", async () => {
    await run(async (tx) => {
      await seedDecisionSources(tx);

      await setTenantContext(tx, TENANTS.a);
      expect(await count(tx, TENANTS.a)).toBe(1);
      expect(await count(tx, TENANTS.b)).toBe(0);

      await clearTenantContext(tx);
      expect(await count(tx, TENANTS.a)).toBe(0);
      expect(await count(tx, TENANTS.b)).toBe(0);
    });
  });

  it("accepts an own INSERT and rejects a foreign one with 23514", async () => {
    await run(async (tx) => {
      const parentsA = await seedParents(tx, TENANTS.a, KEY_A);
      await insertDecisionSource(tx, TENANTS.a, parentsA);
      expect(await count(tx, TENANTS.a)).toBe(1);

      const parentsB = await seedParents(tx, TENANTS.b, KEY_B);
      await setTenantContext(tx, TENANTS.a);

      // Immediate trigger rejection, not direct RLS rejection: under A the
      // B decision and reservation rows are hidden, so no reservation is seen.
      await expect(
        withSavepoint(tx, "insert_foreign", () =>
          insertDecisionSource(tx, TENANTS.b, parentsB),
        ),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("reservation is in progress"),
      });
    });
  });

  it("rejects own UPDATE/DELETE and org changes, and hides foreign rows", async () => {
    await run(async (tx) => {
      await seedDecisionSources(tx);
      await setTenantContext(tx, TENANTS.a);

      const update = (orgId: string) =>
        tx.query(
          `UPDATE identity.review_decision_sources
           SET target_customer_id = NULL
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        );
      const move = () =>
        tx.query(
          `UPDATE identity.review_decision_sources
           SET org_id = $2
           WHERE org_id = $1
           RETURNING 1`,
          [TENANTS.a, TENANTS.b],
        );
      const remove = (orgId: string) =>
        tx.query("DELETE FROM identity.review_decision_sources WHERE org_id = $1 RETURNING 1", [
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
