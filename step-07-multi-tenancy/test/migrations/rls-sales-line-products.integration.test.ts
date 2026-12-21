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
 * RLS proof for staging.sales_line_products as step07_rls_test.
 *
 * The table is a child of staging.sales_lines, so every transaction first
 * seeds one parent line per tenant through the already-tested parent table.
 * Each test runs in one transaction that is always rolled back.
 *
 * The deferred triggers on this table (tenant_context_guard and
 * staging_sales_line_products_disposition) are deliberately not forced: a
 * rolled-back transaction never reaches them, and this phase proves RLS
 * isolation, not the disposition validator.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-line-products-a", b: "rls-line-products-b" };

// Explicit parent line ids: one per tenant, stable across every assertion.
const LINE_IDS: Record<string, number> = {
  [TENANTS.a]: 7001,
  [TENANTS.b]: 7002,
};

const PRODUCT_INDEX = 1;

const INSERT_PARENT_LINE = `
  INSERT INTO staging.sales_lines (
    org_id, line_id, order_id, order_date, customer_name, customer_email, customer_city,
    unit_price, quantity
  ) VALUES ($1, $2, $3, '2026-01-15', 'RLS Parent', $4, 'Lahore', 10, 1)
`;

const INSERT_PRODUCT = `
  INSERT INTO staging.sales_line_products (
    org_id, line_id, product_index, product_name, product_category
  ) VALUES ($1, $2, $3, 'RLS Product', 'Hardware')
`;

const COUNT_PRODUCTS = `
  SELECT count(*)::int AS n
  FROM staging.sales_line_products
  WHERE org_id = $1
`;

function lineId(orgId: string): number {
  const id = LINE_IDS[orgId];
  if (id === undefined) throw new Error("The parent line fixture is missing.");
  return id;
}

async function seedParentLines(tx: RlsQuery): Promise<void> {
  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);
    await tx.query(INSERT_PARENT_LINE, [
      orgId,
      lineId(orgId),
      `ORD-${orgId}-PARENT`,
      `parent-${orgId}@example.test`,
    ]);
  }
}

async function insertProduct(tx: RlsQuery, orgId: string): Promise<void> {
  await tx.query(INSERT_PRODUCT, [orgId, lineId(orgId), PRODUCT_INDEX]);
}

async function countProducts(tx: RlsQuery, orgId: string): Promise<number> {
  const result = await tx.query(COUNT_PRODUCTS, [orgId]);
  return Number(result.rows[0]?.n);
}

async function updateProducts(tx: RlsQuery, orgId: string): Promise<number> {
  const result = await tx.query(
    `UPDATE staging.sales_line_products
     SET product_name = 'Updated Product'
     WHERE org_id = $1
     RETURNING 1`,
    [orgId],
  );
  return result.rows.length;
}

async function moveOrg(tx: RlsQuery, from: string, to: string): Promise<number> {
  const result = await tx.query(
    `UPDATE staging.sales_line_products
     SET org_id = $2
     WHERE org_id = $1
     RETURNING 1`,
    [from, to],
  );
  return result.rows.length;
}

async function removeProducts(tx: RlsQuery, orgId: string): Promise<number> {
  const result = await tx.query(
    `DELETE FROM staging.sales_line_products
     WHERE org_id = $1
     RETURNING 1`,
    [orgId],
  );
  return result.rows.length;
}

/** One rollback-safe transaction with both tenants' parent lines seeded. */
async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, async (tx) => {
      await seedParentLines(tx);
      await work(tx);
    });
  });
}

/** Inserts one product row for each tenant, each under its own context. */
async function seedProducts(tx: RlsQuery): Promise<void> {
  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);
    await insertProduct(tx, orgId);
  }
}

describeRls("staging.sales_line_products RLS as step07_rls_test", () => {
  it("isolates SELECT by tenant context", async () => {
    await run(async (tx) => {
      await seedProducts(tx);

      await setTenantContext(tx, TENANTS.a);
      expect(await countProducts(tx, TENANTS.a)).toBe(1);
      expect(await countProducts(tx, TENANTS.b)).toBe(0);

      await clearTenantContext(tx);
      expect(await countProducts(tx, TENANTS.a)).toBe(0);
      expect(await countProducts(tx, TENANTS.b)).toBe(0);
    });
  });

  it("accepts an own-tenant insert and rejects a foreign one", async () => {
    await run(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      await insertProduct(tx, TENANTS.a);
      expect(await countProducts(tx, TENANTS.a)).toBe(1);

      await expect(
        withSavepoint(tx, "insert_foreign", () => insertProduct(tx, TENANTS.b)),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("updates an own-tenant row, hides a foreign one and rejects an org change", async () => {
    await run(async (tx) => {
      await seedProducts(tx);

      await setTenantContext(tx, TENANTS.a);
      expect(await updateProducts(tx, TENANTS.a)).toBe(1);
      expect(await updateProducts(tx, TENANTS.b)).toBe(0);

      await expect(
        withSavepoint(tx, "move_org", () => moveOrg(tx, TENANTS.a, TENANTS.b)),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("deletes an own-tenant row but not a foreign one", async () => {
    await run(async (tx) => {
      await seedProducts(tx);

      await setTenantContext(tx, TENANTS.a);
      expect(await removeProducts(tx, TENANTS.b)).toBe(0);
      expect(await removeProducts(tx, TENANTS.a)).toBe(1);
    });
  });
});
