import { readFileSync } from "node:fs";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTestConnectionString } from "../helpers/local-test-database";

const connectionString = localTestConnectionString();
const describeDatabase = connectionString ? describe : describe.skip;

/** The real validation block from 0013, not a reimplementation. */
function readValidationSql(): string {
  const sql = readFileSync(
    "db/migrations/0013_sales_2nf_intermediate.sql",
    "utf8",
  );
  const match = sql.match(/DO \$\$[\s\S]*?END \$\$;/);
  if (!match) throw new Error("0013 validation block was not found");
  return match[0];
}

/** The real product-catalog insert from 0013, not a reimplementation. */
function readCatalogInsertSql(): string {
  const sql = readFileSync(
    "db/migrations/0013_sales_2nf_intermediate.sql",
    "utf8",
  );
  const match = sql.match(/INSERT INTO sales_2nf\.product_catalog[\s\S]*?;/);
  if (!match) throw new Error("0013 product catalog insert was not found");
  return match[0];
}

describeDatabase("0013 sales 2NF intermediate against the Neon test branch", () => {
  let client: Client;
  let demoLine: { org_id: string; order_id: string; source_line_id: string };
  let demoOrder: {
    order_id: string;
    order_date: string;
    customer_name: string;
    customer_email: string;
    customer_city: string;
  };
  let demoProduct: { product_name: string; product_category: string };
  let lineIdCounter = 0;

  beforeAll(async () => {
    client = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
      application_name: "learn-mcp-step-07-sales-2nf-test",
    });
    client.on("error", (error) => {
      const code = (error as { code?: string }).code;
      console.error("client error", error.name, code ?? "");
    });
    await client.connect();

    const lineResult = await client.query(
      `SELECT org_id, order_id, line_id::text AS source_line_id
       FROM staging.sales_lines
       WHERE org_id = 'demo-company'
       ORDER BY line_id
       LIMIT 1`,
    );
    demoLine = lineResult.rows[0];

    const orderResult = await client.query(
      `SELECT order_id, order_date::text AS order_date, customer_name,
              customer_email, customer_city
       FROM staging.sales_lines
       WHERE org_id = $1 AND order_id = $2
       ORDER BY line_id
       LIMIT 1`,
      [demoLine.org_id, demoLine.order_id],
    );
    demoOrder = orderResult.rows[0];

    const productResult = await client.query(
      `SELECT btrim(product_name) AS product_name,
              btrim(product_category) AS product_category
       FROM staging.sales_line_products
       WHERE org_id = $1
       ORDER BY line_id, product_index
       LIMIT 1`,
      [demoLine.org_id],
    );
    demoProduct = productResult.rows[0];
  });

  afterAll(async () => {
    await client?.end().catch(() => {});
  });

  async function withRollback(work: () => Promise<void>): Promise<void> {
    await client.query("BEGIN");
    try {
      await work();
    } finally {
      await client.query("ROLLBACK");
    }
  }

  async function expectRejectedInRollback(
    work: () => Promise<unknown>,
    expected: { code: string; constraint?: string },
  ): Promise<void> {
    await client.query("BEGIN");
    try {
      let caught: unknown;
      try {
        await work();
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject(expected);
    } finally {
      await client.query("ROLLBACK");
    }
  }

  function nextLineId(): number {
    lineIdCounter += 1;
    return -Math.floor(Date.now() * 1_000) - lineIdCounter;
  }

  type StagingLineOverrides = {
    orgId?: string;
    orderId: string;
    orderDate: string;
    customerName: string;
    customerEmail: string;
    customerCity: string;
    productName: string;
    productCategory: string;
  };

  /** One staging line with one product occurrence, in the demo org by default. */
  async function insertStagingLineWithProduct(
    overrides: StagingLineOverrides,
  ): Promise<number> {
    const lineId = nextLineId();
    const orgId = overrides.orgId ?? demoLine.org_id;

    await client.query(
      `INSERT INTO staging.sales_lines
         (org_id, line_id, order_id, order_date, customer_name, customer_email,
          customer_city, unit_price, quantity)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7, 10.00, 1)`,
      [
        orgId,
        lineId,
        overrides.orderId,
        overrides.orderDate,
        overrides.customerName,
        overrides.customerEmail,
        overrides.customerCity,
      ],
    );

    await client.query(
      `INSERT INTO staging.sales_line_products
         (org_id, line_id, product_index, product_name, product_category)
       VALUES ($1, $2, 1, $3, $4)`,
      [orgId, lineId, overrides.productName, overrides.productCategory],
    );

    return lineId;
  }

  async function primaryKeyColumns(
    schema: string,
    table: string,
  ): Promise<string[]> {
    const result = await client.query(
      `SELECT kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name = tc.constraint_name
        AND kcu.constraint_schema = tc.constraint_schema
        AND kcu.table_schema = tc.table_schema
        AND kcu.table_name = tc.table_name
       WHERE tc.constraint_type = 'PRIMARY KEY'
         AND tc.table_schema = $1
         AND tc.table_name = $2
       ORDER BY kcu.ordinal_position`,
      [schema, table],
    );
    return result.rows.map((row) => String(row.column_name));
  }

  it("has the expected demo row counts", async () => {
    const result = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM sales_2nf.order_headers WHERE org_id = 'demo-company') AS headers,
        (SELECT COUNT(*)::int FROM sales_2nf.order_lines WHERE org_id = 'demo-company') AS lines,
        (SELECT COUNT(*)::int FROM sales_2nf.line_products WHERE org_id = 'demo-company') AS occurrences,
        (SELECT COUNT(*)::int FROM sales_2nf.product_catalog WHERE org_id = 'demo-company') AS catalog
    `);

    expect(result.rows[0]).toEqual({
      headers: 242,
      lines: 242,
      occurrences: 244,
      catalog: 5,
    });
  });

  it("declares organization-scoped composite primary keys", async () => {
    expect(await primaryKeyColumns("sales_2nf", "order_headers")).toEqual([
      "org_id",
      "order_id",
    ]);
    expect(await primaryKeyColumns("sales_2nf", "order_lines")).toEqual([
      "org_id",
      "order_id",
      "source_line_id",
    ]);
    expect(await primaryKeyColumns("sales_2nf", "line_products")).toEqual([
      "org_id",
      "order_id",
      "source_line_id",
      "product_index",
    ]);
    expect(await primaryKeyColumns("sales_2nf", "product_catalog")).toEqual([
      "org_id",
      "product_key",
    ]);
  });

  it("puts org_id first in every composite foreign key", async () => {
    const result = await client.query(`
      SELECT c.conname, array_agg(a.attname::text ORDER BY k.ord) AS columns
      FROM pg_constraint c
      JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
      JOIN pg_attribute a
        ON a.attrelid = c.conrelid AND a.attnum = k.attnum
      WHERE c.contype = 'f'
        AND c.connamespace = 'sales_2nf'::regnamespace
      GROUP BY c.conname
      ORDER BY c.conname
    `);

    expect(result.rows.map((row) => row.conname)).toEqual([
      "line_products_catalog_fk",
      "line_products_line_fk",
      "order_lines_order_fk",
      "order_lines_source_fk",
    ]);
    for (const row of result.rows) {
      expect(row.columns[0]).toBe("org_id");
    }
  });

  it("keeps every source line and product occurrence as provenance", async () => {
    const lineResult = await client.query(`
      SELECT COUNT(*)::int AS mismatches
      FROM sales_2nf.order_lines ol
      LEFT JOIN staging.sales_lines s
        ON s.org_id = ol.org_id AND s.line_id = ol.source_line_id
      WHERE s.line_id IS NULL
         OR s.order_id <> ol.order_id
         OR s.quantity <> ol.quantity
         OR s.unit_price <> ol.unit_price
    `);
    expect(lineResult.rows[0].mismatches).toBe(0);

    const productResult = await client.query(`
      SELECT COUNT(*)::int AS mismatches
      FROM sales_2nf.line_products lp
      LEFT JOIN staging.sales_line_products p
        ON p.org_id = lp.org_id
       AND p.line_id = lp.source_line_id
       AND p.product_index = lp.product_index
      WHERE p.line_id IS NULL
         OR lp.product_key <>
            lower(btrim(regexp_replace(p.product_name, '[[:space:]]+', ' ', 'g')))
    `);
    expect(productResult.rows[0].mismatches).toBe(0);

    const headerResult = await client.query(`
      SELECT COUNT(*)::int AS mismatches
      FROM sales_2nf.order_headers h
      LEFT JOIN staging.sales_lines s
        ON s.org_id = h.org_id AND s.order_id = h.order_id
      WHERE s.line_id IS NULL
         OR s.order_date <> h.order_date
         OR s.customer_name <> h.customer_name
         OR s.customer_email <> h.customer_email
         OR s.customer_city <> h.customer_city
    `);
    expect(headerResult.rows[0].mismatches).toBe(0);
  });

  it("preserves all 244 product occurrences", async () => {
    const result = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM sales_2nf.line_products WHERE org_id = 'demo-company') AS kept,
        (SELECT COUNT(*)::int FROM staging.sales_line_products WHERE org_id = 'demo-company') AS source
    `);

    expect(result.rows[0]).toEqual({ kept: 244, source: 244 });
  });

  it("preserves both multi-product lines with their line facts", async () => {
    const result = await client.query(`
      SELECT
        s.order_id,
        COUNT(*)::int AS products,
        MIN(s.quantity)::int AS quantity,
        MIN(s.unit_price)::text AS unit_price
      FROM staging.sales_lines s
      JOIN sales_2nf.order_lines ol
        ON ol.org_id = s.org_id AND ol.source_line_id = s.line_id
      JOIN sales_2nf.line_products lp
        ON lp.org_id = ol.org_id
       AND lp.order_id = ol.order_id
       AND lp.source_line_id = ol.source_line_id
      WHERE s.org_id = 'demo-company'
        AND s.order_id IN ('ORD-MULTI-001', 'ORD-MULTI-002')
      GROUP BY s.order_id
      ORDER BY s.order_id
    `);

    expect(result.rows).toEqual([
      {
        order_id: "ORD-MULTI-001",
        products: 2,
        quantity: 2,
        unit_price: "4850.00",
      },
      {
        order_id: "ORD-MULTI-002",
        products: 2,
        quantity: 1,
        unit_price: "2100.00",
      },
    ]);
  });

  it("covers every source row in both directions", async () => {
    const result = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM staging.sales_lines) AS source_lines,
        (SELECT COUNT(*)::int FROM sales_2nf.order_lines) AS destination_lines,
        (SELECT COUNT(*)::int FROM staging.sales_lines s
          WHERE NOT EXISTS (
            SELECT 1 FROM sales_2nf.order_lines ol
            WHERE ol.org_id = s.org_id AND ol.source_line_id = s.line_id
          )) AS missing_lines,
        (SELECT COUNT(*)::int FROM sales_2nf.order_lines ol
          WHERE NOT EXISTS (
            SELECT 1 FROM staging.sales_lines s
            WHERE s.org_id = ol.org_id AND s.line_id = ol.source_line_id
          )) AS extra_lines,
        (SELECT COUNT(*)::int FROM staging.sales_line_products) AS source_products,
        (SELECT COUNT(*)::int FROM sales_2nf.line_products) AS destination_products,
        (SELECT COUNT(*)::int FROM staging.sales_line_products p
          WHERE NOT EXISTS (
            SELECT 1 FROM sales_2nf.line_products lp
            WHERE lp.org_id = p.org_id
              AND lp.source_line_id = p.line_id
              AND lp.product_index = p.product_index
          )) AS missing_products,
        (SELECT COUNT(*)::int FROM sales_2nf.line_products lp
          WHERE NOT EXISTS (
            SELECT 1 FROM staging.sales_line_products p
            WHERE p.org_id = lp.org_id
              AND p.line_id = lp.source_line_id
              AND p.product_index = lp.product_index
          )) AS extra_products
    `);

    const row = result.rows[0];
    expect(row.source_lines).toBe(row.destination_lines);
    expect(row.source_products).toBe(row.destination_products);
    expect(row.missing_lines).toBe(0);
    expect(row.extra_lines).toBe(0);
    expect(row.missing_products).toBe(0);
    expect(row.extra_products).toBe(0);
  });

  it("merges case and whitespace variants into one product identity", async () => {
    await withRollback(async () => {
      const orgId = `review-variants-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;

      await insertStagingLineWithProduct({
        orgId,
        orderId: `REVIEW-VARIANT-A-${Date.now()}`,
        orderDate: "2026-01-01",
        customerName: "Variant User",
        customerEmail: "variant@example.invalid",
        customerCity: "Variant City",
        productName: "  Zeta  Widget ",
        productCategory: "Review Category",
      });

      await insertStagingLineWithProduct({
        orgId,
        orderId: `REVIEW-VARIANT-B-${Date.now()}`,
        orderDate: "2026-01-01",
        customerName: "Variant User",
        customerEmail: "variant@example.invalid",
        customerCity: "Variant City",
        productName: "zeta widget",
        productCategory: "Review Category",
      });

      // Run the exact catalog statement against a clean catalog inside this
      // rollback, so the variants are the only rows for the new org.
      await client.query("DELETE FROM sales_2nf.line_products");
      await client.query("DELETE FROM sales_2nf.product_catalog");
      await client.query(readCatalogInsertSql());

      const result = await client.query(
        `SELECT product_key, display_name
         FROM sales_2nf.product_catalog
         WHERE org_id = $1
         ORDER BY product_key`,
        [orgId],
      );

      expect(result.rows).toEqual([
        { product_key: "zeta widget", display_name: "Zeta  Widget" },
      ]);
    });
  });

  it("rejects conflicting order dates", async () => {
    await expectRejectedInRollback(async () => {
      await insertStagingLineWithProduct({
        orderId: demoOrder.order_id,
        orderDate: "1999-01-01",
        customerName: demoOrder.customer_name,
        customerEmail: demoOrder.customer_email,
        customerCity: demoOrder.customer_city,
        productName: demoProduct.product_name,
        productCategory: demoProduct.product_category,
      });
      await client.query(readValidationSql());
    }, { code: "P0001" });
  });

  it("rejects conflicting customer attributes on one order", async () => {
    await expectRejectedInRollback(async () => {
      await insertStagingLineWithProduct({
        orderId: demoOrder.order_id,
        orderDate: demoOrder.order_date,
        customerName: "A Different Customer",
        customerEmail: demoOrder.customer_email,
        customerCity: demoOrder.customer_city,
        productName: demoProduct.product_name,
        productCategory: demoProduct.product_category,
      });
      await client.query(readValidationSql());
    }, { code: "P0001" });
  });

  it("rejects one product mapping to multiple categories", async () => {
    await expectRejectedInRollback(async () => {
      await insertStagingLineWithProduct({
        orderId: `REVIEW-MULTI-CATEGORY-${Date.now()}`,
        orderDate: "2026-01-01",
        customerName: "Review User",
        customerEmail: "review@example.invalid",
        customerCity: "Review City",
        productName: demoProduct.product_name,
        productCategory: "Not The Real Category",
      });
      await client.query(readValidationSql());
    }, { code: "P0001" });
  });

  const blankCases: Array<{
    label: string;
    overrides: Partial<StagingLineOverrides>;
  }> = [
    { label: "order ID", overrides: { orderId: "   " } },
    { label: "customer name", overrides: { customerName: "   " } },
    { label: "customer email", overrides: { customerEmail: "   " } },
    { label: "customer city", overrides: { customerCity: "   " } },
  ];

  it.each(blankCases)("rejects a blank $label", async ({ overrides }) => {
    await expectRejectedInRollback(async () => {
      await insertStagingLineWithProduct({
        orderId: `REVIEW-BLANK-${Date.now()}-${Math.random()}`,
        orderDate: "2026-01-01",
        customerName: "Review User",
        customerEmail: "review@example.invalid",
        customerCity: "Review City",
        productName: demoProduct.product_name,
        productCategory: demoProduct.product_category,
        ...overrides,
      });
      await client.query(readValidationSql());
    }, { code: "P0001" });
  });

  it("rejects conflicting names for one normalized customer email", async () => {
    await expectRejectedInRollback(async () => {
      await insertStagingLineWithProduct({
        orderId: `REVIEW-EMAIL-NAME-A-${Date.now()}`,
        orderDate: "2026-01-01",
        customerName: "Case User",
        customerEmail: "Case.User@Example.com",
        customerCity: "Review City",
        productName: demoProduct.product_name,
        productCategory: demoProduct.product_category,
      });
      await insertStagingLineWithProduct({
        orderId: `REVIEW-EMAIL-NAME-B-${Date.now()}`,
        orderDate: "2026-01-01",
        customerName: "Different Name",
        customerEmail: "  case.user@example.COM ",
        customerCity: "Review City",
        productName: demoProduct.product_name,
        productCategory: demoProduct.product_category,
      });
      await client.query(readValidationSql());
    }, { code: "P0001" });
  });

  it("rejects conflicting cities for one normalized customer email", async () => {
    await expectRejectedInRollback(async () => {
      await insertStagingLineWithProduct({
        orderId: `REVIEW-EMAIL-CITY-A-${Date.now()}`,
        orderDate: "2026-01-01",
        customerName: "Case User",
        customerEmail: "Case.User@Example.com",
        customerCity: "Review City",
        productName: demoProduct.product_name,
        productCategory: demoProduct.product_category,
      });
      await insertStagingLineWithProduct({
        orderId: `REVIEW-EMAIL-CITY-B-${Date.now()}`,
        orderDate: "2026-01-01",
        customerName: "Case User",
        customerEmail: "  case.user@example.COM ",
        customerCity: "Another City",
        productName: demoProduct.product_name,
        productCategory: demoProduct.product_category,
      });
      await client.query(readValidationSql());
    }, { code: "P0001" });
  });

  it("accepts one normalized customer email with consistent name and city", async () => {
    await withRollback(async () => {
      await insertStagingLineWithProduct({
        orderId: `REVIEW-EMAIL-OK-A-${Date.now()}`,
        orderDate: "2026-01-01",
        customerName: "Case User",
        customerEmail: "Case.User@Example.com",
        customerCity: "Review City",
        productName: demoProduct.product_name,
        productCategory: demoProduct.product_category,
      });
      await insertStagingLineWithProduct({
        orderId: `REVIEW-EMAIL-OK-B-${Date.now()}`,
        orderDate: "2026-01-01",
        customerName: "Case User",
        customerEmail: "  case.user@example.COM ",
        customerCity: "Review City",
        productName: demoProduct.product_name,
        productCategory: demoProduct.product_category,
      });

      await expect(client.query(readValidationSql())).resolves.toBeDefined();
    });
  });

  it("rejects an order with two different customers", async () => {
    await expectRejectedInRollback(async () => {
      const orderId = `REVIEW-TWO-CUSTOMERS-${Date.now()}`;

      await insertStagingLineWithProduct({
        orderId,
        orderDate: "2026-01-01",
        customerName: "First Customer",
        customerEmail: "first@example.invalid",
        customerCity: "Review City",
        productName: demoProduct.product_name,
        productCategory: demoProduct.product_category,
      });
      await insertStagingLineWithProduct({
        orderId,
        orderDate: "2026-01-01",
        customerName: "Second Customer",
        customerEmail: "second@example.invalid",
        customerCity: "Review City",
        productName: demoProduct.product_name,
        productCategory: demoProduct.product_category,
      });
      await client.query(readValidationSql());
    }, { code: "P0001" });
  });

  it("rejects a cross-organization order header reference independently", async () => {
    await expectRejectedInRollback(async () => {
      const otherOrg = `review-other-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
      const otherOrder = `CROSS-ORG-ORDER-${Date.now()}`;

      const lineId = await insertStagingLineWithProduct({
        orgId: otherOrg,
        orderId: otherOrder,
        orderDate: "2026-01-01",
        customerName: "Other User",
        customerEmail: "other@example.invalid",
        customerCity: "Other City",
        productName: demoProduct.product_name,
        productCategory: demoProduct.product_category,
      });

      await client.query(
        `INSERT INTO sales_2nf.order_headers
           (org_id, order_id, order_date, customer_name, customer_email, customer_city)
         VALUES ($1, $2, DATE '2026-01-01', 'Other User',
                 'other@example.invalid', 'Other City')`,
        [otherOrg, otherOrder],
      );

      // The staging line exists in otherOrg, so only the order header key fails.
      await client.query(
        `INSERT INTO sales_2nf.order_lines
           (org_id, order_id, source_line_id, quantity, unit_price)
         VALUES ($1, $2, $3, 1, 10.00)`,
        [otherOrg, demoOrder.order_id, lineId],
      );
    }, { code: "23503", constraint: "order_lines_order_fk" });
  });

  it("rejects a cross-organization product catalog reference independently", async () => {
    await expectRejectedInRollback(async () => {
      const otherOrg = `review-other-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
      const otherOrder = `CROSS-ORG-PRODUCT-${Date.now()}`;

      const lineId = await insertStagingLineWithProduct({
        orgId: otherOrg,
        orderId: otherOrder,
        orderDate: "2026-01-01",
        customerName: "Other User",
        customerEmail: "other@example.invalid",
        customerCity: "Other City",
        productName: demoProduct.product_name,
        productCategory: demoProduct.product_category,
      });

      await client.query(
        `INSERT INTO sales_2nf.order_headers
           (org_id, order_id, order_date, customer_name, customer_email, customer_city)
         VALUES ($1, $2, DATE '2026-01-01', 'Other User',
                 'other@example.invalid', 'Other City')`,
        [otherOrg, otherOrder],
      );

      await client.query(
        `INSERT INTO sales_2nf.order_lines
           (org_id, order_id, source_line_id, quantity, unit_price)
         VALUES ($1, $2, $3, 1, 10.00)`,
        [otherOrg, otherOrder, lineId],
      );

      const productKey = await client.query(
        `SELECT product_key
         FROM sales_2nf.product_catalog
         WHERE org_id = 'demo-company'
         ORDER BY product_key
         LIMIT 1`,
      );

      // The line exists in otherOrg, so only the product catalog key fails.
      await client.query(
        `INSERT INTO sales_2nf.line_products
           (org_id, order_id, source_line_id, product_index, product_key)
         VALUES ($1, $2, $3, 1, $4)`,
        [otherOrg, otherOrder, lineId, productKey.rows[0].product_key],
      );
    }, { code: "23503", constraint: "line_products_catalog_fk" });
  });

  it("leaves staging unchanged after the rollback-based checks", async () => {
    await withRollback(async () => {
      const result = await client.query(`
        SELECT COUNT(*)::int AS lines
        FROM staging.sales_lines
        WHERE org_id = 'demo-company'
      `);
      expect(result.rows[0].lines).toBe(242);
    });
  });
});
