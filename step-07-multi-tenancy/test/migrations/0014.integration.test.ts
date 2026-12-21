import { readFileSync } from "node:fs";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTestConnectionString } from "../helpers/local-test-database";

const connectionString = localTestConnectionString();
const describeDatabase = connectionString ? describe : describe.skip;

/** The real validation block from 0014, not a reimplementation. */
function readValidationSql(): string {
  const sql = readFileSync(
    "db/migrations/0014_sales_3nf_reference_and_orders.sql",
    "utf8",
  );
  const match = sql.match(/DO \$\$[\s\S]*?END \$\$;/);
  if (!match) throw new Error("0014 validation block was not found");
  return match[0];
}

describeDatabase("0014 sales 3NF reference and orders against the Neon test branch", () => {
  let client: Client;
  let demoCustomer: {
    org_id: string;
    customer_id: string;
    email_key: string;
    display_name: string;
    city: string;
  };
  let demoProduct: {
    org_id: string;
    product_id: string;
    name_key: string;
    category_id: string;
  };

  beforeAll(async () => {
    client = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
      application_name: "learn-mcp-step-07-sales-3nf-test",
    });
    client.on("error", (error) => {
      const code = (error as { code?: string }).code;
      console.error("client error", error.name, code ?? "");
    });
    await client.connect();

    const customerResult = await client.query(
      `SELECT org_id, customer_id::text AS customer_id, email_key,
              display_name, city
       FROM sales.customers
       WHERE org_id = 'demo-company'
       ORDER BY customer_id
       LIMIT 1`,
    );
    demoCustomer = customerResult.rows[0];

    const productResult = await client.query(
      `SELECT org_id, product_id::text AS product_id, name_key,
              category_id::text AS category_id
       FROM sales.products
       WHERE org_id = 'demo-company'
       ORDER BY product_id
       LIMIT 1`,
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

  it("creates the four 0014 tables", async () => {
    const result = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'sales'
         AND table_name = ANY($1::text[])
       ORDER BY table_name`,
      [["customers", "categories", "products", "orders"]],
    );

    expect(result.rows.map((row) => row.table_name)).toEqual([
      "categories",
      "customers",
      "orders",
      "products",
    ]);
  });

  it("declares organization-scoped composite primary keys", async () => {
    expect(await primaryKeyColumns("sales", "customers")).toEqual([
      "org_id",
      "customer_id",
    ]);
    expect(await primaryKeyColumns("sales", "categories")).toEqual([
      "org_id",
      "category_id",
    ]);
    expect(await primaryKeyColumns("sales", "products")).toEqual([
      "org_id",
      "product_id",
    ]);
    expect(await primaryKeyColumns("sales", "orders")).toEqual([
      "org_id",
      "order_id",
    ]);
  });

  it("puts org_id first in the tenant-scoped foreign keys", async () => {
    const result = await client.query(`
      SELECT c.conname, array_agg(a.attname::text ORDER BY k.ord) AS columns
      FROM pg_constraint c
      JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
      JOIN pg_attribute a
        ON a.attrelid = c.conrelid AND a.attnum = k.attnum
      WHERE c.contype = 'f'
        AND c.connamespace = 'sales'::regnamespace
        AND c.conname IN ('products_category_fk', 'orders_customer_fk')
      GROUP BY c.conname
      ORDER BY c.conname
    `);

    expect(result.rows.map((row) => row.conname)).toEqual([
      "orders_customer_fk",
      "products_category_fk",
    ]);
    for (const row of result.rows) {
      expect(row.columns[0]).toBe("org_id");
    }
  });

  it("has the expected demo entity counts", async () => {
    const result = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM sales.customers WHERE org_id = 'demo-company') AS customers,
        (SELECT COUNT(*)::int FROM sales.categories WHERE org_id = 'demo-company') AS categories,
        (SELECT COUNT(*)::int FROM sales.products WHERE org_id = 'demo-company') AS products,
        (SELECT COUNT(*)::int FROM sales.orders WHERE org_id = 'demo-company') AS orders
    `);

    expect(result.rows[0]).toEqual({
      customers: 4,
      categories: 5,
      products: 5,
      orders: 242,
    });
  });

  it("normalizes customer email and rejects a conflicting name", async () => {
    const normalized = await client.query(`
      SELECT COUNT(*)::int AS mismatches
      FROM sales.customers
      WHERE email_key <> lower(btrim(email_key))
         OR email_key ~ '[[:space:]]'
         OR position('@' IN email_key) <= 1
    `);
    expect(normalized.rows[0].mismatches).toBe(0);

    await expectRejectedInRollback(async () => {
      await client.query(
        `INSERT INTO sales_2nf.order_headers
           (org_id, order_id, order_date, customer_name, customer_email, customer_city)
         VALUES ($1, $2, DATE '2026-01-01', 'Conflicting Name', $3, $4)`,
        [
          demoCustomer.org_id,
          `REVIEW-3NF-NAME-${Date.now()}`,
          demoCustomer.email_key,
          demoCustomer.city,
        ],
      );
      await client.query(readValidationSql());
    }, { code: "P0001" });
  });

  it("rejects a conflicting city for one normalized customer email", async () => {
    await expectRejectedInRollback(async () => {
      await client.query(
        `INSERT INTO sales_2nf.order_headers
           (org_id, order_id, order_date, customer_name, customer_email, customer_city)
         VALUES ($1, $2, DATE '2026-01-01', $3, $4, 'A Different City')`,
        [
          demoCustomer.org_id,
          `REVIEW-3NF-CITY-${Date.now()}`,
          demoCustomer.display_name,
          demoCustomer.email_key,
        ],
      );
      await client.query(readValidationSql());
    }, { code: "P0001" });
  });

  it("accepts an email case variant with consistent name and city", async () => {
    await withRollback(async () => {
      await client.query(
        `INSERT INTO sales_2nf.order_headers
           (org_id, order_id, order_date, customer_name, customer_email, customer_city)
         VALUES ($1, $2, DATE '2026-01-01', $3, $4, $5)`,
        [
          demoCustomer.org_id,
          `REVIEW-3NF-CASE-${Date.now()}`,
          demoCustomer.display_name,
          demoCustomer.email_key.toUpperCase(),
          demoCustomer.city,
        ],
      );

      await expect(client.query(readValidationSql())).resolves.toBeDefined();
    });
  });

  it("keeps product and category identities consistent", async () => {
    const result = await client.query(`
      SELECT COUNT(*)::int AS mismatches
      FROM sales.products p
      JOIN sales_2nf.product_catalog pc
        ON pc.org_id = p.org_id AND pc.product_key = p.name_key
      JOIN sales.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE c.name_key <>
            lower(btrim(regexp_replace(pc.product_category, '[[:space:]]+', ' ', 'g')))
    `);
    expect(result.rows[0].mismatches).toBe(0);

    const normalized = await client.query(`
      SELECT COUNT(*)::int AS mismatches
      FROM sales.categories
      WHERE name_key <> lower(btrim(regexp_replace(name_key, '[[:space:]]+', ' ', 'g')))
         OR name_key = ''
    `);
    expect(normalized.rows[0].mismatches).toBe(0);
  });

  it("normalizes equivalent category names to one tenant-scoped identity", async () => {
    await withRollback(async () => {
      const orgId = `review-category-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
      const variants = ["  Review   Category ", "review category", "REVIEW CATEGORY"];

      const normalized = await client.query(
        `SELECT COUNT(DISTINCT lower(btrim(regexp_replace(v, '[[:space:]]+', ' ', 'g'))))::int AS distinct_keys
         FROM unnest($1::text[]) AS v`,
        [variants],
      );
      expect(normalized.rows[0].distinct_keys).toBe(1);

      await client.query(
        `INSERT INTO sales.categories (org_id, name_key, display_name)
         VALUES ($1, 'review category', 'Review Category')`,
        [orgId],
      );

      await expect(
        client.query(
          `INSERT INTO sales.categories (org_id, name_key, display_name)
           VALUES ($1, 'review category', '  Review   Category ')`,
          [orgId],
        ),
      ).rejects.toMatchObject({ code: "23505", constraint: "categories_name_key" });
    });
  });

  it("reconciles every source entity in both directions", async () => {
    const result = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM (
          SELECT DISTINCT org_id, lower(btrim(customer_email))
          FROM sales_2nf.order_headers
        ) s) AS source_customers,
        (SELECT COUNT(*)::int FROM sales.customers) AS destination_customers,
        (SELECT COUNT(*)::int FROM sales_2nf.order_headers h
          WHERE NOT EXISTS (
            SELECT 1 FROM sales.customers c
            WHERE c.org_id = h.org_id
              AND c.email_key = lower(btrim(h.customer_email))
          )) AS missing_customers,
        (SELECT COUNT(*)::int FROM sales.customers c
          WHERE NOT EXISTS (
            SELECT 1 FROM sales_2nf.order_headers h
            WHERE h.org_id = c.org_id
              AND lower(btrim(h.customer_email)) = c.email_key
          )) AS extra_customers,
        (SELECT COUNT(*)::int FROM (
          SELECT DISTINCT org_id,
            lower(btrim(regexp_replace(product_category, '[[:space:]]+', ' ', 'g')))
          FROM sales_2nf.product_catalog
        ) s) AS source_categories,
        (SELECT COUNT(*)::int FROM sales.categories) AS destination_categories,
        (SELECT COUNT(*)::int FROM sales_2nf.product_catalog pc
          WHERE NOT EXISTS (
            SELECT 1 FROM sales.categories c
            WHERE c.org_id = pc.org_id
              AND c.name_key =
                  lower(btrim(regexp_replace(pc.product_category, '[[:space:]]+', ' ', 'g')))
          )) AS missing_categories,
        (SELECT COUNT(*)::int FROM sales.categories c
          WHERE NOT EXISTS (
            SELECT 1 FROM sales_2nf.product_catalog pc
            WHERE pc.org_id = c.org_id
              AND lower(btrim(regexp_replace(pc.product_category, '[[:space:]]+', ' ', 'g'))) = c.name_key
          )) AS extra_categories,
        (SELECT COUNT(*)::int FROM sales_2nf.product_catalog) AS source_products,
        (SELECT COUNT(*)::int FROM sales.products) AS destination_products,
        (SELECT COUNT(*)::int FROM sales_2nf.product_catalog pc
          WHERE NOT EXISTS (
            SELECT 1 FROM sales.products p
            WHERE p.org_id = pc.org_id AND p.name_key = pc.product_key
          )) AS missing_products,
        (SELECT COUNT(*)::int FROM sales.products p
          WHERE NOT EXISTS (
            SELECT 1 FROM sales_2nf.product_catalog pc
            WHERE pc.org_id = p.org_id AND pc.product_key = p.name_key
          )) AS extra_products,
        (SELECT COUNT(*)::int FROM sales_2nf.order_headers) AS source_orders,
        (SELECT COUNT(*)::int FROM sales.orders) AS destination_orders,
        (SELECT COUNT(*)::int FROM sales_2nf.order_headers h
          WHERE NOT EXISTS (
            SELECT 1 FROM sales.orders o
            WHERE o.org_id = h.org_id AND o.order_id = h.order_id
          )) AS missing_orders,
        (SELECT COUNT(*)::int FROM sales.orders o
          WHERE NOT EXISTS (
            SELECT 1 FROM sales_2nf.order_headers h
            WHERE h.org_id = o.org_id AND h.order_id = o.order_id
          )) AS extra_orders
    `);

    const row = result.rows[0];
    expect(row.source_customers).toBe(row.destination_customers);
    expect(row.source_categories).toBe(row.destination_categories);
    expect(row.source_products).toBe(row.destination_products);
    expect(row.source_orders).toBe(row.destination_orders);
    expect(row.missing_customers).toBe(0);
    expect(row.extra_customers).toBe(0);
    expect(row.missing_categories).toBe(0);
    expect(row.extra_categories).toBe(0);
    expect(row.missing_products).toBe(0);
    expect(row.extra_products).toBe(0);
    expect(row.missing_orders).toBe(0);
    expect(row.extra_orders).toBe(0);
  });

  it("keeps the quarantined orders as order headers", async () => {
    const result = await client.query(`
      SELECT COUNT(*)::int AS orders
      FROM sales.orders
      WHERE org_id = 'demo-company'
        AND order_id IN ('ORD-MULTI-001', 'ORD-MULTI-002')
    `);
    expect(result.rows[0].orders).toBe(2);

    const mismatches = await client.query(`
      SELECT COUNT(*)::int AS mismatches
      FROM sales.orders o
      JOIN sales_2nf.order_headers h
        ON h.org_id = o.org_id AND h.order_id = o.order_id
      WHERE o.org_id = 'demo-company'
        AND o.order_id IN ('ORD-MULTI-001', 'ORD-MULTI-002')
        AND o.order_date <> h.order_date
    `);
    expect(mismatches.rows[0].mismatches).toBe(0);
  });

  it("keeps every destination order date equal to its source header", async () => {
    const result = await client.query(`
      SELECT COUNT(*)::int AS mismatches
      FROM sales.orders o
      JOIN sales_2nf.order_headers h
        ON h.org_id = o.org_id AND h.order_id = o.order_id
      WHERE o.order_date <> h.order_date
    `);
    expect(result.rows[0].mismatches).toBe(0);
  });

  it("rejects cross-organization customer references", async () => {
    await expectRejectedInRollback(async () => {
      const otherOrg = `review-other-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;

      await client.query(
        `INSERT INTO sales.orders (org_id, order_id, order_date, customer_id)
         VALUES ($1, $2, DATE '2026-01-01', $3)`,
        [otherOrg, `CROSS-ORG-ORDER-${Date.now()}`, demoCustomer.customer_id],
      );
    }, { code: "23503", constraint: "orders_customer_fk" });
  });

  it("rejects cross-organization category references", async () => {
    await expectRejectedInRollback(async () => {
      const otherOrg = `review-other-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;

      await client.query(
        `INSERT INTO sales.products (org_id, name_key, display_name, category_id)
         VALUES ($1, $2, 'Cross Org Product', $3)`,
        [
          otherOrg,
          `cross-org-product-${Date.now()}`,
          demoProduct.category_id,
        ],
      );
    }, { code: "23503", constraint: "products_category_fk" });
  });

  it("leaves staging and sales_2nf data unchanged", async () => {
    const result = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM staging.flat_sales) AS flat_sales,
        (SELECT COUNT(*)::int FROM staging.sales_lines) AS sales_lines,
        (SELECT COUNT(*)::int FROM staging.sales_line_products) AS sales_line_products,
        (SELECT COUNT(*)::int FROM sales_2nf.order_headers) AS order_headers,
        (SELECT COUNT(*)::int FROM sales_2nf.order_lines) AS order_lines,
        (SELECT COUNT(*)::int FROM sales_2nf.line_products) AS line_products,
        (SELECT COUNT(*)::int FROM sales_2nf.product_catalog) AS product_catalog
    `);

    expect(result.rows[0]).toEqual({
      flat_sales: 242,
      sales_lines: 242,
      sales_line_products: 244,
      order_headers: 242,
      order_lines: 242,
      line_products: 244,
      product_catalog: 5,
    });
  });
});
