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
 * RLS and guard proof for identity.idempotency_keys as step07_rls_test.
 *
 * This table does not fit the shared isolation matrix: its immediate transition
 * guard rejects every DELETE (the matrix expects an own DELETE to remove a
 * row), and it rejects an org change with 23514 before RLS WITH CHECK can run.
 * The cases are bespoke and assert the SQLSTATE plus the message or constraint
 * that identifies which control fired.
 *
 * `created_case_id` stays NULL, so no parent review case is needed, and the
 * final state is `rejected`, so no sales order is needed either.
 *
 * The deferred final-state and tenant-context validators are never forced:
 * every case runs in one transaction that is always rolled back, so
 * commit-time validation is not covered here.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-idem-identity-a", b: "rls-idem-identity-b" };

// Distinct 64-character lowercase hexadecimal digests.
const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const KEY_FOREIGN = "d".repeat(64);
const REQUEST_HASH = "c".repeat(64);

const INSERT_KEY = `
  INSERT INTO identity.idempotency_keys (org_id, key_digest, request_hash, operation)
  VALUES ($1, $2, $3, 'no_merge')
`;

const COUNT_KEYS = `
  SELECT count(*)::int AS n FROM identity.idempotency_keys WHERE org_id = $1
`;

async function insertKey(tx: RlsQuery, orgId: string, keyDigest: string): Promise<void> {
  await tx.query(INSERT_KEY, [orgId, keyDigest, REQUEST_HASH]);
}

async function countKeys(tx: RlsQuery, orgId: string): Promise<number> {
  const result = await tx.query(COUNT_KEYS, [orgId]);
  return Number(result.rows[0]?.n);
}

async function seedBoth(tx: RlsQuery): Promise<void> {
  await setTenantContext(tx, TENANTS.a);
  await insertKey(tx, TENANTS.a, KEY_A);
  await setTenantContext(tx, TENANTS.b);
  await insertKey(tx, TENANTS.b, KEY_B);
}

/** One rollback-safe transaction. */
async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

describeRls("identity.idempotency_keys RLS as step07_rls_test", () => {
  it("isolates SELECT by tenant context", async () => {
    await run(async (tx) => {
      await seedBoth(tx);

      await setTenantContext(tx, TENANTS.a);
      expect(await countKeys(tx, TENANTS.a)).toBe(1);
      expect(await countKeys(tx, TENANTS.b)).toBe(0);

      await clearTenantContext(tx);
      expect(await countKeys(tx, TENANTS.a)).toBe(0);
      expect(await countKeys(tx, TENANTS.b)).toBe(0);
    });
  });

  it("accepts an own insert and rejects a foreign one with 42501", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      await insertKey(tx, TENANTS.a, KEY_A);
      expect(await countKeys(tx, TENANTS.a)).toBe(1);

      await expect(
        withSavepoint(tx, "insert_foreign", () => insertKey(tx, TENANTS.b, KEY_FOREIGN)),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("rejects an invalid initial status in the immediate guard", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);

      await expect(
        withSavepoint(tx, "invalid_initial", () =>
          tx.query(
            `INSERT INTO identity.idempotency_keys
               (org_id, key_digest, request_hash, operation, status, completed_at, reason_code)
             VALUES ($1, $2, $3, 'no_merge', 'rejected', now(), 'test')`,
            [TENANTS.a, KEY_A, REQUEST_HASH],
          ),
        ),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("must start as in_progress"),
      });
    });
  });

  it("rejects a malformed digest with its CHECK constraint", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);

      await expect(
        withSavepoint(tx, "bad_digest", () => insertKey(tx, TENANTS.a, "not-a-digest")),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "idempotency_keys_key_digest_check",
      });
    });
  });

  it("rejects a duplicate primary key", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      await insertKey(tx, TENANTS.a, KEY_A);

      // A different operation isolates the primary-key conflict from the
      // (org_id, key_digest, operation) unique constraint.
      await expect(
        withSavepoint(tx, "duplicate_key", () =>
          tx.query(
            `INSERT INTO identity.idempotency_keys (org_id, key_digest, request_hash, operation)
             VALUES ($1, $2, $3, 'confirm_same')`,
            [TENANTS.a, KEY_A, REQUEST_HASH],
          ),
        ),
      ).rejects.toMatchObject({ code: "23505", constraint: "idempotency_keys_pkey" });
    });
  });

  it("completes one legal transition, hides foreign rows, and rejects later changes", async () => {
    await run(async (tx) => {
      await seedBoth(tx);
      await setTenantContext(tx, TENANTS.a);

      const complete = (orgId: string, keyDigest: string) =>
        tx.query(
          `UPDATE identity.idempotency_keys
           SET status = 'rejected', completed_at = now(), reason_code = 'test'
           WHERE org_id = $1 AND key_digest = $2
           RETURNING 1`,
          [orgId, keyDigest],
        );

      expect((await complete(TENANTS.a, KEY_A)).rows.length).toBe(1);
      expect((await complete(TENANTS.b, KEY_B)).rows.length).toBe(0);

      await expect(
        withSavepoint(tx, "final_again", () => complete(TENANTS.a, KEY_A)),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("completed idempotency record cannot change"),
      });
    });
  });

  it("rejects an org change in the immediate guard with 23514", async () => {
    await run(async (tx) => {
      await seedBoth(tx);
      await setTenantContext(tx, TENANTS.a);

      // Completing the transition in the same statement makes the guard's
      // status check pass, so its identity-change branch is the one that
      // fires. This is trigger rejection, not RLS WITH CHECK (42501).
      await expect(
        withSavepoint(tx, "move_org", () =>
          tx.query(
            `UPDATE identity.idempotency_keys
             SET org_id = $2, status = 'rejected', completed_at = now(), reason_code = 'test'
             WHERE org_id = $1
             RETURNING 1`,
            [TENANTS.a, TENANTS.b],
          ),
        ),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("cannot change its key"),
      });
    });
  });

  it("rejects an own delete but hides a foreign row from delete", async () => {
    await run(async (tx) => {
      await seedBoth(tx);
      await setTenantContext(tx, TENANTS.a);

      const remove = (orgId: string) =>
        tx.query("DELETE FROM identity.idempotency_keys WHERE org_id = $1 RETURNING 1", [orgId]);

      expect((await remove(TENANTS.b)).rows.length).toBe(0);

      await expect(withSavepoint(tx, "delete_own", () => remove(TENANTS.a))).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("deletes are not allowed"),
      });
    });
  });
});
