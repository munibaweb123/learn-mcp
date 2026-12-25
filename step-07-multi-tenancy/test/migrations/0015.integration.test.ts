import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTestConnectionString } from "../helpers/local-test-database";

const connectionString = localTestConnectionString();
const describeDatabase = connectionString ? describe : describe.skip;

describeDatabase("0015 order items and dispositions against the Neon test branch", () => {
  let client: Client;
  let demoNormalizedLine: {
    org_id: string;
    order_id: string;
    source_line_id: string;
    quantity: number;
    unit_price: string;
  };
  let demoOrder: { order_id: string };
  let otherOrder: { order_id: string };
  let demoProduct: { product_id: string; name_key: string };
  let demoMultiLine: {
    org_id: string;
    order_id: string;
    source_line_id: string;
    product_index: number;
  };
  let lineProduct: { product_id: string };
  let otherProduct: { product_id: string; name_key: string };
  let otherOrderForMulti: { order_id: string };
  let lineIdCounter = 0;

  beforeAll(async () => {
    client = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
      application_name: "learn-mcp-step-07-sales-order-items-test",
    });
    client.on("error", (error) => {
      const code = (error as { code?: string }).code;
      console.error("client error", error.name, code ?? "");
    });
    await client.connect();

    const normalized = await client.query(
      `SELECT ol.org_id, ol.order_id, ol.source_line_id::text AS source_line_id,
              ol.quantity, ol.unit_price::text AS unit_price
       FROM sales_2nf.order_lines ol
       WHERE ol.org_id = 'demo-company'
         AND (SELECT COUNT(*) FROM sales_2nf.line_products lp
              WHERE lp.org_id = ol.org_id AND lp.source_line_id = ol.source_line_id) = 1
       ORDER BY ol.source_line_id
       LIMIT 1`,
    );
    demoNormalizedLine = normalized.rows[0];

    const orders = await client.query(
      `SELECT order_id FROM sales.orders
       WHERE org_id = 'demo-company' AND order_id <> $1
       ORDER BY order_id
       LIMIT 2`,
      [demoNormalizedLine.order_id],
    );
    demoOrder = orders.rows[0];
    otherOrder = orders.rows[1];

    const product = await client.query(
      `SELECT product_id::text AS product_id, name_key
       FROM sales.products
       WHERE org_id = 'demo-company'
       ORDER BY product_id
       LIMIT 1`,
    );
    demoProduct = product.rows[0];

    const multi = await client.query(
      `SELECT ol.org_id, ol.order_id, ol.source_line_id::text AS source_line_id,
              (SELECT MAX(lp.product_index) FROM sales_2nf.line_products lp
               WHERE lp.org_id = ol.org_id AND lp.source_line_id = ol.source_line_id) AS product_index
       FROM sales_2nf.order_lines ol
       WHERE ol.org_id = 'demo-company'
         AND (SELECT COUNT(*) FROM sales_2nf.line_products lp
              WHERE lp.org_id = ol.org_id AND lp.source_line_id = ol.source_line_id) > 1
       ORDER BY ol.source_line_id
       LIMIT 1`,
    );
    demoMultiLine = multi.rows[0];

    const expectedProduct = await client.query(
      `SELECT p.product_id::text AS product_id
       FROM sales_2nf.line_products lp
       JOIN sales.products p
         ON p.org_id = lp.org_id AND p.name_key = lp.product_key
       WHERE lp.org_id = $1 AND lp.source_line_id = $2
       LIMIT 1`,
      [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
    );
    lineProduct = expectedProduct.rows[0];

    const anotherProduct = await client.query(
      `SELECT product_id::text AS product_id, name_key
       FROM sales.products
       WHERE org_id = 'demo-company' AND product_id <> $1
       ORDER BY product_id
       LIMIT 1`,
      [lineProduct.product_id],
    );
    otherProduct = anotherProduct.rows[0];

    const multiOrder = await client.query(
      `SELECT order_id FROM sales.orders
       WHERE org_id = 'demo-company' AND order_id <> $1
       ORDER BY order_id
       LIMIT 1`,
      [demoMultiLine.order_id],
    );
    otherOrderForMulti = multiOrder.rows[0];
  });

  afterAll(async () => {
    await client?.end().catch(() => {});
  });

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

  /**
   * Forces deferred constraint triggers to run without committing. The
   * transaction is always rolled back, even when the expected rejection does
   * not happen.
   */
  async function expectRejectedWhenChecked(
    work: () => Promise<unknown>,
    expected: { code: string; constraint?: string },
  ): Promise<void> {
    await client.query("BEGIN");
    try {
      await work();
      let caught: unknown;
      try {
        await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject(expected);
    } finally {
      await client.query("ROLLBACK");
    }
  }

  /** Forces deferred checks to run; the transaction always rolls back. */
  async function expectAcceptedWhenChecked(
    work: () => Promise<unknown>,
  ): Promise<void> {
    await client.query("BEGIN");
    try {
      await work();
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    } finally {
      await client.query("ROLLBACK");
    }
  }

  function nextLineId(): number {
    lineIdCounter += 1;
    return -Math.floor(Date.now() * 1_000) - lineIdCounter;
  }

  async function insertStagingLine(orgId: string, orderId: string): Promise<number> {
    const lineId = nextLineId();
    await client.query(
      `INSERT INTO staging.sales_lines
         (org_id, line_id, order_id, order_date, customer_name, customer_email,
          customer_city, unit_price, quantity)
       VALUES ($1, $2, $3, DATE '2026-01-01', 'Review User',
               'review@example.invalid', 'Review City', 10.00, 1)`,
      [orgId, lineId, orderId],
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

  it("creates the three 0015 tables", async () => {
    const result = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'sales'
         AND table_name = ANY($1::text[])
       ORDER BY table_name`,
      [["source_line_registry", "order_items", "unallocated_order_lines"]],
    );

    expect(result.rows.map((row) => row.table_name)).toEqual([
      "order_items",
      "source_line_registry",
      "unallocated_order_lines",
    ]);
  });

  it("declares organization-scoped composite primary keys", async () => {
    expect(await primaryKeyColumns("sales", "source_line_registry")).toEqual([
      "org_id",
      "source_line_id",
    ]);
    expect(await primaryKeyColumns("sales", "order_items")).toEqual([
      "org_id",
      "order_item_id", // 0018 replaced the original composite key.
    ]);
    expect(await primaryKeyColumns("sales", "unallocated_order_lines")).toEqual([
      "org_id",
      "source_line_id",
    ]);
  });

  it("puts org_id first in every 0015 foreign key", async () => {
    const result = await client.query(`
      SELECT c.conname, array_agg(a.attname::text ORDER BY k.ord) AS columns
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
      JOIN pg_attribute a
        ON a.attrelid = c.conrelid AND a.attnum = k.attnum
      WHERE c.contype = 'f'
        AND n.nspname = 'sales'
        AND t.relname IN ('source_line_registry', 'order_items', 'unallocated_order_lines')
      GROUP BY c.conname
      ORDER BY c.conname
    `);

    expect(result.rows.map((row) => row.conname)).toEqual([
      "order_items_order_fk",
      "order_items_product_fk",
      "order_items_registry_fk",
      "source_line_registry_source_fk",
      "unallocated_order_lines_order_fk",
      "unallocated_order_lines_registry_fk",
    ]);
    for (const row of result.rows) {
      expect(row.columns[0]).toBe("org_id");
    }
  });

  it("has the expected demo disposition counts", async () => {
    const result = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM sales.order_items WHERE org_id = 'demo-company') AS items,
        (SELECT COUNT(*)::int FROM sales.unallocated_order_lines WHERE org_id = 'demo-company') AS quarantined,
        (SELECT COUNT(*)::int FROM sales.source_line_registry WHERE org_id = 'demo-company') AS registry
    `);

    expect(result.rows[0]).toEqual({ items: 240, quarantined: 2, registry: 242 });
  });

  it("gives every source line exactly one disposition", async () => {
    const result = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM sales_2nf.order_lines ol
          WHERE NOT EXISTS (
            SELECT 1 FROM sales.source_line_registry r
            WHERE r.org_id = ol.org_id AND r.source_line_id = ol.source_line_id
          )) AS missing,
        (SELECT COUNT(*)::int FROM sales.source_line_registry r
          WHERE NOT EXISTS (
            SELECT 1 FROM sales_2nf.order_lines ol
            WHERE ol.org_id = r.org_id AND ol.source_line_id = r.source_line_id
          )) AS extra,
        (SELECT COUNT(*)::int FROM (
          SELECT org_id, source_line_id
          FROM sales.source_line_registry
          GROUP BY org_id, source_line_id
          HAVING COUNT(*) > 1
        ) d) AS duplicates,
        (SELECT COUNT(*)::int FROM sales.order_items i
          JOIN sales.unallocated_order_lines u
            ON u.org_id = i.org_id AND u.source_line_id = i.source_line_id) AS both
    `);

    expect(result.rows[0]).toEqual({
      missing: 0,
      extra: 0,
      duplicates: 0,
      both: 0,
    });
  });

  it("keeps each disposition consistent with its child", async () => {
    const result = await client.query(`
      SELECT COUNT(*)::int AS bad
      FROM sales.source_line_registry r
      LEFT JOIN sales.order_items i
        ON i.org_id = r.org_id AND i.source_line_id = r.source_line_id
      LEFT JOIN sales.unallocated_order_lines u
        ON u.org_id = r.org_id AND u.source_line_id = r.source_line_id
      WHERE (r.disposition = 'normalized'
             AND (i.source_line_id IS NULL OR u.source_line_id IS NOT NULL))
         OR (r.disposition = 'quarantined'
             AND (u.source_line_id IS NULL OR i.source_line_id IS NOT NULL))
    `);
    expect(result.rows[0].bad).toBe(0);
  });

  it("fails closed when a 2NF line has no product occurrence", async () => {
    await expectRejectedWhenChecked(async () => {
      const lineId = await insertStagingLine(demoNormalizedLine.org_id, demoOrder.order_id);
      await client.query(
        `INSERT INTO sales_2nf.order_lines
           (org_id, order_id, source_line_id, quantity, unit_price)
         VALUES ($1, $2, $3, 1, 10.00)`,
        [demoNormalizedLine.org_id, demoOrder.order_id, lineId],
      );
    }, { code: "23514" });
  });

  it("creates exactly one order item for every single-product line", async () => {
    const result = await client.query(`
      SELECT COUNT(*)::int AS violations
      FROM sales_2nf.order_lines ol
      WHERE (SELECT COUNT(*) FROM sales_2nf.line_products lp
             WHERE lp.org_id = ol.org_id AND lp.source_line_id = ol.source_line_id) = 1
        AND ((SELECT COUNT(*) FROM sales.order_items i
              WHERE i.org_id = ol.org_id AND i.source_line_id = ol.source_line_id) <> 1
          OR (SELECT COUNT(*) FROM sales.unallocated_order_lines u
              WHERE u.org_id = ol.org_id AND u.source_line_id = ol.source_line_id) <> 0)
    `);
    expect(result.rows[0].violations).toBe(0);
  });

  it("creates exactly one quarantine row for every multi-product line", async () => {
    const result = await client.query(`
      SELECT COUNT(*)::int AS violations
      FROM sales_2nf.order_lines ol
      WHERE (SELECT COUNT(*) FROM sales_2nf.line_products lp
             WHERE lp.org_id = ol.org_id AND lp.source_line_id = ol.source_line_id) > 1
        AND ((SELECT COUNT(*) FROM sales.unallocated_order_lines u
              WHERE u.org_id = ol.org_id AND u.source_line_id = ol.source_line_id) <> 1
          OR (SELECT COUNT(*) FROM sales.order_items i
              WHERE i.org_id = ol.org_id AND i.source_line_id = ol.source_line_id) <> 0)
    `);
    expect(result.rows[0].violations).toBe(0);
  });

  it("preserves the historical unit price and quantity", async () => {
    const result = await client.query(`
      SELECT COUNT(*)::int AS mismatches
      FROM sales.order_items i
      JOIN sales_2nf.order_lines ol
        ON ol.org_id = i.org_id AND ol.source_line_id = i.source_line_id
      WHERE i.unit_price <> ol.unit_price OR i.quantity <> ol.quantity
    `);
    expect(result.rows[0].mismatches).toBe(0);
  });

  it("reconciles quantity as 480 normalized + 3 quarantined = 483", async () => {
    const result = await client.query(`
      SELECT
        (SELECT COALESCE(SUM(quantity), 0)::int
         FROM sales.order_items
         WHERE org_id = 'demo-company') AS normalized,
        (SELECT COALESCE(SUM(ol.quantity), 0)::int
         FROM sales.unallocated_order_lines u
         JOIN sales_2nf.order_lines ol
           ON ol.org_id = u.org_id AND ol.source_line_id = u.source_line_id
         WHERE u.org_id = 'demo-company') AS quarantined,
        (SELECT COALESCE(SUM(quantity), 0)::int
         FROM sales_2nf.order_lines
         WHERE org_id = 'demo-company') AS total
    `);

    expect(result.rows[0]).toEqual({ normalized: 480, quarantined: 3, total: 483 });
  });

  it("rejects a missing disposition when deferred constraints are checked", async () => {
    await expectRejectedWhenChecked(async () => {
      await client.query(
        `DELETE FROM sales.order_items
         WHERE org_id = $1 AND source_line_id = $2`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
      );
    }, { code: "23514" });
  });

  it("rejects duplicate and conflicting dispositions", async () => {
    await expectRejectedInRollback(async () => {
      await client.query(
        `INSERT INTO sales.source_line_registry (org_id, source_line_id, disposition)
         VALUES ($1, $2, 'normalized')`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
      );
    }, { code: "23505", constraint: "source_line_registry_pkey" });

    await expectRejectedInRollback(async () => {
      await client.query(
        `INSERT INTO sales.order_items
           (org_id, order_id, source_line_id, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, 1, 10.00)`,
        [
          demoNormalizedLine.org_id,
          otherOrder.order_id,
          demoNormalizedLine.source_line_id,
          demoProduct.product_id,
        ],
      );
    }, { code: "23505", constraint: "order_items_source_line_key" });

    await expectRejectedInRollback(async () => {
      await client.query(
        `UPDATE sales.source_line_registry
         SET disposition = 'quarantined'
         WHERE org_id = $1 AND source_line_id = $2`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
      );
    }, { code: "23503", constraint: "order_items_registry_fk" });
  });

  it("validates the old identity when a registry key moves", async () => {
    await expectRejectedWhenChecked(async () => {
      await client.query(
        `DELETE FROM sales.order_items
         WHERE org_id = $1 AND source_line_id = $2`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
      );

      const movedTo = await insertStagingLine(
        demoNormalizedLine.org_id,
        demoOrder.order_id,
      );

      await client.query(
        `UPDATE sales.source_line_registry
         SET source_line_id = $3
         WHERE org_id = $1 AND source_line_id = $2`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id, movedTo],
      );
    }, { code: "23514" });
  });

  it("requires a disposition correction when product occurrences change", async () => {
    await expectRejectedWhenChecked(async () => {
      await client.query(
        `INSERT INTO staging.sales_line_products
           (org_id, line_id, product_index, product_name, product_category)
         VALUES ($1, $2, 2, $3, 'Review Category')`,
        [
          demoNormalizedLine.org_id,
          demoNormalizedLine.source_line_id,
          demoProduct.name_key,
        ],
      );
    }, { code: "23514" });
  });

  it("restricts deleting a staging source line", async () => {
    await expectRejectedInRollback(async () => {
      await client.query(
        `DELETE FROM staging.sales_lines
         WHERE org_id = $1 AND line_id = $2`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
      );
    }, { code: "23503" });
  });

  it("rejects a cross-organization registry reference", async () => {
    await expectRejectedInRollback(async () => {
      const otherOrg = `review-other-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
      await client.query(
        `INSERT INTO sales.source_line_registry (org_id, source_line_id, disposition)
         VALUES ($1, $2, 'normalized')`,
        [otherOrg, demoNormalizedLine.source_line_id],
      );
    }, { code: "23503", constraint: "source_line_registry_source_fk" });
  });

  it("rejects a cross-organization order reference in quarantine", async () => {
    await expectRejectedInRollback(async () => {
      const otherOrg = `review-other-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
      const lineId = await insertStagingLine(otherOrg, `OTHER-${Date.now()}`);

      await client.query(
        `INSERT INTO sales.source_line_registry (org_id, source_line_id, disposition)
         VALUES ($1, $2, 'quarantined')`,
        [otherOrg, lineId],
      );

      await client.query(
        `INSERT INTO sales.unallocated_order_lines
           (org_id, source_line_id, order_id, reason)
         VALUES ($1, $2, $3, 'multi_product_line')`,
        [otherOrg, lineId, demoOrder.order_id],
      );
    }, { code: "23503", constraint: "unallocated_order_lines_order_fk" });
  });

  it("rejects an order item pointing at another valid order", async () => {
    await expectRejectedWhenChecked(async () => {
      await client.query(
        `UPDATE sales.order_items
         SET order_id = $3
         WHERE org_id = $1 AND source_line_id = $2`,
        [
          demoNormalizedLine.org_id,
          demoNormalizedLine.source_line_id,
          otherOrder.order_id,
        ],
      );
    }, { code: "23514" });
  });

  it("rejects an order item pointing at another valid product", async () => {
    await expectRejectedWhenChecked(async () => {
      await client.query(
        `UPDATE sales.order_items
         SET product_id = $3
         WHERE org_id = $1 AND source_line_id = $2`,
        [
          demoNormalizedLine.org_id,
          demoNormalizedLine.source_line_id,
          otherProduct.product_id,
        ],
      );
    }, { code: "23514" });
  });

  it("rejects a quarantine row pointing at another valid order", async () => {
    await expectRejectedWhenChecked(async () => {
      await client.query(
        `UPDATE sales.unallocated_order_lines
         SET order_id = $3
         WHERE org_id = $1 AND source_line_id = $2`,
        [
          demoMultiLine.org_id,
          demoMultiLine.source_line_id,
          otherOrderForMulti.order_id,
        ],
      );
    }, { code: "23514" });
  });

  it("validates the NEW identity on a registry key move", async () => {
    await expectRejectedWhenChecked(async () => {
      await client.query(
        `DELETE FROM sales.order_items
         WHERE org_id = $1 AND source_line_id = $2`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
      );

      const newLine = await insertStagingLine(
        demoNormalizedLine.org_id,
        demoOrder.order_id,
      );
      await client.query(
        `INSERT INTO staging.sales_line_products
           (org_id, line_id, product_index, product_name, product_category)
         VALUES ($1, $2, 1, $3, 'Review Category')`,
        [demoNormalizedLine.org_id, newLine, demoProduct.name_key],
      );
      await client.query(
        `INSERT INTO sales_2nf.order_lines
           (org_id, order_id, source_line_id, quantity, unit_price)
         VALUES ($1, $2, $3, 1, 10.00)`,
        [demoNormalizedLine.org_id, demoOrder.order_id, newLine],
      );

      // Move A's registry to B, then restore A completely. A ends valid while
      // B has a registry and no child, so only the NEW identity can fail.
      await client.query(
        `UPDATE sales.source_line_registry
         SET source_line_id = $3
         WHERE org_id = $1 AND source_line_id = $2`,
        [
          demoNormalizedLine.org_id,
          demoNormalizedLine.source_line_id,
          newLine,
        ],
      );
      await client.query(
        `INSERT INTO sales.source_line_registry (org_id, source_line_id, disposition)
         VALUES ($1, $2, 'normalized')`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
      );
      await client.query(
        `INSERT INTO sales.order_items
           (org_id, order_id, source_line_id, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, 1, 10.00)`,
        [
          demoNormalizedLine.org_id,
          demoNormalizedLine.order_id,
          demoNormalizedLine.source_line_id,
          lineProduct.product_id,
        ],
      );
    }, { code: "23514" });
  });

  it("requires correction when a product occurrence is removed from a multi-product line", async () => {
    await expectRejectedWhenChecked(async () => {
      await client.query(
        `DELETE FROM staging.sales_line_products
         WHERE org_id = $1 AND line_id = $2
           AND product_index > (
             SELECT MIN(product_index)
             FROM staging.sales_line_products
             WHERE org_id = $1 AND line_id = $2
           )`,
        [demoMultiLine.org_id, demoMultiLine.source_line_id],
      );
    }, { code: "23514" });
  });

  it("validates a registry delete", async () => {
    await expectRejectedWhenChecked(async () => {
      await client.query(
        `DELETE FROM sales.order_items
         WHERE org_id = $1 AND source_line_id = $2`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
      );
      await client.query(
        `DELETE FROM sales.source_line_registry
         WHERE org_id = $1 AND source_line_id = $2`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
      );
    }, { code: "23514" });
  });

  it("validates a quarantine delete", async () => {
    await expectRejectedWhenChecked(async () => {
      await client.query(
        `DELETE FROM sales.unallocated_order_lines
         WHERE org_id = $1 AND source_line_id = $2`,
        [demoMultiLine.org_id, demoMultiLine.source_line_id],
      );
    }, { code: "23514" });
  });

  it("validates a sales_2nf order-line delete", async () => {
    await expectRejectedWhenChecked(async () => {
      await client.query(
        `DELETE FROM sales_2nf.line_products
         WHERE org_id = $1 AND source_line_id = $2`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
      );
      await client.query(
        `DELETE FROM sales_2nf.order_lines
         WHERE org_id = $1 AND source_line_id = $2`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
      );
    }, { code: "23514" });
  });

  it("rejects a staging product update that changes its normalized identity", async () => {
    await expectRejectedWhenChecked(async () => {
      await client.query(
        `UPDATE staging.sales_line_products
         SET product_name = $4
         WHERE org_id = $1 AND line_id = $2 AND product_index = $3`,
        [
          demoNormalizedLine.org_id,
          demoNormalizedLine.source_line_id,
          1,
          otherProduct.name_key,
        ],
      );
    }, { code: "23514" });
  });

  it("rejects a staging product update that changes its product index", async () => {
    await expectRejectedWhenChecked(async () => {
      await client.query(
        `UPDATE staging.sales_line_products
         SET product_index = 99
         WHERE org_id = $1 AND line_id = $2 AND product_index = $3`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id, 1],
      );
    }, { code: "23514" });
  });

  it("accepts a coordinated staging, 2NF, registry and child correction", async () => {
    await expectAcceptedWhenChecked(async () => {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [demoNormalizedLine.org_id]);
      await client.query(
        `INSERT INTO staging.sales_line_products
           (org_id, line_id, product_index, product_name, product_category)
         VALUES ($1, $2, 2, $3, 'Review Category')`,
        [
          demoNormalizedLine.org_id,
          demoNormalizedLine.source_line_id,
          demoProduct.name_key,
        ],
      );
      await client.query(
        `INSERT INTO sales_2nf.line_products
           (org_id, order_id, source_line_id, product_index, product_key)
         VALUES ($1, $2, $3, 2, $4)`,
        [
          demoNormalizedLine.org_id,
          demoNormalizedLine.order_id,
          demoNormalizedLine.source_line_id,
          demoProduct.name_key,
        ],
      );
      await client.query(
        `DELETE FROM sales.order_items
         WHERE org_id = $1 AND source_line_id = $2`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
      );
      await client.query(
        `UPDATE sales.source_line_registry
         SET disposition = 'quarantined'
         WHERE org_id = $1 AND source_line_id = $2`,
        [demoNormalizedLine.org_id, demoNormalizedLine.source_line_id],
      );
      await client.query(
        `INSERT INTO sales.unallocated_order_lines
           (org_id, source_line_id, order_id, reason)
         VALUES ($1, $2, $3, 'multi_product_line')`,
        [
          demoNormalizedLine.org_id,
          demoNormalizedLine.source_line_id,
          demoNormalizedLine.order_id,
        ],
      );
    });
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
