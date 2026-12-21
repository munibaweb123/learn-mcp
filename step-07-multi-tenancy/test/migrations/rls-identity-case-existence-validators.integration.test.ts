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
 * Focused restricted-role proof for the case existence validators
 * identity.review_cases_have_state (0008 lines 148-152) and
 * identity.review_case_state_coverage (0008 lines 154-158), both backed by
 * identity.assert_case_state_coverage() (0008 lines 91-145).
 *
 * Only the exact schema-qualified constraint is forced, one validator per
 * rolled-back transaction, and SET CONSTRAINTS ALL is never used. The function
 * is self-contained (no nested helper), so no function EXECUTE is needed:
 * trigger firing does not check EXECUTE on the trigger function.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-case-exist-a", b: "rls-case-exist-b" };

const FORCE_HAVE_STATE = "SET CONSTRAINTS identity.review_cases_have_state IMMEDIATE";
const FORCE_COVERAGE = "SET CONSTRAINTS identity.review_case_state_coverage IMMEDIATE";

const INSERT_CASE = `
  INSERT INTO identity.review_cases (org_id, candidate_key, candidate_key_version)
  VALUES ($1, $2, 'v1')
  RETURNING case_id
`;

const INSERT_STATE = `
  INSERT INTO identity.review_case_state (org_id, case_id)
  VALUES ($1, $2)
`;

async function insertCase(tx: RlsQuery, orgId: string): Promise<string> {
  const result = await tx.query(INSERT_CASE, [orgId, `case ${orgId}`]);
  return String(result.rows[0]?.case_id);
}

async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("case existence validators as step07_rls_test", () => {
  it("rejects a case with no state row when review_cases_have_state is forced", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      await insertCase(tx, TENANTS.a);

      await expect(
        withSavepoint(tx, "force_have_state", () => tx.query(FORCE_HAVE_STATE)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("must have exactly one state row"),
      });
    });
  });

  it("accepts a case with one matching state row when review_cases_have_state is forced", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      const caseId = await insertCase(tx, TENANTS.a);
      await tx.query(INSERT_STATE, [TENANTS.a, caseId]);

      await tx.query(FORCE_HAVE_STATE);
    });
  });

  it("rejects deleting the only state row when review_case_state_coverage is forced", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      const caseId = await insertCase(tx, TENANTS.a);
      await tx.query(INSERT_STATE, [TENANTS.a, caseId]);

      await tx.query(
        "DELETE FROM identity.review_case_state WHERE org_id = $1 AND case_id = $2",
        [TENANTS.a, caseId],
      );

      await expect(
        withSavepoint(tx, "force_coverage", () => tx.query(FORCE_COVERAGE)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("must keep exactly one state row"),
      });
    });
  });
});
