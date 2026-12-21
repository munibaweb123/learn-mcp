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
 * Bespoke RLS proof for identity.identity_sources as step07_rls_test.
 *
 * The shared isolation matrix is deliberately not used: identity_sources is
 * immutable evidence, so its immediate BEFORE UPDATE/DELETE trigger rejects an
 * own UPDATE or DELETE with 23514 (and preempts RLS WITH CHECK on an org
 * change). Only SELECT and INSERT are tested for tenant isolation; UPDATE and
 * DELETE are tested as expected rejections for the own row and as zero-row
 * results for the foreign row.
 *
 * Parent fixtures are valid staging.sales_lines rows for both tenants. Line ids
 * are shared across tenants (the keys include org_id), and the foreign insert
 * uses a spare line so no unique index can be the reason for a rejection.
 *
 * No deferred trigger exists on this table. Every case runs in one transaction
 * that is always rolled back.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-sources-a", b: "rls-sources-b" };

// Shared across tenants on purpose: the primary keys include org_id.
const OWN_LINE = 9401;
const SPARE_LINE = 9402;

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

const COUNT_SOURCES = `
  SELECT count(*)::int AS n FROM identity.identity_sources WHERE org_id = $1
`;

async function seedLines(tx: RlsQuery): Promise<void> {
  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);
    for (const lineId of [OWN_LINE, SPARE_LINE]) {
      await tx.query(INSERT_STAGING_LINE, [
        orgId,
        lineId,
        `ORD-${orgId}-${lineId}`,
        `sources-${orgId}-${lineId}@example.test`,
      ]);
    }
  }
}

async function insertSource(tx: RlsQuery, orgId: string, lineId: number): Promise<void> {
  await tx.query(INSERT_SOURCE, [orgId, lineId, `candidate ${orgId} ${lineId}`]);
}

async function countSources(tx: RlsQuery, orgId: string): Promise<number> {
  const result = await tx.query(COUNT_SOURCES, [orgId]);
  return Number(result.rows[0]?.n);
}

/** One source row per tenant, each on its own tenant's own line. */
async function seedSources(tx: RlsQuery): Promise<void> {
  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);
    await insertSource(tx, orgId, OWN_LINE);
  }
}

/** One rollback-safe transaction, with both tenants' parent lines seeded. */
async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, async (tx) => {
      await seedLines(tx);
      await work(tx);
    });
  });
}

describeRls("identity.identity_sources RLS as step07_rls_test", () => {
  it("isolates SELECT by tenant context", async () => {
    await run(async (tx) => {
      await seedSources(tx);

      await setTenantContext(tx, TENANTS.a);
      expect(await countSources(tx, TENANTS.a)).toBe(1);
      expect(await countSources(tx, TENANTS.b)).toBe(0);

      await clearTenantContext(tx);
      expect(await countSources(tx, TENANTS.a)).toBe(0);
      expect(await countSources(tx, TENANTS.b)).toBe(0);
    });
  });

  it("accepts an own INSERT and rejects a foreign one with 42501", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      await insertSource(tx, TENANTS.a, OWN_LINE);
      expect(await countSources(tx, TENANTS.a)).toBe(1);

      await expect(
        withSavepoint(tx, "insert_foreign", () => insertSource(tx, TENANTS.b, SPARE_LINE)),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("rejects own UPDATE/DELETE and org changes, and hides foreign rows", async () => {
    await run(async (tx) => {
      await seedSources(tx);
      await setTenantContext(tx, TENANTS.a);

      const update = (orgId: string) =>
        tx.query(
          `UPDATE identity.identity_sources
           SET candidate_key = candidate_key || 'x'
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        );
      const move = () =>
        tx.query(
          `UPDATE identity.identity_sources
           SET org_id = $2
           WHERE org_id = $1
           RETURNING 1`,
          [TENANTS.a, TENANTS.b],
        );
      const remove = (orgId: string) =>
        tx.query("DELETE FROM identity.identity_sources WHERE org_id = $1 RETURNING 1", [
          orgId,
        ]);

      expect((await update(TENANTS.b)).rows.length).toBe(0);
      await expect(withSavepoint(tx, "update_own", () => update(TENANTS.a))).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("immutable evidence"),
      });

      await expect(withSavepoint(tx, "move_org", move)).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("immutable evidence"),
      });

      expect((await remove(TENANTS.b)).rows.length).toBe(0);
      await expect(withSavepoint(tx, "delete_own", () => remove(TENANTS.a))).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("immutable evidence"),
      });
    });
  });
});
