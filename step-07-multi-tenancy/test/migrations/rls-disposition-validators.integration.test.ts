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
 * Forced deferred disposition validators as step07_rls_test.
 *
 * Each case builds one consistent source line, then forces ONE exact
 * schema-qualified disposition constraint (never SET CONSTRAINTS ALL) so its
 * queued events are validated inside a transaction that always rolls back.
 *
 * A valid fixture must pass. An invalid one must raise 23514. The missing and
 * foreign tenant-context cases also force the matching tenant_context_guard,
 * because the disposition validator alone can see nothing and return
 * vacuously when RLS hides the rows; the guard is what turns that into 23514.
 *
 * Requires EXECUTE on sales.check_source_line_disposition(text, bigint); the
 * trigger functions themselves need no EXECUTE.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-disposition-a", b: "rls-disposition-b" };

const LINE_ID = 9951;
const QUARANTINE_LINE_ID = 9952;
const ORDER_ID = "ORD-RLS-DISPOSITION";

const INSERT_STAGING_LINE = `
  INSERT INTO staging.sales_lines (
    org_id, line_id, order_id, order_date, customer_name, customer_email, customer_city,
    unit_price, quantity
  ) VALUES ($1, $2, $3, '2026-01-15', 'RLS Customer', $4, 'Lahore', 10, 1)
`;

const INSERT_STAGING_PRODUCT = `
  INSERT INTO staging.sales_line_products (org_id, line_id, product_index, product_name, product_category)
  VALUES ($1, $2, $3, $4, 'Hardware')
`;

const INSERT_ORDER_HEADER = `
  INSERT INTO sales_2nf.order_headers (
    org_id, order_id, order_date, customer_name, customer_email, customer_city
  ) VALUES ($1, $2, '2026-01-15', 'RLS Customer', $3, 'Lahore')
`;

const INSERT_2NF_ORDER_LINE = `
  INSERT INTO sales_2nf.order_lines (org_id, order_id, source_line_id, quantity, unit_price)
  VALUES ($1, $2, $3, 1, 10)
`;

const INSERT_CATALOG = `
  INSERT INTO sales_2nf.product_catalog (org_id, product_key, display_name, product_category)
  VALUES ($1, $2, 'RLS Product', 'Hardware')
`;

const INSERT_2NF_LINE_PRODUCT = `
  INSERT INTO sales_2nf.line_products (
    org_id, order_id, source_line_id, product_index, product_key
  ) VALUES ($1, $2, $3, $4, $5)
`;

const INSERT_CUSTOMER = `
  INSERT INTO sales.customers (org_id, email_key, display_name, city)
  VALUES ($1, $2, 'RLS Customer', 'Lahore')
  RETURNING customer_id
`;

const INSERT_SALES_ORDER = `
  INSERT INTO sales.orders (org_id, order_id, order_date, customer_id)
  VALUES ($1, $2, '2026-01-15', $3)
`;

const INSERT_CATEGORY = `
  INSERT INTO sales.categories (org_id, name_key, display_name)
  VALUES ($1, $2, 'RLS Category')
  RETURNING category_id
`;

const INSERT_SALES_PRODUCT = `
  INSERT INTO sales.products (org_id, name_key, display_name, category_id)
  VALUES ($1, $2, 'RLS Product', $3)
  RETURNING product_id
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
  INSERT INTO sales.unallocated_order_lines (org_id, source_line_id, order_id, reason)
  VALUES ($1, $2, $3, 'multi_product_line')
`;

/** One fully consistent normalized line, with its matching child. */
async function seedNormalized(tx: RlsQuery, orgId: string): Promise<void> {
  await setTenantContext(tx, orgId);

  await tx.query(INSERT_STAGING_LINE, [orgId, LINE_ID, ORDER_ID, `disp-${orgId}@example.test`]);
  await tx.query(INSERT_STAGING_PRODUCT, [orgId, LINE_ID, 1, "Widget"]);

  await tx.query(INSERT_ORDER_HEADER, [orgId, ORDER_ID, `hdr-${orgId}@example.test`]);
  await tx.query(INSERT_2NF_ORDER_LINE, [orgId, ORDER_ID, LINE_ID]);
  await tx.query(INSERT_CATALOG, [orgId, "widget"]);
  await tx.query(INSERT_2NF_LINE_PRODUCT, [orgId, ORDER_ID, LINE_ID, 1, "widget"]);

  const customer = await tx.query(INSERT_CUSTOMER, [orgId, `cust-${orgId}@example.test`]);
  await tx.query(INSERT_SALES_ORDER, [orgId, ORDER_ID, String(customer.rows[0]?.customer_id)]);

  const category = await tx.query(INSERT_CATEGORY, [orgId, `category ${orgId}`]);
  const product = await tx.query(INSERT_SALES_PRODUCT, [
    orgId,
    "widget",
    String(category.rows[0]?.category_id),
  ]);

  await tx.query(INSERT_REGISTRY, [orgId, LINE_ID, "normalized"]);
  await tx.query(INSERT_ORDER_ITEM, [
    orgId,
    ORDER_ID,
    LINE_ID,
    String(product.rows[0]?.product_id),
  ]);
}

/** One fully consistent quarantined line, with its quarantine child. */
async function seedQuarantined(tx: RlsQuery, orgId: string): Promise<void> {
  await setTenantContext(tx, orgId);

  await tx.query(INSERT_STAGING_LINE, [
    orgId,
    QUARANTINE_LINE_ID,
    ORDER_ID,
    `quar-${orgId}@example.test`,
  ]);
  await tx.query(INSERT_STAGING_PRODUCT, [orgId, QUARANTINE_LINE_ID, 1, "Widget"]);
  await tx.query(INSERT_STAGING_PRODUCT, [orgId, QUARANTINE_LINE_ID, 2, "Gadget"]);

  await tx.query(INSERT_ORDER_HEADER, [orgId, ORDER_ID, `hdr-${orgId}@example.test`]);
  await tx.query(INSERT_2NF_ORDER_LINE, [orgId, ORDER_ID, QUARANTINE_LINE_ID]);
  await tx.query(INSERT_CATALOG, [orgId, "widget"]);
  await tx.query(INSERT_CATALOG, [orgId, "gadget"]);
  await tx.query(INSERT_2NF_LINE_PRODUCT, [orgId, ORDER_ID, QUARANTINE_LINE_ID, 1, "widget"]);
  await tx.query(INSERT_2NF_LINE_PRODUCT, [orgId, ORDER_ID, QUARANTINE_LINE_ID, 2, "gadget"]);

  const customer = await tx.query(INSERT_CUSTOMER, [orgId, `qcust-${orgId}@example.test`]);
  await tx.query(INSERT_SALES_ORDER, [orgId, ORDER_ID, String(customer.rows[0]?.customer_id)]);

  await tx.query(INSERT_REGISTRY, [orgId, QUARANTINE_LINE_ID, "quarantined"]);
  await tx.query(INSERT_UNALLOCATED, [orgId, QUARANTINE_LINE_ID, ORDER_ID]);
}

function force(...constraints: string[]): string {
  return `SET CONSTRAINTS ${constraints.join(", ")} IMMEDIATE`;
}

async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

const VALID_CASES = [
  { trigger: "staging.staging_sales_lines_disposition", seed: seedNormalized },
  { trigger: "staging.staging_sales_line_products_disposition", seed: seedNormalized },
  { trigger: "sales_2nf.order_lines_disposition", seed: seedNormalized },
  { trigger: "sales.order_items_disposition", seed: seedNormalized },
  { trigger: "sales.source_line_registry_disposition", seed: seedNormalized },
  { trigger: "sales.unallocated_order_lines_disposition", seed: seedQuarantined },
];

const INVALID_CASES = [
  {
    trigger: "staging.staging_sales_lines_disposition",
    seed: seedNormalized,
    mutate: "UPDATE staging.sales_line_products SET product_name = 'Different' WHERE org_id = $1",
  },
  {
    trigger: "staging.staging_sales_line_products_disposition",
    seed: seedNormalized,
    mutate: "UPDATE staging.sales_line_products SET product_name = 'Different' WHERE org_id = $1",
  },
  {
    trigger: "sales_2nf.order_lines_disposition",
    seed: seedNormalized,
    mutate: "DELETE FROM sales_2nf.line_products WHERE org_id = $1",
  },
  {
    trigger: "sales.order_items_disposition",
    seed: seedNormalized,
    mutate: "DELETE FROM sales.order_items WHERE org_id = $1",
  },
  {
    trigger: "sales.source_line_registry_disposition",
    seed: seedNormalized,
    mutate: "DELETE FROM sales.order_items WHERE org_id = $1",
  },
  {
    trigger: "sales.unallocated_order_lines_disposition",
    seed: seedQuarantined,
    mutate: "DELETE FROM sales.unallocated_order_lines WHERE org_id = $1",
  },
];

describeRls("deferred disposition validators as step07_rls_test", () => {
  for (const testCase of VALID_CASES) {
    it(`${testCase.trigger} accepts a consistent line`, async () => {
      await run(async (tx) => {
        await testCase.seed(tx, TENANTS.a);
        await tx.query(force(testCase.trigger));
      });
    });
  }

  for (const testCase of INVALID_CASES) {
    it(`${testCase.trigger} rejects an inconsistent line with 23514`, async () => {
      await run(async (tx) => {
        await testCase.seed(tx, TENANTS.a);
        await tx.query(testCase.mutate, [TENANTS.a]);
        await expect(
          withSavepoint(tx, "force_disposition", () => tx.query(force(testCase.trigger))),
        ).rejects.toMatchObject({ code: "23514" });
      });
    });
  }

  it("rejects a missing tenant context with 23514", async () => {
    await run(async (tx) => {
      await seedNormalized(tx, TENANTS.a);
      await tx.query("RESET app.tenant_id");

      // The disposition validator alone can pass vacuously when RLS hides
      // every row, so the matching tenant guard is forced by name too.
      await expect(
        withSavepoint(tx, "missing_context", () =>
          tx.query(
            force("staging.staging_sales_lines_disposition", "staging.tenant_context_guard"),
          ),
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });

  it("rejects a foreign tenant context with 23514", async () => {
    await run(async (tx) => {
      await seedNormalized(tx, TENANTS.a);
      await setTenantContext(tx, TENANTS.b);

      await expect(
        withSavepoint(tx, "foreign_context", () =>
          tx.query(
            force("staging.staging_sales_lines_disposition", "staging.tenant_context_guard"),
          ),
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });
});
