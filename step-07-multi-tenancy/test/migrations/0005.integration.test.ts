import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTestConnectionString } from "../helpers/local-test-database";

// Integration tests for migration 0005 plus the 0009/0010 source-protection fixes.
//
// Migrations 0005 and 0009 are applied on the approved Neon test branch.
// Migration 0010, which replaces the customer-only trigger with a declarative
// composite foreign key, is prepared locally but NOT applied. The suite stays
// skipped until 0010 is separately approved and applied to the confirmed test
// branch.
const connectionString = localTestConnectionString();

describe.skip("0005 identity review core against the Neon test branch", () => {
  let client: Client;
  let suffix: string;

  beforeAll(async () => {
    // No fallback: an absent variable must never become a localhost or
    // development connection.
    if (!connectionString) {
      throw new Error(
        "DATABASE_URL_LOCAL_TEST is required; this suite never falls back to another connection.",
      );
    }
    client = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
      application_name: "learn-mcp-step-07-0005-test",
    });
    client.on("error", (error) => {
      const code = (error as { code?: string }).code;
      console.error("client error", error.name, code ?? "");
    });
    await client.connect();
    suffix = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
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

  async function expectImmutableFailure(
    sql: string,
    values: unknown[],
  ): Promise<void> {
    // Each expected failure aborts the transaction, so isolate it in a
    // savepoint before running the next one.
    await client.query("SAVEPOINT immutable_op");
    await expect(client.query(sql, values)).rejects.toMatchObject({
      code: "23514",
      message: expect.stringContaining("immutable"),
    });
    await client.query("ROLLBACK TO SAVEPOINT immutable_op");
  }

  async function insertStagingLine(orgId: string, lineId: number): Promise<void> {
    await client.query(
      `INSERT INTO staging.sales_lines
         (org_id, line_id, order_id, order_date, customer_name, customer_email,
          customer_city, unit_price, quantity)
       VALUES ($1, $2, $3, DATE '2026-01-01', 'Review User',
               'review@example.invalid', 'Review City', 10.00, 1)`,
      [orgId, lineId, `REVIEW-0005-${lineId}`],
    );
  }

  async function insertCustomerSource(
    orgId: string,
    lineId: number,
  ): Promise<string> {
    const result = await client.query(
      `INSERT INTO identity.identity_sources
         (org_id, entity_type, source_table, source_line_id, source_product_index,
          candidate_key, candidate_key_version, display_values, provenance)
       VALUES ($1, 'customer', 'staging.sales_lines', $2, NULL,
               'review:customer', 'customer-v1', '{}'::jsonb, '{}'::jsonb)
       RETURNING source_id::text AS source_id`,
      [orgId, lineId],
    );
    return result.rows[0].source_id as string;
  }

  async function insertProductSource(
    orgId: string,
    lineId: number,
    productIndex: number,
  ): Promise<string> {
    const result = await client.query(
      `INSERT INTO identity.identity_sources
         (org_id, entity_type, source_table, source_line_id, source_product_index,
          candidate_key, candidate_key_version, display_values, provenance)
       VALUES ($1, 'product', 'staging.sales_line_products', $2, $3,
               'review:product', 'customer-v1', '{}'::jsonb, '{}'::jsonb)
       RETURNING source_id::text AS source_id`,
      [orgId, lineId, productIndex],
    );
    return result.rows[0].source_id as string;
  }

  async function insertCase(
    orgId: string,
    parentCaseId: string | null = null,
  ): Promise<string> {
    const result = await client.query(
      `INSERT INTO identity.review_cases
         (org_id, candidate_key, candidate_key_version, parent_case_id)
       VALUES ($1, $2, 'customer-v1', $3)
       RETURNING case_id::text AS case_id`,
      [orgId, `review:case:${suffix}`, parentCaseId],
    );
    return result.rows[0].case_id as string;
  }

  it("creates the three tables with composite primary keys", async () => {
    const result = await client.query(
      `SELECT conrelid::regclass::text AS table_name, conname
       FROM pg_constraint
       WHERE conrelid IN (
         'identity.customers'::regclass,
         'identity.review_cases'::regclass,
         'identity.review_case_sources'::regclass
       ) AND contype = 'p'
       ORDER BY table_name`,
    );

    expect(result.rows).toEqual([
      { table_name: "identity.customers", conname: "customers_pkey" },
      { table_name: "identity.review_case_sources", conname: "review_case_sources_pkey" },
      { table_name: "identity.review_cases", conname: "review_cases_pkey" },
    ]);
  });

  it("accepts a same-organization parent case", async () => {
    await withRollback(async () => {
      const orgId = `review-0005-parent-ok-${suffix}`;
      const parent = await insertCase(orgId);
      await insertCase(orgId, parent);
    });
  });

  it("rejects a cross-organization parent case", async () => {
    await expectRejectedInRollback(
      async () => {
        const parent = await insertCase(`review-0005-org-a-${suffix}`);
        await insertCase(`review-0005-org-b-${suffix}`, parent);
      },
      { code: "23503", constraint: "review_cases_parent_fk" },
    );
  });

  it("rejects a cross-organization source membership", async () => {
    // After 0010 the declarative composite key (org, source, entity_type)
    // reports the cross-tenant source with 23503; no separate trigger runs.
    await withRollback(async () => {
      const orgA = `review-0005-source-a-${suffix}`;
      const orgB = `review-0005-source-b-${suffix}`;
      const lineA = -Math.floor(Date.now() * 1_000) - 1;
      const lineB = lineA - 1;
      await insertStagingLine(orgA, lineA);
      await insertStagingLine(orgB, lineB);
      const sourceB = await insertCustomerSource(orgB, lineB);
      const caseA = await insertCase(orgA);

      await expect(
        client.query(
          `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
           VALUES ($1, $2, $3)`,
          [orgA, caseA, sourceB],
        ),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "review_case_sources_customer_source_fk",
      });
    });
  });

  it("rejects a membership using another organization's case", async () => {
    await withRollback(async () => {
      const orgA = `review-0005-case-a-${suffix}`;
      const orgB = `review-0005-case-b-${suffix}`;
      const lineB = -Math.floor(Date.now() * 1_000) - 5;
      const caseA = await insertCase(orgA);
      await insertStagingLine(orgB, lineB);
      const sourceB = await insertCustomerSource(orgB, lineB);

      await expect(
        client.query(
          `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
           VALUES ($1, $2, $3)`,
          [orgB, caseA, sourceB],
        ),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "review_case_sources_case_fk",
      });
    });
  });

  it("rejects a product source", async () => {
    await withRollback(async () => {
      const orgId = `review-0005-product-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 10;
      await insertStagingLine(orgId, lineId);
      await client.query(
        `INSERT INTO staging.sales_line_products
           (org_id, line_id, product_index, product_name, product_category)
         VALUES ($1, $2, 1, 'Review Product', 'Review Category')`,
        [orgId, lineId],
      );
      const productSource = await insertProductSource(orgId, lineId, 1);
      const caseId = await insertCase(orgId);

      await expect(
        client.query(
          `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
           VALUES ($1, $2, $3)`,
          [orgId, caseId, productSource],
        ),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "review_case_sources_customer_source_fk",
      });
    });
  });

  it("accepts a customer source membership", async () => {
    await withRollback(async () => {
      const orgId = `review-0005-customer-ok-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 60;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const caseId = await insertCase(orgId);

      await client.query(
        `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
         VALUES ($1, $2, $3)`,
        [orgId, caseId, source],
      );

      const result = await client.query(
        `SELECT count(*)::int AS n, min(entity_type) AS entity_type
         FROM identity.review_case_sources
         WHERE org_id = $1 AND case_id = $2 AND source_id = $3`,
        [orgId, caseId, source],
      );
      expect(result.rows[0]).toEqual({ n: 1, entity_type: "customer" });
    });
  });

  it("rejects a missing source", async () => {
    await withRollback(async () => {
      const orgId = `review-0005-missing-${suffix}`;
      const caseId = await insertCase(orgId);

      await expect(
        client.query(
          `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
           VALUES ($1, $2, -1)`,
          [orgId, caseId],
        ),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "review_case_sources_customer_source_fk",
      });
    });
  });

  it("rejects a NULL child entity type", async () => {
    await withRollback(async () => {
      const orgId = `review-0005-null-type-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 61;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const caseId = await insertCase(orgId);

      await client.query("SAVEPOINT null_entity_type");
      await expect(
        client.query(
          `INSERT INTO identity.review_case_sources
             (org_id, case_id, source_id, entity_type)
           VALUES ($1, $2, $3, NULL)`,
          [orgId, caseId, source],
        ),
      ).rejects.toMatchObject({ code: "23502" });
      await client.query("ROLLBACK TO SAVEPOINT null_entity_type");
    });
  });

  it("rejects an invalid child entity type", async () => {
    await withRollback(async () => {
      const orgId = `review-0005-bad-type-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 62;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const caseId = await insertCase(orgId);

      await client.query("SAVEPOINT bad_entity_type");
      await expect(
        client.query(
          `INSERT INTO identity.review_case_sources
             (org_id, case_id, source_id, entity_type)
           VALUES ($1, $2, $3, 'product')`,
          [orgId, caseId, source],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "review_case_sources_entity_type_check",
      });
      await client.query("ROLLBACK TO SAVEPOINT bad_entity_type");
    });
  });

  it("defaults the child entity type to customer", async () => {
    await withRollback(async () => {
      const orgId = `review-0005-default-type-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 63;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const caseId = await insertCase(orgId);

      await client.query(
        `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
         VALUES ($1, $2, $3)`,
        [orgId, caseId, source],
      );
      const result = await client.query(
        `SELECT entity_type FROM identity.review_case_sources
         WHERE org_id = $1 AND case_id = $2 AND source_id = $3`,
        [orgId, caseId, source],
      );
      expect(result.rows[0].entity_type).toBe("customer");
    });
  });

  it("rejects an explicit product child entity type even with a product parent", async () => {
    await withRollback(async () => {
      const orgId = `review-0005-explicit-product-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 64;
      await insertStagingLine(orgId, lineId);
      await client.query(
        `INSERT INTO staging.sales_line_products
           (org_id, line_id, product_index, product_name, product_category)
         VALUES ($1, $2, 1, 'Review Product', 'Review Category')`,
        [orgId, lineId],
      );
      const productSource = await insertProductSource(orgId, lineId, 1);
      const caseId = await insertCase(orgId);

      await client.query("SAVEPOINT explicit_product");
      await expect(
        client.query(
          `INSERT INTO identity.review_case_sources
             (org_id, case_id, source_id, entity_type)
           VALUES ($1, $2, $3, 'product')`,
          [orgId, caseId, productSource],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "review_case_sources_entity_type_check",
      });
      await client.query("ROLLBACK TO SAVEPOINT explicit_product");
    });
  });

  it("has the parent customer-source unique key", async () => {
    const result = await client.query(
      `SELECT
         c.conrelid::regclass::text AS table_name,
         c.contype,
         (SELECT array_agg(a.attname ORDER BY k.ord)
            FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a
              ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS columns
       FROM pg_constraint c
       WHERE c.conrelid = 'identity.identity_sources'::regclass
         AND c.conname = 'identity_sources_org_source_entity_key'`,
    );

    expect(result.rows).toEqual([
      {
        table_name: "identity.identity_sources",
        contype: "u",
        columns: ["org_id", "source_id", "entity_type"],
      },
    ]);
  });

  it("has the composite customer-source foreign key on the intended columns", async () => {
    const result = await client.query(
      `SELECT
         c.confrelid::regclass::text AS referenced_table,
         (SELECT array_agg(a.attname ORDER BY k.ord)
            FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a
              ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS child_columns,
         (SELECT array_agg(a.attname ORDER BY k.ord)
            FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a
              ON a.attrelid = c.confrelid AND a.attnum = k.attnum) AS parent_columns
       FROM pg_constraint c
       WHERE c.conrelid = 'identity.review_case_sources'::regclass
         AND c.conname = 'review_case_sources_customer_source_fk'`,
    );

    expect(result.rows[0]).toEqual({
      referenced_table: "identity.identity_sources",
      child_columns: ["org_id", "source_id", "entity_type"],
      parent_columns: ["org_id", "source_id", "entity_type"],
    });
  });

  it("removed the old customer-only trigger", async () => {
    const result = await client.query(
      `SELECT count(*)::int AS n FROM pg_trigger
       WHERE tgrelid = 'identity.review_case_sources'::regclass
         AND tgname = 'review_case_sources_customer_only'
         AND NOT tgisinternal`,
    );
    expect(result.rows[0].n).toBe(0);
  });

  it("removed the old single-key source foreign key", async () => {
    const result = await client.query(
      `SELECT count(*)::int AS n FROM pg_constraint
       WHERE conrelid = 'identity.review_case_sources'::regclass
         AND conname = 'review_case_sources_source_fk'`,
    );
    expect(result.rows[0].n).toBe(0);
  });

  it("keeps the identity source immutability trigger", async () => {
    const result = await client.query(
      `SELECT count(*)::int AS n FROM pg_trigger
       WHERE tgrelid = 'identity.identity_sources'::regclass
         AND tgname = 'identity_sources_immutable'
         AND NOT tgisinternal`,
    );
    expect(result.rows[0].n).toBe(1);
  });

  it("rejects membership while a product source is uncommitted", async () => {
    if (!connectionString) throw new Error("DATABASE_URL_LOCAL_TEST is required");

    // A second, independent connection holds an uncommitted product source.
    // This creates the real race window rather than two sequential inserts.
    const otherClient = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 10_000,
      application_name: "learn-mcp-step-07-0005-race-test",
    });
    await otherClient.connect();

    try {
      const orgId = `review-0005-race-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 70;

      await otherClient.query("BEGIN");
      await otherClient.query(
        `INSERT INTO staging.sales_lines
           (org_id, line_id, order_id, order_date, customer_name, customer_email,
            customer_city, unit_price, quantity)
         VALUES ($1, $2, $3, DATE '2026-01-01', 'Review User',
                 'review@example.invalid', 'Review City', 10.00, 1)`,
        [orgId, lineId, `REVIEW-RACE-${lineId}`],
      );
      await otherClient.query(
        `INSERT INTO staging.sales_line_products
           (org_id, line_id, product_index, product_name, product_category)
         VALUES ($1, $2, 1, 'Review Product', 'Review Category')`,
        [orgId, lineId],
      );
      const sourceResult = await otherClient.query(
        `INSERT INTO identity.identity_sources
           (org_id, entity_type, source_table, source_line_id, source_product_index,
            candidate_key, candidate_key_version, display_values, provenance)
         VALUES ($1, 'product', 'staging.sales_line_products', $2, 1,
                 'review:race', 'customer-v1', '{}'::jsonb, '{}'::jsonb)
         RETURNING source_id::text AS source_id`,
        [orgId, lineId],
      );
      const productSource = sourceResult.rows[0].source_id as string;

      await withRollback(async () => {
        // If the composite key ever waits on the product row, this fails fast
        // with 55P03 instead of hanging.
        await client.query("SET LOCAL lock_timeout = '2s'");
        const caseId = await insertCase(orgId);

        await client.query("SAVEPOINT race_membership");
        await expect(
          client.query(
            `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
             VALUES ($1, $2, $3)`,
            [orgId, caseId, productSource],
          ),
        ).rejects.toMatchObject({
          code: "23503",
          constraint: "review_case_sources_customer_source_fk",
        });
        await client.query("ROLLBACK TO SAVEPOINT race_membership");

        const count = await client.query(
          `SELECT count(*)::int AS n FROM identity.review_case_sources
           WHERE org_id = $1 AND source_id = $2`,
          [orgId, productSource],
        );
        expect(count.rows[0].n).toBe(0);
      });
    } finally {
      await otherClient.query("ROLLBACK").catch(() => {});
      await otherClient.end().catch(() => {});
    }
  });

  it("rejects an invalid customer status", async () => {
    await expectRejectedInRollback(
      () =>
        client.query(
          `INSERT INTO identity.customers (org_id, status)
           VALUES ($1, 'merged')`,
          [`review-0005-status-${suffix}`],
        ),
      { code: "23514", constraint: "customers_status_check" },
    );
  });

  it("accepts active and retired customers without reactivation", async () => {
    await withRollback(async () => {
      const orgId = `review-0005-status-ok-${suffix}`;
      await client.query(
        `INSERT INTO identity.customers (org_id, status) VALUES ($1, 'active')`,
        [orgId],
      );
      await client.query(
        `INSERT INTO identity.customers (org_id, status) VALUES ($1, 'retired')`,
        [orgId],
      );
    });
  });

  it.each(["", " ", "   ", "\t", "\n", "\r\n\t", " \t\n "])(
    "rejects a whitespace-only candidate key (%j)",
    async (candidateKey) => {
      await expectRejectedInRollback(
        () =>
          client.query(
            `INSERT INTO identity.review_cases
               (org_id, candidate_key, candidate_key_version)
             VALUES ($1, $2, 'customer-v1')`,
            [`review-0005-key-${suffix}`, candidateKey],
          ),
        { code: "23514", constraint: "review_cases_candidate_key_check" },
      );
    },
  );

  it.each(["", " ", "\t", "\n", "\r\n"])(
    "rejects a whitespace-only candidate key version (%j)",
    async (version) => {
      await expectRejectedInRollback(
        () =>
          client.query(
            `INSERT INTO identity.review_cases
               (org_id, candidate_key, candidate_key_version)
             VALUES ($1, 'review:key', $2)`,
            [`review-0005-version-${suffix}`, version],
          ),
        { code: "23514", constraint: "review_cases_candidate_key_version_check" },
      );
    },
  );

  it("accepts a candidate key with internal whitespace", async () => {
    await withRollback(async () => {
      const result = await client.query(
        `INSERT INTO identity.review_cases
           (org_id, candidate_key, candidate_key_version)
         VALUES ($1, $2, 'customer-v1')
         RETURNING candidate_key`,
        [`review-0005-key-ok-${suffix}`, "  review key  "],
      );

      // Stored exactly as sent: this migration does not trim or normalize.
      expect(result.rows[0].candidate_key).toBe("  review key  ");
    });
  });

  it("rejects NULL in required columns", async () => {
    await expectRejectedInRollback(
      () =>
        client.query(
          `INSERT INTO identity.review_cases
             (org_id, candidate_key, candidate_key_version)
           VALUES (NULL, 'review:key', 'customer-v1')`,
        ),
      { code: "23502" },
    );
    await expectRejectedInRollback(
      () =>
        client.query(
          `INSERT INTO identity.review_cases
             (org_id, candidate_key, candidate_key_version)
           VALUES ($1, NULL, 'customer-v1')`,
          [`review-0005-null-${suffix}`],
        ),
      { code: "23502" },
    );
    await expectRejectedInRollback(
      () => client.query(`INSERT INTO identity.customers (org_id) VALUES (NULL)`),
      { code: "23502" },
    );
  });

  it("rejects NULL in review_case_sources required columns", async () => {
    // After 0010 no customer-only trigger masks these rows: NULL org_id,
    // case_id or source_id reaches the NOT NULL constraint (23502).
    await withRollback(async () => {
      const orgId = `review-0005-null-membership-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 25;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const caseId = await insertCase(orgId);

      const rows: Array<Array<string | null>> = [
        [null, caseId, source],
        [orgId, null, source],
        [orgId, caseId, null],
      ];

      for (const values of rows) {
        await client.query("SAVEPOINT membership_not_null");
        await expect(
          client.query(
            `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
             VALUES ($1, $2, $3)`,
            values,
          ),
        ).rejects.toMatchObject({ code: "23502" });
        await client.query("ROLLBACK TO SAVEPOINT membership_not_null");
      }
    });
  });

  it("has the active-customer composite unique key", async () => {
    const result = await client.query(
      `SELECT conname
       FROM pg_constraint
       WHERE conrelid = 'identity.customers'::regclass AND contype = 'u'`,
    );

    expect(result.rows.map((row) => row.conname)).toContain(
      "customers_org_customer_status_key",
    );
  });

  it("rejects changing a source after it joined a case", async () => {
    await withRollback(async () => {
      const orgId = `review-0005-mutate-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 30;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const caseId = await insertCase(orgId);
      await client.query(
        `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
         VALUES ($1, $2, $3)`,
        [orgId, caseId, source],
      );

      await expectImmutableFailure(
        `UPDATE identity.identity_sources
         SET entity_type = 'product',
             source_table = 'staging.sales_line_products',
             source_product_index = 1
         WHERE org_id = $1 AND source_id = $2`,
        [orgId, source],
      );

      await expectImmutableFailure(
        `UPDATE identity.identity_sources SET org_id = 'review-moved-org'
         WHERE org_id = $1 AND source_id = $2`,
        [orgId, source],
      );
    });
  });

  it("rejects updating or deleting an identity source", async () => {
    await withRollback(async () => {
      const orgId = `review-0005-immutable-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 40;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);

      await expectImmutableFailure(
        `UPDATE identity.identity_sources SET display_values = '{}'::jsonb
         WHERE org_id = $1 AND source_id = $2`,
        [orgId, source],
      );

      await expectImmutableFailure(
        `DELETE FROM identity.identity_sources
         WHERE org_id = $1 AND source_id = $2`,
        [orgId, source],
      );
    });
  });

  it("rejects a case that is its own parent", async () => {
    await withRollback(async () => {
      const orgId = `review-0005-self-${suffix}`;
      const caseId = await insertCase(orgId);

      await expect(
        client.query(
          `UPDATE identity.review_cases SET parent_case_id = case_id
           WHERE org_id = $1 AND case_id = $2`,
          [orgId, caseId],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "review_cases_parent_not_self_check",
      });
    });
  });

  it("rejects a duplicate source membership", async () => {
    await withRollback(async () => {
      const orgId = `review-0005-duplicate-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 20;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const caseId = await insertCase(orgId);

      await client.query(
        `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
         VALUES ($1, $2, $3)`,
        [orgId, caseId, source],
      );
      await expect(
        client.query(
          `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
           VALUES ($1, $2, $3)`,
          [orgId, caseId, source],
        ),
      ).rejects.toMatchObject({ code: "23505" });
    });
  });
});
