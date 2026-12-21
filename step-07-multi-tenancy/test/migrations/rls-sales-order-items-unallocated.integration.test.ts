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
 * RLS proof for sales.order_items and sales.unallocated_order_lines as
 * step07_rls_test.
 *
 * These tests verify RLS isolation, not deferred disposition validation. The
 * disposition validators and tenant_context_guard are deferred and are never
 * forced: every case runs in one transaction that is always rolled back.
 *
 * Each transaction seeds, per tenant: a customer and an order (the same
 * order_id in both tenants, so the immediate origin trigger always finds a
 * parent), a category and a product, staging lines, and matching registry rows
 * (normalized for order_items, quarantined for unallocated_order_lines).
 * Distinct source line ids per operation keep PK and unique keys valid, so
 * only RLS can reject a statement.
 *
 * `runIsolationMatrix` covers the required cases:
 * - SELECT: own row visible, foreign row hidden, no context sees nothing;
 * - INSERT: own org accepted, foreign org rejected with 42501;
 * - UPDATE: own row affected, foreign row 0, org change rejected;
 * - DELETE: foreign row 0, own row removed.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-items-a", b: "rls-items-b" };

const ORDER_ID = "ORD-RLS-ITEMS";

// Normalized lines feed order_items; quarantined lines feed unallocated.
const NORMALIZED_LINE_IDS = [9201, 9202, 9203] as const;
const QUARANTINED_LINE_IDS = [9301, 9302, 9303] as const;

const INSERT_CUSTOMER = `
  INSERT INTO sales.customers (org_id, email_key, display_name, city)
  VALUES ($1, $2, 'RLS Customer', 'Lahore')
  RETURNING customer_id
`;

const INSERT_ORDER = `
  INSERT INTO sales.orders (org_id, order_id, order_date, customer_id)
  VALUES ($1, $2, '2026-01-15', $3)
`;

const INSERT_CATEGORY = `
  INSERT INTO sales.categories (org_id, name_key, display_name)
  VALUES ($1, $2, 'RLS Category')
  RETURNING category_id
`;

const INSERT_PRODUCT = `
  INSERT INTO sales.products (org_id, name_key, display_name, category_id)
  VALUES ($1, $2, 'RLS Product', $3)
  RETURNING product_id
`;

const INSERT_STAGING_LINE = `
  INSERT INTO staging.sales_lines (
    org_id, line_id, order_id, order_date, customer_name, customer_email, customer_city,
    unit_price, quantity
  ) VALUES ($1, $2, $3, '2026-01-15', 'RLS Customer', $4, 'Lahore', 10, 1)
`;

const INSERT_REGISTRY = `
  INSERT INTO sales.source_line_registry (org_id, source_line_id, disposition)
  VALUES ($1, $2, $3)
`;

const INSERT_ORDER_ITEM = `
  INSERT INTO sales.order_items (
    org_id, order_id, source_line_id, product_id, quantity, unit_price
  ) VALUES ($1, $2, $3, $4, 1, 10)
`;

const INSERT_UNALLOCATED = `
  INSERT INTO sales.unallocated_order_lines (
    org_id, source_line_id, order_id, reason
  ) VALUES ($1, $2, $3, 'multi_product_line')
`;

type Parents = {
  products: Map<string, string>;
};

async function seedParents(tx: RlsQuery): Promise<Parents> {
  const products = new Map<string, string>();

  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);

    const customer = await tx.query(INSERT_CUSTOMER, [
      orgId,
      `items-${orgId}@example.test`,
    ]);
    await tx.query(INSERT_ORDER, [
      orgId,
      ORDER_ID,
      String(customer.rows[0]?.customer_id),
    ]);

    const category = await tx.query(INSERT_CATEGORY, [orgId, `category ${orgId}`]);
    const product = await tx.query(INSERT_PRODUCT, [
      orgId,
      `product ${orgId}`,
      String(category.rows[0]?.category_id),
    ]);
    products.set(orgId, String(product.rows[0]?.product_id));

    for (const [lineIds, disposition] of [
      [NORMALIZED_LINE_IDS, "normalized"],
      [QUARANTINED_LINE_IDS, "quarantined"],
    ] as const) {
      for (const lineId of lineIds) {
        await tx.query(INSERT_STAGING_LINE, [
          orgId,
          lineId,
          ORDER_ID,
          `items-${orgId}-${lineId}@example.test`,
        ]);
        await tx.query(INSERT_REGISTRY, [orgId, lineId, disposition]);
      }
    }
  }

  return { products };
}

function orderItemsAdapter(parents: Parents): IsolationAdapter {
  let calls = 0;

  return {
    label: "sales.order_items",
    // The immediate invoker-rights origin trigger cannot see the foreign
    // tenant's order, so it rejects a foreign INSERT and an org change with
    // 23514 before RLS WITH CHECK can run. These two assertions therefore
    // prove trigger rejection, not direct RLS rejection.
    foreignInsertCode: "23514",
    moveOrgCode: "23514",
    insert: async (tx, orgId) => {
      const lineId = NORMALIZED_LINE_IDS[calls] ?? NORMALIZED_LINE_IDS[0];
      calls += 1;
      await tx.query(INSERT_ORDER_ITEM, [
        orgId,
        ORDER_ID,
        lineId,
        requireFixtureId(parents.products, orgId, "sales.order_items product"),
      ]);
    },
    count: async (tx, orgId) => {
      const result = await tx.query(
        "SELECT count(*)::int AS n FROM sales.order_items WHERE org_id = $1",
        [orgId],
      );
      return Number(result.rows[0]?.n);
    },
    update: async (tx, orgId) =>
      (
        await tx.query(
          `UPDATE sales.order_items
           SET quantity = quantity + 1
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
    moveOrg: async (tx, from, to) =>
      (
        await tx.query(
          `UPDATE sales.order_items
           SET org_id = $2
           WHERE org_id = $1
           RETURNING 1`,
          [from, to],
        )
      ).rows.length,
    remove: async (tx, orgId) =>
      (
        await tx.query(
          `DELETE FROM sales.order_items
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
  };
}

function unallocatedAdapter(): IsolationAdapter {
  let calls = 0;

  return {
    label: "sales.unallocated_order_lines",
    insert: async (tx, orgId) => {
      const lineId = QUARANTINED_LINE_IDS[calls] ?? QUARANTINED_LINE_IDS[0];
      calls += 1;
      await tx.query(INSERT_UNALLOCATED, [orgId, lineId, ORDER_ID]);
    },
    count: async (tx, orgId) => {
      const result = await tx.query(
        "SELECT count(*)::int AS n FROM sales.unallocated_order_lines WHERE org_id = $1",
        [orgId],
      );
      return Number(result.rows[0]?.n);
    },
    update: async (tx, orgId) =>
      (
        await tx.query(
          `UPDATE sales.unallocated_order_lines
           SET quarantined_at = now()
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
    moveOrg: async (tx, from, to) =>
      (
        await tx.query(
          `UPDATE sales.unallocated_order_lines
           SET org_id = $2
           WHERE org_id = $1
           RETURNING 1`,
          [from, to],
        )
      ).rows.length,
    remove: async (tx, orgId) =>
      (
        await tx.query(
          `DELETE FROM sales.unallocated_order_lines
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
  };
}

async function run(
  adapter: (parents: Parents) => IsolationAdapter,
): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, async (tx) => {
      const parents = await seedParents(tx);
      await runIsolationMatrix(tx, adapter(parents), TENANTS);
    });
  });
}

describeRls("sales order children RLS as step07_rls_test", () => {
  it("sales.order_items isolates SELECT, INSERT, UPDATE and DELETE", async () => {
    await run(orderItemsAdapter);
  });

  it("sales.unallocated_order_lines isolates SELECT, INSERT, UPDATE and DELETE", async () => {
    await run(() => unallocatedAdapter());
  });
});
