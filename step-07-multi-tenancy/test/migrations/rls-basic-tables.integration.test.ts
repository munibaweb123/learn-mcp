import { describe, it } from "vitest";
import {
  shouldRunRlsSuite,
  setTenantContext,
  withRlsTestClient,
  withRlsTransaction,
} from "../helpers/rls-test-database";
import type { RlsQuery } from "../helpers/rls-test-database";
import { buildFlatSales } from "../helpers/sales-fixtures";
import { requireFixtureId, runIsolationMatrix } from "../helpers/rls-isolation";
import type { IsolationAdapter, TenantPair } from "../helpers/rls-isolation";

/**
 * Basic table-level RLS proofs for seven simple tenant tables.
 *
 * This suite needs the restricted role: it runs only with
 * RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS, and every test is
 * skipped otherwise. It never reads the owner URL. Each test runs in one
 * transaction that is always rolled back.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-basic-a", b: "rls-basic-b" };

async function countRows(tx: RlsQuery, sql: string, orgId: string): Promise<number> {
  const result = await tx.query(sql, [orgId]);
  return Number(result.rows[0]?.n);
}

async function affectedRows(
  tx: RlsQuery,
  sql: string,
  values: unknown[],
): Promise<number> {
  return (await tx.query(sql, values)).rows.length;
}

function simpleColumns(
  table: string,
  insertSql: string,
  insertValues: (orgId: string) => unknown[],
  updateColumn: string,
): IsolationAdapter {
  return {
    label: table,
    insert: async (tx, orgId) => {
      await tx.query(insertSql, insertValues(orgId));
    },
    count: (tx, orgId) =>
      countRows(tx, `SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, orgId),
    update: (tx, orgId) =>
      affectedRows(
        tx,
        `UPDATE ${table} SET ${updateColumn} WHERE org_id = $1 RETURNING 1`,
        [orgId],
      ),
    moveOrg: (tx, from, to) =>
      affectedRows(tx, `UPDATE ${table} SET org_id = $2 WHERE org_id = $1 RETURNING 1`, [
        from,
        to,
      ]),
    remove: (tx, orgId) =>
      affectedRows(tx, `DELETE FROM ${table} WHERE org_id = $1 RETURNING 1`, [orgId]),
  };
}

const flatSales = (): IsolationAdapter => ({
  ...simpleColumns(
    "staging.flat_sales",
    "SELECT 1",
    () => [],
    "quantity = quantity + 1",
  ),
  insert: async (tx, orgId) => {
    await buildFlatSales(tx, { orgId, orderId: `ORD-${orgId}-BASIC` });
  },
});

const orderHeaders = (): IsolationAdapter =>
  simpleColumns(
    "sales_2nf.order_headers",
    `INSERT INTO sales_2nf.order_headers (
       org_id, order_id, order_date, customer_name, customer_email, customer_city
     ) VALUES ($1, $2, '2026-01-15', 'Basic Customer', $3, 'Lahore')`,
    (orgId) => [orgId, `ORD-${orgId}-HDR`, `basic-${orgId}@example.test`],
    "customer_city = 'Updated'",
  );

const productCatalog = (): IsolationAdapter =>
  simpleColumns(
    "sales_2nf.product_catalog",
    `INSERT INTO sales_2nf.product_catalog (org_id, product_key, display_name, product_category)
     VALUES ($1, $2, 'Basic Widget', 'Hardware')`,
    (orgId) => [orgId, `basic widget ${orgId}`],
    "display_name = 'Updated Widget'",
  );

const identityCustomers = (): IsolationAdapter =>
  simpleColumns(
    "identity.customers",
    "INSERT INTO identity.customers (org_id) VALUES ($1)",
    (orgId) => [orgId],
    "status = 'retired'",
  );

const salesCustomers = (): IsolationAdapter =>
  simpleColumns(
    "sales.customers",
    `INSERT INTO sales.customers (org_id, email_key, display_name, city)
     VALUES ($1, $2, 'Basic Customer', 'Lahore')`,
    (orgId) => [orgId, `basic-${orgId}@example.test`],
    "display_name = 'Updated Customer'",
  );

const salesCategories = (): IsolationAdapter =>
  simpleColumns(
    "sales.categories",
    `INSERT INTO sales.categories (org_id, name_key, display_name)
     VALUES ($1, $2, 'Basic Category')`,
    (orgId) => [orgId, `category ${orgId}`],
    "display_name = 'Updated Category'",
  );

async function fillProductCategories(
  tx: RlsQuery,
  tenants: TenantPair,
  categories: Map<string, string>,
): Promise<void> {
  for (const orgId of [tenants.a, tenants.b]) {
    await setTenantContext(tx, orgId);
    const result = await tx.query(
      `INSERT INTO sales.categories (org_id, name_key, display_name)
       VALUES ($1, $2, 'Product Category') RETURNING category_id`,
      [orgId, `product category ${orgId}`],
    );
    categories.set(orgId, String(result.rows[0]?.category_id));
  }
}

function salesProducts(categories: Map<string, string>): IsolationAdapter {
  return {
    label: "sales.products",
    insert: async (tx, orgId) => {
      await tx.query(
        `INSERT INTO sales.products (org_id, name_key, display_name, category_id)
         VALUES ($1, $2, 'Basic Product', $3)`,
        [
          orgId,
          `product ${orgId}`,
          requireFixtureId(categories, orgId, "sales.products category"),
        ],
      );
    },
    count: (tx, orgId) =>
      countRows(tx, "SELECT count(*)::int AS n FROM sales.products WHERE org_id = $1", orgId),
    update: (tx, orgId) =>
      affectedRows(
        tx,
        "UPDATE sales.products SET display_name = 'Updated Product' WHERE org_id = $1 RETURNING 1",
        [orgId],
      ),
    moveOrg: (tx, from, to) =>
      affectedRows(tx, "UPDATE sales.products SET org_id = $2 WHERE org_id = $1 RETURNING 1", [
        from,
        to,
      ]),
    remove: (tx, orgId) =>
      affectedRows(tx, "DELETE FROM sales.products WHERE org_id = $1 RETURNING 1", [orgId]),
  };
}

async function run(
  adapter: IsolationAdapter,
  setup?: (tx: RlsQuery) => Promise<void>,
): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;

    await withRlsTransaction(client, async (tx) => {
      if (setup) await setup(tx);
      await runIsolationMatrix(tx, adapter, TENANTS);
    });
  });
}

describeRls("basic table-level RLS as step07_rls_test", () => {
  it("staging.flat_sales", async () => {
    await run(flatSales());
  });

  it("sales_2nf.order_headers", async () => {
    await run(orderHeaders());
  });

  it("sales_2nf.product_catalog", async () => {
    await run(productCatalog());
  });

  it("identity.customers", async () => {
    await run(identityCustomers());
  });

  it("sales.customers", async () => {
    await run(salesCustomers());
  });

  it("sales.categories", async () => {
    await run(salesCategories());
  });

  it("sales.products", async () => {
    const categories = new Map<string, string>();

    await run(salesProducts(categories), (tx) =>
      fillProductCategories(tx, TENANTS, categories),
    );
  });
});
