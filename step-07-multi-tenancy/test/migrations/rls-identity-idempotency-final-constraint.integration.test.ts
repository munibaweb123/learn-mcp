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
 * Focused proof for the deferred constraint trigger
 * identity.idempotency_keys_final_at_commit on identity.idempotency_keys
 * (0008 lines 51-55, function identity.assert_idempotency_final() lines 24-49).
 *
 * The constraint is forced by its exact schema-qualified name only, in
 * separate rolled-back transactions:
 * - an in_progress reservation must fail with 23514;
 * - a completed (rejected) reservation must pass.
 *
 * SET CONSTRAINTS ALL is never used, and the tenant-context guard stays
 * deferred. It runs only with RUN_LOCAL_RLS_TESTS=true and
 * DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-final-a", b: "rls-final-b" };

const KEY = "a".repeat(64);
const REQUEST_HASH = "c".repeat(64);

const FORCE_FINAL = "SET CONSTRAINTS identity.idempotency_keys_final_at_commit IMMEDIATE";

const INSERT_KEY = `
  INSERT INTO identity.idempotency_keys (org_id, key_digest, request_hash, operation)
  VALUES ($1, $2, $3, 'no_merge')
`;

async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("identity.idempotency_keys_final_at_commit as step07_rls_test", () => {
  it("rejects an in_progress reservation with 23514 when forced", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      await tx.query(INSERT_KEY, [TENANTS.a, KEY, REQUEST_HASH]);

      await expect(
        withSavepoint(tx, "force_final", () => tx.query(FORCE_FINAL)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("still in_progress at commit"),
      });
    });
  });

  it("accepts a completed reservation when forced", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      await tx.query(INSERT_KEY, [TENANTS.a, KEY, REQUEST_HASH]);
      await tx.query(
        `UPDATE identity.idempotency_keys
         SET status = 'rejected', completed_at = now(), reason_code = 'test'
         WHERE org_id = $1 AND key_digest = $2`,
        [TENANTS.a, KEY],
      );

      // No error: every queued event for this constraint now sees a final row.
      await tx.query(FORCE_FINAL);
    });
  });
});
