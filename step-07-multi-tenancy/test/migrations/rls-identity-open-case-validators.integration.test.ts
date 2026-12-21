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
 * Focused restricted-role proof for identity.review_guard_from_guard
 * (0008 lines 846-849) and identity.review_partial_from_guard (0008 lines
 * 772-775).
 *
 * One scenario per rolled-back transaction, only the exact schema-qualified
 * constraint forced, and never SET CONSTRAINTS ALL. Both validators call
 * nested helpers already in the four-function EXECUTE allowlist
 * (identity.assert_open_case_guard_for_org(text) and
 * identity.assert_partial_for_org(text)), so no grant changes.
 *
 * The partial invalid fixture reaches the orphan-residual branch: a residual
 * row exists with neither a partially_resolved parent state nor a superseding
 * decision, and no partially_resolved state is created.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-open-validators-a", b: "rls-open-validators-b" };

const KEY = "a".repeat(64);
const REQUEST_HASH = "c".repeat(64);

const FORCE_GUARD = "SET CONSTRAINTS identity.review_guard_from_guard IMMEDIATE";
const FORCE_GUARD_SOURCES =
  "SET CONSTRAINTS identity.review_guard_from_case_sources IMMEDIATE";
const FORCE_PARTIAL = "SET CONSTRAINTS identity.review_partial_from_guard IMMEDIATE";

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
    `open-validator-${orgId}-${lineId}@example.test`,
  ]);
  const result = await tx.query(INSERT_SOURCE, [orgId, lineId, `candidate ${orgId} ${lineId}`]);
  return String(result.rows[0]?.source_id);
}

/**
 * Shared valid fixture: one open case, one case source and its matching guard
 * row. Both valid scenarios use it in separate transactions.
 */
async function seedOpenCaseWithGuard(tx: RlsQuery): Promise<void> {
  await setTenantContext(tx, TENANTS.a);
  const caseId = await insertCase(tx, TENANTS.a);
  await tx.query(INSERT_STATE, [TENANTS.a, caseId]);
  const sourceId = await insertSource(tx, TENANTS.a, 9991);
  await tx.query(INSERT_CASE_SOURCE, [TENANTS.a, caseId, sourceId]);
  await tx.query(INSERT_GUARD, [TENANTS.a, sourceId, caseId]);
}

async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("open-case validators as step07_rls_test", () => {
  it("guard accepts a matching open-case source and guard row", async () => {
    await run(async (tx) => {
      await seedOpenCaseWithGuard(tx);
      await tx.query(FORCE_GUARD);
    });
  });

  it("partial accepts the shared valid fixture", async () => {
    await run(async (tx) => {
      await seedOpenCaseWithGuard(tx);
      await tx.query(FORCE_PARTIAL);
    });
  });

  it("guard rejects an open-case source with no guard row", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      const caseId = await insertCase(tx, TENANTS.a);
      await tx.query(INSERT_STATE, [TENANTS.a, caseId]);
      const sourceId = await insertSource(tx, TENANTS.a, 9991);
      await tx.query(INSERT_CASE_SOURCE, [TENANTS.a, caseId, sourceId]);

      await expect(
        withSavepoint(tx, "force_guard", () => tx.query(FORCE_GUARD_SOURCES)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("no matching guard"),
      });
    });
  });

  it("partial rejects an orphan residual without a partial parent state", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);

      const parent = await insertCase(tx, TENANTS.a);
      const child = await insertCase(tx, TENANTS.a, parent);
      await tx.query(INSERT_STATE, [TENANTS.a, parent]);
      await tx.query(INSERT_STATE, [TENANTS.a, child]);

      const parentSource = await insertSource(tx, TENANTS.a, 9991);
      const childSource = await insertSource(tx, TENANTS.a, 9992);
      await tx.query(INSERT_CASE_SOURCE, [TENANTS.a, parent, parentSource]);
      await tx.query(INSERT_CASE_SOURCE, [TENANTS.a, child, childSource]);
      // A valid guard row queues the event this constraint will be forced on.
      await tx.query(INSERT_GUARD, [TENANTS.a, parentSource, parent]);

      await tx.query(INSERT_RESERVATION, [TENANTS.a, KEY, REQUEST_HASH]);
      const decision = await tx.query(INSERT_DECISION, [TENANTS.a, parent, KEY]);
      const decisionId = String(decision.rows[0]?.decision_id);
      await tx.query(INSERT_RESIDUAL, [TENANTS.a, decisionId, childSource, child]);

      await expect(
        withSavepoint(tx, "force_partial", () => tx.query(FORCE_PARTIAL)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("residual rows exist without a partial parent state"),
      });
    });
  });
});
