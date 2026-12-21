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
 * RLS proof for sales.source_line_registry as step07_rls_test.
 *
 * This covers RLS isolation only, not the disposition validator. Both
 * constraint triggers on the table (source_line_registry_disposition and
 * tenant_context_guard) are deferred and are never forced here: every case
 * runs in one transaction that is always rolled back, so no commit-time
 * invariant is exercised.
 *
 * Each transaction seeds valid staging.sales_lines parents for both tenants
 * with explicit shared line ids. The registry fixture has no child rows, and
 * the primary key values stay distinct so only RLS can reject a statement.
 *
 * `runIsolationMatrix` covers the required cases:
 * - SELECT: own row visible, foreign row hidden, no context sees nothing;
 * - INSERT: own org accepted, foreign org rejected with 42501;
 * - UPDATE: own disposition changed, foreign row 0, org change rejected;
 * - DELETE: foreign row 0, own row removed.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-registry-a", b: "rls-registry-b" };

// Shared across tenants on purpose: the primary key includes org_id.
const LINE_IDS = [9101, 9102, 9103] as const;

const INSERT_STAGING_LINE = `
  INSERT INTO staging.sales_lines (
    org_id, line_id, order_id, order_date, customer_name, customer_email, customer_city,
    unit_price, quantity
  ) VALUES ($1, $2, $3, '2026-01-15', 'RLS Customer', $4, 'Lahore', 10, 1)
`;

const INSERT_REGISTRY = `
  INSERT INTO sales.source_line_registry (org_id, source_line_id, disposition)
  VALUES ($1, $2, 'normalized')
`;

async function seedStagingLines(tx: RlsQuery): Promise<void> {
  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);
    for (const lineId of LINE_IDS) {
      await tx.query(INSERT_STAGING_LINE, [
        orgId,
        lineId,
        `ORD-${orgId}-${lineId}`,
        `registry-${orgId}-${lineId}@example.test`,
      ]);
    }
  }
}

/**
 * The source line id changes with every insert, so the own, foreign and
 * foreign-attempt rows never share a primary key.
 */
function registryAdapter(): IsolationAdapter {
  let calls = 0;

  return {
    label: "sales.source_line_registry",
    insert: async (tx, orgId) => {
      const lineId = LINE_IDS[calls] ?? LINE_IDS[LINE_IDS.length - 1];
      calls += 1;
      await tx.query(INSERT_REGISTRY, [orgId, lineId]);
    },
    count: async (tx, orgId) => {
      const result = await tx.query(
        "SELECT count(*)::int AS n FROM sales.source_line_registry WHERE org_id = $1",
        [orgId],
      );
      return Number(result.rows[0]?.n);
    },
    update: async (tx, orgId) =>
      (
        await tx.query(
          `UPDATE sales.source_line_registry
           SET disposition = 'quarantined'
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
    moveOrg: async (tx, from, to) =>
      (
        await tx.query(
          `UPDATE sales.source_line_registry
           SET org_id = $2
           WHERE org_id = $1
           RETURNING 1`,
          [from, to],
        )
      ).rows.length,
    remove: async (tx, orgId) =>
      (
        await tx.query(
          `DELETE FROM sales.source_line_registry
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
  };
}

describeRls("sales.source_line_registry RLS as step07_rls_test", () => {
  it("isolates SELECT, INSERT, UPDATE and DELETE", async () => {
    await withRlsTestClient({}, async (client) => {
      if (client === null) return;

      await withRlsTransaction(client, async (tx) => {
        await seedStagingLines(tx);
        await runIsolationMatrix(tx, registryAdapter(), TENANTS);
      });
    });
  });
});
