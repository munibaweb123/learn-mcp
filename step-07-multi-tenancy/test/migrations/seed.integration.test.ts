import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_TEST_DATABASE, localTestConnectionString } from "../helpers/local-test-database";
import {
  runSeedDemoSales,
  SeedConflictError,
  type SeedQueryClient,
} from "../../src/sales-store";

const connectionString = localTestConnectionString();
const describeDatabase = connectionString ? describe : describe.skip;

const TARGET_ORG = "seed-it-p1340-review";
const DEMO_ORG = "demo-company";

const COPIED_TABLES = [
  "staging.flat_sales",
  "staging.sales_lines",
  "staging.sales_line_products",
  "sales_2nf.order_headers",
  "sales_2nf.order_lines",
  "sales_2nf.line_products",
  "sales_2nf.product_catalog",
  "sales.customers",
  "sales.categories",
  "sales.products",
  "sales.orders",
  "sales.source_line_registry",
  "sales.order_items",
  "sales.unallocated_order_lines",
] as const;

const CLEANUP_ORDER = [
  "sales.order_items",
  "sales.unallocated_order_lines",
  "sales.source_line_registry",
  "sales_2nf.line_products",
  "sales_2nf.order_lines",
  "sales_2nf.product_catalog",
  "sales_2nf.order_headers",
  "sales.orders",
  "sales.products",
  "sales.categories",
  "sales.customers",
  "staging.sales_line_products",
  "staging.sales_lines",
  "staging.flat_sales",
] as const;

describeDatabase("isolated demo-sales seed", () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
      application_name: "learn-mcp-step-07-seed-integration-test",
    });
    client.on("error", (error) => {
      const code = (error as { code?: string }).code;
      console.error("client error", error.name, code ?? "");
    });
    await client.connect();
  });

  afterAll(async () => {
    // Cleanup belongs only to the test that proved the target was empty.
    await client?.end().catch(() => {});
  });

  async function countsFor(orgId: string): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const table of COPIED_TABLES) {
      const result = await client.query(
        `SELECT COUNT(*)::int AS n FROM ${table} WHERE org_id = $1`,
        [orgId],
      );
      counts[table] = result.rows[0].n;
    }
    return counts;
  }

  async function hashesFor(orgId: string): Promise<Record<string, string>> {
    const hashes: Record<string, string> = {};
    for (const table of COPIED_TABLES) {
      const result = await client.query(
        `SELECT md5(COALESCE(string_agg(row_to_json(t)::text, '|' ORDER BY row_to_json(t)::text), '')) AS hash
         FROM (SELECT * FROM ${table} WHERE org_id = $1) t`,
        [orgId],
      );
      hashes[table] = result.rows[0].hash;
    }
    return hashes;
  }

  // The legacy owner-only copy predates migration 0021. Exercise it with
  // the target context required by deferred validators, local to each write.
  const seedClient: SeedQueryClient = {
    async query(text, values) {
      const result = await client.query(text, values);
      if (text === "BEGIN") {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [TARGET_ORG]);
      }
      return result;
    },
  };

  async function cleanup(): Promise<void> {
    await seedClient.query("BEGIN");
    try {
      for (const table of CLEANUP_ORDER) {
        await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [TARGET_ORG]);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }

  it("previews, seeds, repeats, detects a conflict and cleans up", async () => {
    const identity = await client.query("SELECT current_database() AS db");
    expect(identity.rows[0].db).toBe(LOCAL_TEST_DATABASE);

    expect(Object.values(await countsFor(TARGET_ORG))).toEqual(new Array(COPIED_TABLES.length).fill(0));

    try {
      // A. Preview
      const preview = await runSeedDemoSales(
        seedClient,
        TARGET_ORG,
        { confirm: false },
      );
      expect(preview.dryRun).toBe(true);
      expect(preview.conflict).toBe(false);
      expect(preview.alreadySeeded).toBe(false);
      expect(Object.values(await countsFor(TARGET_ORG))).toEqual(new Array(COPIED_TABLES.length).fill(0));

      // B. Confirmed seed
      const seeded = await runSeedDemoSales(
        seedClient,
        TARGET_ORG,
        { confirm: true },
      );
      expect(seeded.dryRun).toBe(false);
      expect(seeded.alreadySeeded).toBe(false);

      const afterSeed = await countsFor(TARGET_ORG);
      expect(afterSeed["staging.flat_sales"]).toBe(242);
      expect(afterSeed["staging.sales_lines"]).toBe(242);
      expect(afterSeed["staging.sales_line_products"]).toBe(244);
      expect(afterSeed["sales_2nf.order_headers"]).toBe(242);
      expect(afterSeed["sales_2nf.order_lines"]).toBe(242);
      expect(afterSeed["sales_2nf.line_products"]).toBe(244);
      expect(afterSeed["sales_2nf.product_catalog"]).toBe(5);
      expect(afterSeed["sales.source_line_registry"]).toBe(242);
      expect(afterSeed["sales.order_items"]).toBe(240);
      expect(afterSeed["sales.unallocated_order_lines"]).toBe(2);
      expect(afterSeed).toEqual(await countsFor(DEMO_ORG));

      const demoCounts = await client.query(`
        SELECT
          (SELECT COUNT(*)::int FROM sales.customers WHERE org_id = $1) AS customers,
          (SELECT COUNT(*)::int FROM sales.categories WHERE org_id = $1) AS categories,
          (SELECT COUNT(*)::int FROM sales.products WHERE org_id = $1) AS products,
          (SELECT COUNT(*)::int FROM sales.orders WHERE org_id = $1) AS orders
      `, [DEMO_ORG]);
      const targetCounts = await client.query(`
        SELECT
          (SELECT COUNT(*)::int FROM sales.customers WHERE org_id = $1) AS customers,
          (SELECT COUNT(*)::int FROM sales.categories WHERE org_id = $1) AS categories,
          (SELECT COUNT(*)::int FROM sales.products WHERE org_id = $1) AS products,
          (SELECT COUNT(*)::int FROM sales.orders WHERE org_id = $1) AS orders
      `, [TARGET_ORG]);
      expect(targetCounts.rows[0]).toEqual(demoCounts.rows[0]);
      expect(demoCounts.rows[0]).toMatchObject({ customers: 4, categories: 5, products: 5, orders: 242 });

      const quantity = await client.query(`
        SELECT
          (SELECT COALESCE(SUM(quantity), 0)::int FROM sales.order_items WHERE org_id = $1) AS normalized,
          (SELECT COALESCE(SUM(ol.quantity), 0)::int
           FROM sales.unallocated_order_lines u
           JOIN sales_2nf.order_lines ol
             ON ol.org_id = u.org_id AND ol.source_line_id = u.source_line_id
           WHERE u.org_id = $1) AS quarantined,
          (SELECT COALESCE(SUM(quantity), 0)::int FROM sales_2nf.order_lines WHERE org_id = $1) AS total
      `, [TARGET_ORG]);
      expect(quantity.rows[0]).toEqual({ normalized: 480, quarantined: 3, total: 483 });

      const relationships = await client.query(`
        SELECT
          (SELECT COUNT(*)::int FROM sales.source_line_registry r
            LEFT JOIN sales.order_items i
              ON i.org_id = r.org_id AND i.source_line_id = r.source_line_id
            LEFT JOIN sales.unallocated_order_lines u
              ON u.org_id = r.org_id AND u.source_line_id = r.source_line_id
            WHERE r.org_id = $1
              AND ((r.disposition = 'normalized'
                    AND (i.source_line_id IS NULL OR u.source_line_id IS NOT NULL))
                OR (r.disposition = 'quarantined'
                    AND (u.source_line_id IS NULL OR i.source_line_id IS NOT NULL)))) AS bad_dispositions,
          (SELECT COUNT(*)::int FROM sales.order_items i
            JOIN staging.sales_lines l
              ON l.org_id = i.org_id AND l.line_id = i.source_line_id
            WHERE i.org_id = $1 AND i.order_id <> l.order_id) AS bad_item_orders,
          (SELECT COUNT(*)::int FROM sales.order_items i
            JOIN sales.products p
              ON p.org_id = i.org_id AND p.product_id = i.product_id
            WHERE i.org_id = $1
              AND p.name_key <> (
                SELECT lower(btrim(regexp_replace(sp.product_name, '[[:space:]]+', ' ', 'g')))
                FROM staging.sales_line_products sp
                WHERE sp.org_id = i.org_id AND sp.line_id = i.source_line_id
                LIMIT 1
              )) AS bad_item_products,
          (SELECT COUNT(*)::int FROM sales_2nf.order_lines ol
            WHERE ol.org_id = $1
              AND NOT EXISTS (
                SELECT 1 FROM staging.sales_lines l
                WHERE l.org_id = ol.org_id
                  AND l.line_id = ol.source_line_id
                  AND l.order_id = ol.order_id
              )) AS bad_2nf_lines,
          (SELECT COUNT(*)::int FROM sales_2nf.line_products lp
            WHERE lp.org_id = $1
              AND (NOT EXISTS (
                SELECT 1 FROM sales_2nf.order_lines ol
                WHERE ol.org_id = lp.org_id
                  AND ol.order_id = lp.order_id
                  AND ol.source_line_id = lp.source_line_id
              ) OR NOT EXISTS (
                SELECT 1 FROM sales_2nf.product_catalog pc
                WHERE pc.org_id = lp.org_id AND pc.product_key = lp.product_key
              ))) AS bad_2nf_products
      `, [TARGET_ORG]);
      expect(relationships.rows[0]).toEqual({
        bad_dispositions: 0,
        bad_item_orders: 0,
        bad_item_products: 0,
        bad_2nf_lines: 0,
        bad_2nf_products: 0,
      });

      // C. Repeat seed
      const countsBeforeRepeat = await countsFor(TARGET_ORG);
      const hashesBeforeRepeat = await hashesFor(TARGET_ORG);
      const repeated = await runSeedDemoSales(
        seedClient,
        TARGET_ORG,
        { confirm: true },
      );
      expect(repeated.alreadySeeded).toBe(true);
      expect(await countsFor(TARGET_ORG)).toEqual(countsBeforeRepeat);
      expect(await hashesFor(TARGET_ORG)).toEqual(hashesBeforeRepeat);

      // D. Controlled conflict
      await client.query(
        `INSERT INTO sales.customers (org_id, email_key, display_name, city)
         VALUES ($1, 'seed-conflict@example.invalid', 'Seed Conflict', 'Review City')`,
        [TARGET_ORG],
      );

      await expect(
        runSeedDemoSales(seedClient, TARGET_ORG, {
          confirm: true,
        }),
      ).rejects.toBeInstanceOf(SeedConflictError);

      const afterConflict = await countsFor(TARGET_ORG);
      expect(afterConflict["sales.customers"]).toBe(5);
      expect(afterConflict["sales.orders"]).toBe(242);
      expect(afterConflict["sales.order_items"]).toBe(240);
    } finally {
      // E. Cleanup, always, for this organization only.
      await cleanup();
    }

    expect(Object.values(await countsFor(TARGET_ORG))).toEqual(new Array(COPIED_TABLES.length).fill(0));
  }, 120_000);
});
