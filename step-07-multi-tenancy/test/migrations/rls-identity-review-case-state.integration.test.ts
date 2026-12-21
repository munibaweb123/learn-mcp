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
 * RLS proof for identity.review_case_state as step07_rls_test.
 *
 * The case state has no immediate trigger, so foreign INSERT, org change and
 * UPDATE isolation are decided by RLS (42501 or zero rows).
 *
 * This covers RLS isolation only. The deferred validators
 * (review_case_state_coverage, review_case_state_consistency,
 * review_partial_from_case_state, review_guard_from_case_state and
 * tenant_context_guard) are never forced and are NOT tested here: every case
 * runs in one transaction that is always rolled back. An own DELETE is
 * deliberately not tested, because it would succeed only for that reason.
 *
 * Fixtures use status 'pending', version 0 and a NULL effective decision, with
 * one valid identity.review_cases parent per tenant.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-state-a", b: "rls-state-b" };

const INSERT_CASE = `
  INSERT INTO identity.review_cases (org_id, candidate_key, candidate_key_version)
  VALUES ($1, $2, 'v1')
  RETURNING case_id
`;

const INSERT_STATE = `
  INSERT INTO identity.review_case_state (org_id, case_id)
  VALUES ($1, $2)
`;

const COUNT_STATES = `
  SELECT count(*)::int AS n FROM identity.review_case_state WHERE org_id = $1
`;

async function count(tx: RlsQuery, orgId: string): Promise<number> {
  const result = await tx.query(COUNT_STATES, [orgId]);
  return Number(result.rows[0]?.n);
}

async function insertCase(tx: RlsQuery, orgId: string): Promise<string> {
  const result = await tx.query(INSERT_CASE, [orgId, `candidate ${orgId}`]);
  return String(result.rows[0]?.case_id);
}

async function seedCases(tx: RlsQuery): Promise<Map<string, string>> {
  const cases = new Map<string, string>();
  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);
    cases.set(orgId, await insertCase(tx, orgId));
  }
  return cases;
}

async function seedStates(tx: RlsQuery, cases: Map<string, string>): Promise<void> {
  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);
    await tx.query(INSERT_STATE, [orgId, cases.get(orgId)]);
  }
}

/** One rollback-safe transaction. */
async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("identity.review_case_state RLS as step07_rls_test", () => {
  it("isolates SELECT by tenant context", async () => {
    await run(async (tx) => {
      const cases = await seedCases(tx);
      await seedStates(tx, cases);

      await setTenantContext(tx, TENANTS.a);
      expect(await count(tx, TENANTS.a)).toBe(1);
      expect(await count(tx, TENANTS.b)).toBe(0);

      await clearTenantContext(tx);
      expect(await count(tx, TENANTS.a)).toBe(0);
      expect(await count(tx, TENANTS.b)).toBe(0);
    });
  });

  it("accepts an own INSERT and rejects a foreign one with 42501", async () => {
    await run(async (tx) => {
      const cases = await seedCases(tx);
      await setTenantContext(tx, TENANTS.a);

      await tx.query(INSERT_STATE, [TENANTS.a, cases.get(TENANTS.a)]);
      expect(await count(tx, TENANTS.a)).toBe(1);

      await expect(
        withSavepoint(tx, "insert_foreign", () =>
          tx.query(INSERT_STATE, [TENANTS.b, cases.get(TENANTS.b)]),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("updates an own row, hides a foreign one and rejects an org change with 42501", async () => {
    await run(async (tx) => {
      const cases = await seedCases(tx);
      await seedStates(tx, cases);
      await setTenantContext(tx, TENANTS.a);

      const update = (orgId: string) =>
        tx.query(
          `UPDATE identity.review_case_state
           SET version = version + 1
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        );

      expect((await update(TENANTS.a)).rows.length).toBe(1);
      expect((await update(TENANTS.b)).rows.length).toBe(0);

      // No immediate trigger on this table, so RLS WITH CHECK rejects it.
      await expect(
        withSavepoint(tx, "move_org", () =>
          tx.query(
            `UPDATE identity.review_case_state
             SET org_id = $2
             WHERE org_id = $1
             RETURNING 1`,
            [TENANTS.a, TENANTS.b],
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("hides a foreign row from DELETE", async () => {
    await run(async (tx) => {
      const cases = await seedCases(tx);
      await seedStates(tx, cases);
      await setTenantContext(tx, TENANTS.a);

      const remove = (orgId: string) =>
        tx.query("DELETE FROM identity.review_case_state WHERE org_id = $1 RETURNING 1", [
          orgId,
        ]);

      expect((await remove(TENANTS.b)).rows.length).toBe(0);
    });
  });
});
