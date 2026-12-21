import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTestConnectionString } from "../helpers/local-test-database";

const connectionString = localTestConnectionString();
const describeDatabase = connectionString ? describe : describe.skip;

/** The real validation block from 0002, not a reimplementation. */
function readValidationSql(): string {
  const sql = readFileSync("db/migrations/0002_flat_sales_1nf.sql", "utf8");
  const match = sql.match(/DO \$\$[\s\S]*?END \$\$;/);
  if (!match) throw new Error("0002 validation block was not found");
  return match[0];
}

describeDatabase("1NF migration against the Neon test branch", () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
      application_name: "learn-mcp-step-07-1nf-test",
    });
    client.on("error", (error) => {
      const code = (error as { code?: string }).code;
      console.error("client error", error.name, code ?? "");
    });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end().catch(() => {});
  });

  it("has the expected parent and child row counts", async () => {
    const result = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM staging.flat_sales) AS flat_rows,
        (SELECT COUNT(*)::int FROM staging.sales_lines) AS line_rows,
        (SELECT COUNT(*)::int FROM staging.sales_line_products) AS product_rows
    `);

    expect(result.rows[0]).toEqual({
      flat_rows: 242,
      line_rows: 242,
      product_rows: 244,
    });
  });

  it("pairs each product with the category in the same position", async () => {
    const result = await client.query(`
      SELECT
        l.order_id,
        p.product_index,
        p.product_name,
        p.product_category
      FROM staging.sales_line_products p
      JOIN staging.sales_lines l
        ON l.org_id = p.org_id AND l.line_id = p.line_id
      WHERE l.order_id IN ('ORD-MULTI-001', 'ORD-MULTI-002')
      ORDER BY l.order_id, p.product_index
    `);

    expect(result.rows).toEqual([
      {
        order_id: "ORD-MULTI-001",
        product_index: 1,
        product_name: "Desk Lamp",
        product_category: "Lighting",
      },
      {
        order_id: "ORD-MULTI-001",
        product_index: 2,
        product_name: "Notebook",
        product_category: "Office",
      },
      {
        order_id: "ORD-MULTI-002",
        product_index: 1,
        product_name: "USB Cable",
        product_category: "Electronics",
      },
      {
        order_id: "ORD-MULTI-002",
        product_index: 2,
        product_name: "Water Bottle",
        product_category: "Lifestyle",
      },
    ]);
  });

  it("preserves quantities and organizations on the parent rows", async () => {
    const result = await client.query(`
      SELECT
        (SELECT COALESCE(SUM(quantity), 0)::int FROM staging.flat_sales) AS raw_quantity,
        (SELECT COALESCE(SUM(quantity), 0)::int FROM staging.sales_lines) AS line_quantity,
        (SELECT COUNT(DISTINCT org_id)::int FROM staging.flat_sales) AS raw_orgs,
        (SELECT COUNT(DISTINCT org_id)::int FROM staging.sales_lines) AS line_orgs,
        (SELECT COUNT(DISTINCT org_id)::int FROM staging.sales_line_products) AS product_orgs
    `);

    expect(result.rows[0]).toEqual({
      raw_quantity: expect.any(Number),
      line_quantity: expect.any(Number),
      raw_orgs: expect.any(Number),
      line_orgs: expect.any(Number),
      product_orgs: expect.any(Number),
    });
    expect(result.rows[0].raw_quantity).toBe(result.rows[0].line_quantity);
    expect(result.rows[0].raw_orgs).toBe(result.rows[0].line_orgs);
    expect(result.rows[0].raw_orgs).toBe(result.rows[0].product_orgs);
  });

  it("preserves each parent's price and quantity from its source row", async () => {
    const result = await client.query(`
      SELECT COUNT(*)::int AS mismatches
      FROM staging.sales_lines l
      JOIN staging.flat_sales f
        ON f.org_id = l.org_id AND f.row_id = l.line_id
      WHERE l.unit_price IS DISTINCT FROM f.unit_price
         OR l.quantity IS DISTINCT FROM f.quantity
    `);

    expect(result.rows[0].mismatches).toBe(0);
  });

  it("has no leftover comma-separated product or category values", async () => {
    const result = await client.query(`
      SELECT COUNT(*)::int AS bad_values
      FROM staging.sales_line_products
      WHERE product_name LIKE '%,%' OR product_category LIKE '%,%'
    `);

    expect(result.rows[0].bad_values).toBe(0);
  });

  it("has a matching parent for every child", async () => {
    const result = await client.query(`
      SELECT COUNT(*)::int AS orphans
      FROM staging.sales_line_products p
      LEFT JOIN staging.sales_lines l
        ON l.org_id = p.org_id AND l.line_id = p.line_id
      WHERE l.line_id IS NULL
    `);

    expect(result.rows[0].orphans).toBe(0);
  });

  it("has the composite primary key and parent foreign key", async () => {
    const result = await client.query(`
      SELECT contype::text AS type
      FROM pg_constraint
      WHERE conrelid = 'staging.sales_line_products'::regclass
      ORDER BY contype
    `);

    const types = result.rows.map((row) => row.type);
    expect(types).toContain("p");
    expect(types).toContain("f");
  });

  it("records the migration checksum", async () => {
    const localChecksum = createHash("sha256")
      .update(readFileSync("db/migrations/0002_flat_sales_1nf.sql", "utf8"), "utf8")
      .digest("hex");

    const result = await client.query(
      `SELECT checksum FROM schema_migrations WHERE filename = '0002_flat_sales_1nf.sql'`,
    );

    expect(result.rows[0]?.checksum).toBe(localChecksum);
  });

  it("trims product and category values", async () => {
    const result = await client.query(`
      SELECT COUNT(*)::int AS untrimmed
      FROM staging.sales_line_products
      WHERE product_name <> btrim(product_name)
         OR product_category <> btrim(product_category)
    `);

    expect(result.rows[0].untrimmed).toBe(0);
  });

  it("declares the parent composite primary key", async () => {
    const result = await client.query(`
      SELECT kcu.column_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
       AND tc.table_schema = kcu.table_schema
       AND tc.table_name = kcu.table_name
      WHERE tc.table_schema = 'staging'
        AND tc.table_name = 'sales_lines'
        AND tc.constraint_type = 'PRIMARY KEY'
      ORDER BY kcu.ordinal_position
    `);

    expect(result.rows.map((row) => row.column_name)).toEqual(["org_id", "line_id"]);
  });

  it("scopes two organizations and rejects a cross-organization child", async () => {
    const unique = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
    const orgA = `review-a-${unique}`;
    const orgB = `review-b-${unique}`;
    const base = -Math.floor(Date.now() * 1_000);
    const lineA = base - 1;
    const lineB = base - 2;

    await client.query("BEGIN");
    try {
      for (const [orgId, lineId, orderId] of [
        [orgA, lineA, `REVIEW-A-${unique}`],
        [orgB, lineB, `REVIEW-B-${unique}`],
      ] as const) {
        await client.query(
          `INSERT INTO staging.sales_lines
             (org_id, line_id, order_id, order_date, customer_name, customer_email, customer_city, unit_price, quantity)
           VALUES ($1, $2, $3, DATE '2026-01-01', 'Review User', 'review@example.invalid', 'Review City', 10.00, 1)`,
          [orgId, lineId, orderId],
        );
        await client.query(
          `INSERT INTO staging.sales_line_products
             (org_id, line_id, product_index, product_name, product_category)
           VALUES ($1, $2, 1, 'Review Product', 'Review Category')`,
          [orgId, lineId],
        );
      }

      const counts = await client.query(
        `SELECT org_id, COUNT(*)::int AS count
         FROM staging.sales_line_products
         WHERE org_id = ANY($1::text[])
         GROUP BY org_id
         ORDER BY org_id`,
        [[orgA, orgB]],
      );
      expect(counts.rows).toEqual([
        { org_id: orgA, count: 1 },
        { org_id: orgB, count: 1 },
      ]);

      let crossOrganizationError: unknown;
      try {
        await client.query(
          `INSERT INTO staging.sales_line_products
             (org_id, line_id, product_index, product_name, product_category)
           VALUES ($1, $2, 1, 'Cross Org', 'Cross Org')`,
          [orgA, lineB],
        );
      } catch (error) {
        crossOrganizationError = error;
      }

      expect((crossOrganizationError as { code?: string }).code).toBe("23503");
    } finally {
      await client.query("ROLLBACK");
    }

    const leftovers = await client.query(
      `SELECT COUNT(*)::int AS count
       FROM staging.sales_lines
       WHERE org_id = ANY($1::text[])`,
      [[orgA, orgB]],
    );
    expect(leftovers.rows[0].count).toBe(0);
  });

  it.each([
    {
      label: "an empty product value",
      productName: "Desk Lamp, ",
      productCategory: "Lighting, Office",
    },
    {
      label: "an empty category value",
      productName: "Desk Lamp, Notebook",
      productCategory: "Lighting, ",
    },
    {
      label: "mismatched product/category counts",
      productName: "Desk Lamp, Notebook",
      productCategory: "Lighting",
    },
  ])("rejects $label without leaving a row behind", async ({ productName, productCategory }) => {
    const rowId = -Math.floor(Date.now() * 1_000) - Math.floor(Math.random() * 1_000);
    const validationSql = readValidationSql();

    await client.query("BEGIN");
    try {
      await client.query(
        `INSERT INTO staging.flat_sales
           (row_id, org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity)
         VALUES ($1, 'review-invalid', 'REVIEW-INVALID', DATE '2026-01-01', 'Review User', 'review@example.invalid', 'Review City', $2, $3, 10.00, 1)`,
        [rowId, productName, productCategory],
      );

      await expect(client.query(validationSql)).rejects.toMatchObject({ code: "P0001" });
    } finally {
      await client.query("ROLLBACK");
    }

    const leftovers = await client.query(
      `SELECT COUNT(*)::int AS count FROM staging.flat_sales WHERE row_id = $1`,
      [rowId],
    );
    expect(leftovers.rows[0].count).toBe(0);
  });
});
