import { describe, expect, it } from "vitest";
import {
  setTenantContext,
  shouldRunRlsSuite,
  withRlsTestClient,
  withRlsTransaction,
} from "../helpers/rls-test-database";
import type { RlsQuery } from "../helpers/rls-test-database";
import { requireFixtureId, runIsolationMatrix } from "../helpers/rls-isolation";
import type { IsolationAdapter, TenantPair } from "../helpers/rls-isolation";

/**
 * RLS proof for sales.orders as step07_rls_test.
 *
 * Each transaction seeds one sales.customers parent per tenant through the
 * already-granted, already-tested customer table. Order ids are distinct per
 * tenant, so no assertion depends on RLS being checked before a primary-key
 * or foreign-key check.
 *
 * `runIsolationMatrix` covers the required cases:
 * - SELECT: own rows visible, foreign rows hidden, no context sees nothing;
 * - INSERT: own org accepted, foreign org rejected with 42501;
 * - UPDATE: own row affected, foreign row 0, org change rejected with 42501;
 * - DELETE: foreign row 0, own row removed (the test creates no child rows).
 *
 * The normal UPDATE changes order_date, never origin: orders_origin_immutable
 * rejects any origin change with 23514. Deferred triggers are never forced and
 * every transaction is rolled back, so no commit-time invariant is covered.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-orders-a", b: "rls-orders-b" };

const INSERT_CUSTOMER = `
  INSERT INTO sales.customers (org_id, email_key, display_name, city)
  VALUES ($1, $2, 'RLS Customer', 'Lahore')
  RETURNING customer_id
`;

const INSERT_ORDER = `
  INSERT INTO sales.orders (org_id, order_id, order_date, customer_id)
  VALUES ($1, $2, '2026-01-15', $3)
`;

function orderId(orgId: string): string {
  return `ORD-${orgId}`;
}

async function seedCustomers(tx: RlsQuery): Promise<Map<string, string>> {
  const customers = new Map<string, string>();

  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);
    const result = await tx.query(INSERT_CUSTOMER, [
      orgId,
      `orders-${orgId}@example.test`,
    ]);
    customers.set(orgId, String(result.rows[0]?.customer_id));
  }

  return customers;
}

function ordersAdapter(customers: Map<string, string>): IsolationAdapter {
  return {
    label: "sales.orders",
    insert: async (tx, orgId) => {
      await tx.query(INSERT_ORDER, [
        orgId,
        orderId(orgId),
        requireFixtureId(customers, orgId, "sales.orders customer"),
      ]);
    },
    count: async (tx, orgId) => {
      const result = await tx.query(
        "SELECT count(*)::int AS n FROM sales.orders WHERE org_id = $1",
        [orgId],
      );
      return Number(result.rows[0]?.n);
    },
    update: async (tx, orgId) =>
      (
        await tx.query(
          `UPDATE sales.orders
           SET order_date = '2026-01-16'
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
    moveOrg: async (tx, from, to) =>
      (
        await tx.query(
          `UPDATE sales.orders
           SET org_id = $2
           WHERE org_id = $1
           RETURNING 1`,
          [from, to],
        )
      ).rows.length,
    remove: async (tx, orgId) =>
      (
        await tx.query(
          `DELETE FROM sales.orders
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
  };
}

describeRls("sales.orders RLS as step07_rls_test", () => {
  it("isolates SELECT, INSERT, UPDATE and DELETE", async () => {
    await withRlsTestClient({}, async (client) => {
      if (client === null) return;

      await withRlsTransaction(client, async (tx) => {
        const customers = await seedCustomers(tx);
        await runIsolationMatrix(tx, ordersAdapter(customers), TENANTS);
      });
    });
  });
});
