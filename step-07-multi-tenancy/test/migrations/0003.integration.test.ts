import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTestConnectionString } from "../helpers/local-test-database";

const connectionString = localTestConnectionString();
const describeDatabase = connectionString ? describe : describe.skip;

describeDatabase("0003 identity sources against the Neon test branch", () => {
  let client: Client;
  let line: { org_id: string; line_id: string };
  let product: { org_id: string; line_id: string; product_index: number };

  beforeAll(async () => {
    client = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
      application_name: "learn-mcp-step-07-identity-sources-test",
    });
    client.on("error", (error) => {
      const code = (error as { code?: string }).code;
      console.error("client error", error.name, code ?? "");
    });
    await client.connect();

    const lineResult = await client.query(
      `SELECT org_id, line_id::text AS line_id
       FROM staging.sales_lines
       ORDER BY line_id
       LIMIT 1`,
    );
    line = lineResult.rows[0];

    const productResult = await client.query(
      `SELECT org_id, line_id::text AS line_id, product_index
       FROM staging.sales_line_products
       WHERE org_id = $1 AND line_id = $2
       ORDER BY product_index
       LIMIT 1`,
      [line.org_id, line.line_id],
    );
    product = productResult.rows[0];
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

  async function insertCustomerSource(
    overrides: {
      org_id?: string;
      source_table?: string;
      source_line_id?: string;
      source_product_index?: number | null;
      candidate_key?: string;
      display_values?: unknown;
      provenance?: unknown;
    } = {},
  ) {
    const row = {
      org_id: line.org_id,
      source_table: "staging.sales_lines",
      source_line_id: line.line_id,
      source_product_index: null,
      candidate_key: "review:customer",
      display_values: { name: "Review Customer" },
      provenance: { source: "integration-test" },
      ...overrides,
    };

    return client.query(
      `INSERT INTO identity.identity_sources
         (org_id, entity_type, source_table, source_line_id, source_product_index,
          candidate_key, candidate_key_version, display_values, provenance)
       VALUES ($1, 'customer', $2, $3, $4, $5, 'v1', $6::jsonb, $7::jsonb)`,
      [
        row.org_id,
        row.source_table,
        row.source_line_id,
        row.source_product_index,
        row.candidate_key,
        JSON.stringify(row.display_values),
        JSON.stringify(row.provenance),
      ],
    );
  }

  async function insertProductSource(
    overrides: {
      org_id?: string;
      source_table?: string;
      source_line_id?: string;
      source_product_index?: number | null;
      candidate_key?: string;
      display_values?: unknown;
      provenance?: unknown;
    } = {},
  ) {
    const row = {
      org_id: product.org_id,
      source_table: "staging.sales_line_products",
      source_line_id: product.line_id,
      source_product_index: product.product_index,
      candidate_key: "review:product",
      display_values: { product_name: "Review Product" },
      provenance: { source: "integration-test" },
      ...overrides,
    };

    return client.query(
      `INSERT INTO identity.identity_sources
         (org_id, entity_type, source_table, source_line_id, source_product_index,
          candidate_key, candidate_key_version, display_values, provenance)
       VALUES ($1, 'product', $2, $3, $4, $5, 'v1', $6::jsonb, $7::jsonb)`,
      [
        row.org_id,
        row.source_table,
        row.source_line_id,
        row.source_product_index,
        row.candidate_key,
        JSON.stringify(row.display_values),
        JSON.stringify(row.provenance),
      ],
    );
  }

  it("creates the table with the approved columns", async () => {
    const result = await client.query(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'identity' AND table_name = 'identity_sources'
       ORDER BY ordinal_position`,
    );

    expect(result.rows.map((row) => row.column_name)).toEqual([
      "org_id",
      "source_id",
      "entity_type",
      "source_table",
      "source_line_id",
      "source_product_index",
      "candidate_key",
      "candidate_key_version",
      "display_values",
      "provenance",
      "created_at",
    ]);
  });

  it("has the composite primary key", async () => {
    const result = await client.query(
      `SELECT conname
       FROM pg_constraint
       WHERE conrelid = 'identity.identity_sources'::regclass
         AND contype = 'p'
       ORDER BY conname`,
    );

    const names = result.rows.map((row) => row.conname);
    expect(names).toEqual(["identity_sources_pkey"]);
  });

  it("has both staging foreign keys", async () => {
    const result = await client.query(
      `SELECT conname
       FROM pg_constraint
       WHERE conrelid = 'identity.identity_sources'::regclass
         AND contype = 'f'
       ORDER BY conname`,
    );

    const names = result.rows.map((row) => row.conname);
    expect(names).toContain("identity_sources_line_fk");
    expect(names).toContain("identity_sources_product_fk");
  });

  it("rejects a duplicate customer source", async () => {
    await withRollback(async () => {
      await insertCustomerSource();
      await expect(insertCustomerSource()).rejects.toMatchObject({ code: "23505" });
    });
  });

  it("rejects a duplicate product source", async () => {
    await withRollback(async () => {
      await insertProductSource();
      await expect(insertProductSource()).rejects.toMatchObject({ code: "23505" });
    });
  });

  it("rejects invalid entity and source-table combinations", async () => {
    await expectRejectedInRollback(
      () =>
        insertCustomerSource({
          source_table: "staging.sales_line_products",
          source_product_index: 1,
        }),
      { code: "23514", constraint: "identity_sources_entity_source_check" },
    );

    await expectRejectedInRollback(
      () =>
        insertProductSource({
          source_table: "staging.sales_lines",
          source_product_index: null,
        }),
      { code: "23514", constraint: "identity_sources_entity_source_check" },
    );
  });

  it("rejects product sources with null, zero or negative product indexes", async () => {
    for (const sourceProductIndex of [null, 0, -1]) {
      await expectRejectedInRollback(
        () => insertProductSource({ source_product_index: sourceProductIndex }),
        { code: "23514", constraint: "identity_sources_entity_source_check" },
      );
    }
  });

  it("accepts valid customer and product sources", async () => {
    await withRollback(async () => {
      await insertCustomerSource();
      await insertProductSource();
    });
  });

  it("rejects a customer source with a product index", async () => {
    await expectRejectedInRollback(
      () => insertCustomerSource({ source_product_index: 1 }),
      { code: "23514", constraint: "identity_sources_entity_source_check" },
    );
  });

  it("rejects a cross-organization source reference", async () => {
    await withRollback(async () => {
      const otherOrg = "review-other-org";
      const otherLine = "-910001";

      await client.query(
        `INSERT INTO staging.sales_lines
           (org_id, line_id, order_id, order_date, customer_name, customer_email,
            customer_city, unit_price, quantity)
         VALUES ($1, $2, 'REVIEW-CROSS-ORG', DATE '2026-01-01', 'Review User',
                 'review@example.invalid', 'Review City', 10.00, 1)`,
        [otherOrg, otherLine],
      );

      await expect(
        insertCustomerSource({
          org_id: line.org_id,
          source_line_id: otherLine,
        }),
      ).rejects.toMatchObject({ code: "23503" });
    });
  });

  it("has the candidate-review index", async () => {
    const result = await client.query(
      `SELECT indexname
       FROM pg_indexes
       WHERE schemaname = 'identity'
         AND tablename = 'identity_sources'
         AND indexname = 'identity_sources_candidate_review_idx'`,
    );

    expect(result.rowCount).toBe(1);
  });

  it("rejects non-object JSON values", async () => {
    await expectRejectedInRollback(
      () => insertCustomerSource({ display_values: [] }),
      { code: "23514", constraint: "identity_sources_display_values_object_check" },
    );

    await expectRejectedInRollback(
      () => insertCustomerSource({ provenance: null }),
      { code: "23514", constraint: "identity_sources_provenance_object_check" },
    );
  });

  it("rejects a product source with a nonexistent product index", async () => {
    await withRollback(async () => {
      await expect(
        insertProductSource({ source_product_index: 999999 }),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "identity_sources_product_fk",
      });
    });
  });

  it("rejects a product source that references another organization's product", async () => {
    await withRollback(async () => {
      const otherOrg = "review-product-other-org";
      const otherLine = "-920001";

      await client.query(
        `INSERT INTO staging.sales_lines
           (org_id, line_id, order_id, order_date, customer_name, customer_email,
            customer_city, unit_price, quantity)
         VALUES ($1, $2, 'REVIEW-PRODUCT-OTHER-ORG', DATE '2026-01-01', 'Review User',
                 'review@example.invalid', 'Review City', 10.00, 1)`,
        [otherOrg, otherLine],
      );
      await client.query(
        `INSERT INTO staging.sales_line_products
           (org_id, line_id, product_index, product_name, product_category)
         VALUES ($1, $2, 1, 'Other Org Product', 'Other Org Category')`,
        [otherOrg, otherLine],
      );
      // A line with the same ID exists for the caller's organization, so the
      // line FK passes and only the product FK can reject this insert.
      await client.query(
        `INSERT INTO staging.sales_lines
           (org_id, line_id, order_id, order_date, customer_name, customer_email,
            customer_city, unit_price, quantity)
         VALUES ($1, $2, 'REVIEW-PRODUCT-LOCAL-LINE', DATE '2026-01-01', 'Review User',
                 'review@example.invalid', 'Review City', 10.00, 1)`,
        [line.org_id, otherLine],
      );

      await expect(
        insertProductSource({
          org_id: line.org_id,
          source_line_id: otherLine,
          source_product_index: 1,
        }),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "identity_sources_product_fk",
      });
    });
  });

  it("rejects an empty candidate key", async () => {
    await expectRejectedInRollback(
      () => insertCustomerSource({ candidate_key: "" }),
      { code: "23514", constraint: "identity_sources_candidate_key_check" },
    );
  });

  it("rejects a whitespace-only candidate key", async () => {
    await expectRejectedInRollback(
      () => insertCustomerSource({ candidate_key: "   " }),
      { code: "23514", constraint: "identity_sources_candidate_key_check" },
    );
  });
});
