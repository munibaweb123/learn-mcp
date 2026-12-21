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
 * RLS proof for sales_2nf.order_lines and sales_2nf.line_products as
 * step07_rls_test.
 *
 * Each transaction seeds its parents through already-granted tables:
 * sales_2nf.order_headers, staging.sales_lines and sales_2nf.product_catalog.
 * Both tenants share the same explicit keys (the primary keys include org_id),
 * so a foreign row satisfies every foreign key and only RLS can reject it.
 *
 * `runIsolationMatrix` covers the required cases for each table:
 * - SELECT: own rows visible, foreign rows hidden, no context sees nothing;
 * - INSERT: own org accepted, foreign org rejected with 42501;
 * - UPDATE: own row affected, foreign row 0, org change rejected with 42501;
 * - DELETE: foreign row 0, own row removed.
 *
 * The deferred triggers are never forced: every test runs in one transaction
 * that is always rolled back, so no commit-time invariant is covered here.
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-2nf-a", b: "rls-2nf-b" };

const ORDER_ID = "ORD-RLS-2NF";
const LINE_IDS = [8101, 8102, 8103] as const;
const PRODUCT_KEY = "widget shared";
const UPDATED_PRODUCT_KEY = "widget updated";

const INSERT_ORDER_HEADER = `
  INSERT INTO sales_2nf.order_headers (
    org_id, order_id, order_date, customer_name, customer_email, customer_city
  ) VALUES ($1, $2, '2026-01-15', 'RLS Customer', $3, 'Lahore')
`;

const INSERT_STAGING_LINE = `
  INSERT INTO staging.sales_lines (
    org_id, line_id, order_id, order_date, customer_name, customer_email, customer_city,
    unit_price, quantity
  ) VALUES ($1, $2, $3, '2026-01-15', 'RLS Customer', $4, 'Lahore', 10, 1)
`;

const INSERT_CATALOG = `
  INSERT INTO sales_2nf.product_catalog (
    org_id, product_key, display_name, product_category
  ) VALUES ($1, $2, 'RLS Widget', 'Hardware')
`;

const INSERT_ORDER_LINE = `
  INSERT INTO sales_2nf.order_lines (
    org_id, order_id, source_line_id, quantity, unit_price
  ) VALUES ($1, $2, $3, 1, 10)
`;

const INSERT_LINE_PRODUCT = `
  INSERT INTO sales_2nf.line_products (
    org_id, order_id, source_line_id, product_index, product_key
  ) VALUES ($1, $2, $3, $4, $5)
`;

/**
 * One parent set per tenant. The same order id, line ids and product keys are
 * reused for both tenants on purpose: every key is composite with org_id.
 */
async function seedParents(tx: RlsQuery): Promise<void> {
  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);
    await tx.query(INSERT_ORDER_HEADER, [orgId, ORDER_ID, `2nf-${orgId}@example.test`]);
    for (const lineId of LINE_IDS) {
      await tx.query(INSERT_STAGING_LINE, [
        orgId,
        lineId,
        ORDER_ID,
        `line-${orgId}-${lineId}@example.test`,
      ]);
    }
    for (const productKey of [PRODUCT_KEY, UPDATED_PRODUCT_KEY]) {
      await tx.query(INSERT_CATALOG, [orgId, productKey]);
    }
  }
}

/** line_products points at order_lines, so that parent must exist too. */
async function seedOrderLines(tx: RlsQuery): Promise<void> {
  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);
    await tx.query(INSERT_ORDER_LINE, [orgId, ORDER_ID, LINE_IDS[0]]);
  }
}

function countRows(tx: RlsQuery, table: string, orgId: string): Promise<number> {
  return tx
    .query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId])
    .then((result) => Number(result.rows[0]?.n));
}

/**
 * sales_2nf.order_lines. Each insert takes the next explicit source line, so
 * the own, foreign and foreign-attempt rows never share a primary key.
 */
function orderLinesAdapter(): IsolationAdapter {
  let calls = 0;

  return {
    label: "sales_2nf.order_lines",
    insert: async (tx, orgId) => {
      const lineId = LINE_IDS[calls] ?? LINE_IDS[LINE_IDS.length - 1];
      calls += 1;
      await tx.query(INSERT_ORDER_LINE, [orgId, ORDER_ID, lineId]);
    },
    count: (tx, orgId) => countRows(tx, "sales_2nf.order_lines", orgId),
    update: async (tx, orgId) =>
      (
        await tx.query(
          `UPDATE sales_2nf.order_lines
           SET quantity = quantity + 1
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
    moveOrg: async (tx, from, to) =>
      (
        await tx.query(
          `UPDATE sales_2nf.order_lines
           SET org_id = $2
           WHERE org_id = $1
           RETURNING 1`,
          [from, to],
        )
      ).rows.length,
    remove: async (tx, orgId) =>
      (
        await tx.query(
          `DELETE FROM sales_2nf.order_lines
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
  };
}

/**
 * sales_2nf.line_products. The product index is the changing part of the key,
 * so each insert takes the next one and the org-change attempt cannot collide.
 */
function lineProductsAdapter(): IsolationAdapter {
  let calls = 0;

  return {
    label: "sales_2nf.line_products",
    insert: async (tx, orgId) => {
      const productIndex = calls + 1;
      calls += 1;
      await tx.query(INSERT_LINE_PRODUCT, [
        orgId,
        ORDER_ID,
        LINE_IDS[0],
        productIndex,
        PRODUCT_KEY,
      ]);
    },
    count: (tx, orgId) => countRows(tx, "sales_2nf.line_products", orgId),
    update: async (tx, orgId) =>
      (
        await tx.query(
          `UPDATE sales_2nf.line_products
           SET product_key = $2
           WHERE org_id = $1
           RETURNING 1`,
          [orgId, UPDATED_PRODUCT_KEY],
        )
      ).rows.length,
    moveOrg: async (tx, from, to) =>
      (
        await tx.query(
          `UPDATE sales_2nf.line_products
           SET org_id = $2
           WHERE org_id = $1
           RETURNING 1`,
          [from, to],
        )
      ).rows.length,
    remove: async (tx, orgId) =>
      (
        await tx.query(
          `DELETE FROM sales_2nf.line_products
           WHERE org_id = $1
           RETURNING 1`,
          [orgId],
        )
      ).rows.length,
  };
}

async function run(
  adapter: IsolationAdapter,
  setup?: (tx: RlsQuery) => Promise<void>,
): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, async (tx) => {
      await seedParents(tx);
      if (setup) await setup(tx);
      await runIsolationMatrix(tx, adapter, TENANTS);
    });
  });
}

describeRls("sales_2nf child tables RLS as step07_rls_test", () => {
  it("sales_2nf.order_lines isolates SELECT, INSERT, UPDATE and DELETE", async () => {
    await run(orderLinesAdapter());
  });

  it("sales_2nf.line_products isolates SELECT, INSERT, UPDATE and DELETE", async () => {
    await run(lineProductsAdapter(), seedOrderLines);
  });
});
