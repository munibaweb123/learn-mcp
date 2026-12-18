import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LoaderError,
  runLoader,
  type LoaderClient,
} from "../../scripts/load-customer-sources.ts";

// Prepared for the next approved database phase. It stays skipped here: this
// task authorizes no PostgreSQL connection, writes or migration execution.
describe.skip("customer source loader against Neon test branch", () => {
  let client: Client;
  let savepointCounter = 0;

  beforeAll(async () => {
    client = new Client({
      connectionString: process.env.DATABASE_URL_TEST,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
      application_name: "learn-mcp-step-06-customer-loader-test",
    });
    client.on("error", (error) => {
      const code = (error as { code?: string }).code;
      console.error("client error", error.name, code ?? "");
    });
    await client.connect();
    await client.query("BEGIN");
  });

  afterAll(async () => {
    await client?.query("ROLLBACK").catch(() => {});
    await client?.end().catch(() => {});
  });

  async function insertStagingLine(orgId: string, lineId: number): Promise<void> {
    await client.query(
      `INSERT INTO staging.flat_sales
         (row_id, org_id, order_id, order_date, customer_name, customer_email,
          customer_city, product_name, product_category, unit_price, quantity)
       VALUES ($1, $2, $3, DATE '2026-01-01', 'Review User',
               'review@example.invalid', 'Review City', 'Review Product',
               'Review Category', 10.00, 1)`,
      [lineId, orgId, `REVIEW-${lineId}`],
    );
    await client.query(
      `INSERT INTO staging.sales_lines
         (org_id, line_id, order_id, order_date, customer_name, customer_email,
          customer_city, unit_price, quantity)
       VALUES ($1, $2, $3, DATE '2026-01-01', 'Review User',
               'review@example.invalid', 'Review City', 10.00, 1)`,
      [orgId, lineId, `REVIEW-${lineId}`],
    );
  }

  async function runInSavepoint(orgId: string, insertedLineIds: string[] = []) {
    const savepoint = `loader_test_${++savepointCounter}`;
    let sawAdvisoryLock = false;

    const result = await runLoader(
      { target: "test", orgId, yes: true, dryRun: false },
      {
        resolveConnection: () => "not-used-in-integration-test",
        openClient: async (_connection, work) => {
          const wrapped: LoaderClient = {
            query: async (text, values) => {
              if (text === "BEGIN") {
                await client.query(`SAVEPOINT ${savepoint}`);
                return { rows: [] };
              }
              if (text === "COMMIT") {
                await client.query(`RELEASE SAVEPOINT ${savepoint}`);
                return { rows: [] };
              }
              if (text === "ROLLBACK") {
                await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
                return { rows: [] };
              }
              if (text.includes("pg_advisory_xact_lock")) sawAdvisoryLock = true;
              if (text.includes("INSERT INTO identity.identity_sources")) {
                insertedLineIds.push(String(values?.[1] ?? ""));
              }
              const result = await client.query(text, values as unknown[] | undefined);
              return { rows: result.rows as Array<Record<string, unknown>> };
            },
          };
          return work(wrapped);
        },
        log: () => {},
      },
    );

    return { result, sawAdvisoryLock };
  }

  it("keeps two organizations isolated", async () => {
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
    const orgA = `integration-a-${suffix}`;
    const orgB = `integration-b-${suffix}`;
    const lineA = -Math.floor(Date.now() * 1_000) - 1;
    const lineB = lineA - 1;

    await insertStagingLine(orgA, lineA);
    await insertStagingLine(orgB, lineB);

    const { sawAdvisoryLock } = await runInSavepoint(orgA);
    await runInSavepoint(orgB);

    const result = await client.query(
      `SELECT org_id, COUNT(*)::int AS count
       FROM identity.identity_sources
       WHERE org_id = ANY($1::text[])
       GROUP BY org_id
       ORDER BY org_id`,
      [[orgA, orgB]],
    );

    expect(result.rows).toEqual([
      { org_id: orgA, count: 1 },
      { org_id: orgB, count: 1 },
    ]);
    expect(sawAdvisoryLock).toBe(true);
  });

  it("aborts when a source changed after loading", async () => {
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
    const orgId = `integration-changed-${suffix}`;
    const lineId = -Math.floor(Date.now() * 1_000) - 10;

    await insertStagingLine(orgId, lineId);
    await runInSavepoint(orgId);

    await client.query(
      `UPDATE staging.sales_lines
       SET customer_name = customer_name || ' changed'
       WHERE org_id = $1 AND line_id = $2`,
      [orgId, lineId],
    );

    await expect(runInSavepoint(orgId)).rejects.toBeInstanceOf(LoaderError);
  });

  it("enforces duplicate protection and source constraints", async () => {
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
    const orgId = `integration-constraints-${suffix}`;
    const lineId = -Math.floor(Date.now() * 1_000) - 20;

    await insertStagingLine(orgId, lineId);
    await runInSavepoint(orgId);

    await expect(
      client.query(
        `INSERT INTO identity.identity_sources
           (org_id, entity_type, source_table, source_line_id,
            candidate_key, candidate_key_version, display_values, provenance)
         SELECT org_id, entity_type, source_table, source_line_id,
                candidate_key, candidate_key_version, display_values, provenance
         FROM identity.identity_sources
         WHERE org_id = $1 AND source_line_id = $2
         LIMIT 1`,
        [orgId, lineId],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      client.query(
        `INSERT INTO identity.identity_sources
           (org_id, entity_type, source_table, source_line_id, source_product_index,
            candidate_key, candidate_key_version, display_values, provenance)
         VALUES ($1, 'customer', 'staging.sales_lines', $2, 1,
                 'review:invalid', 'customer-v1', '{}'::jsonb, '{}'::jsonb)`,
        [orgId, lineId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("rolls back the whole savepoint when a later source conflicts", async () => {
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
    const orgId = `integration-rollback-${suffix}`;
    const base = -Math.floor(Date.now() * 1_000) - 100;
    // The loader orders by line_id, so lineOne is processed first.
    const lineOne = base - 2;
    const lineTwo = base - 1;

    await insertStagingLine(orgId, lineOne);
    await insertStagingLine(orgId, lineTwo);

    await client.query("SAVEPOINT setup_conflict");
    await client.query(
      `INSERT INTO identity.identity_sources
         (org_id, entity_type, source_table, source_line_id,
          candidate_key, candidate_key_version, display_values, provenance)
       VALUES ($1, 'customer', 'staging.sales_lines', $2,
               'conflicting-key', 'customer-v1', '{}'::jsonb, '{}'::jsonb)`,
      [orgId, lineTwo],
    );

    const insertedLineIds: string[] = [];
    await expect(runInSavepoint(orgId, insertedLineIds)).rejects.toBeInstanceOf(
      LoaderError,
    );

    // The first source was inserted inside the loader savepoint, then the
    // second source conflicted. The savepoint rollback removed the first insert.
    expect(insertedLineIds).toEqual([String(lineOne)]);

    const afterLoader = await client.query(
      `SELECT source_line_id::text AS line_id, COUNT(*)::int AS count
       FROM identity.identity_sources
       WHERE org_id = $1
       GROUP BY source_line_id
       ORDER BY source_line_id`,
      [orgId],
    );
    expect(afterLoader.rows).toEqual([{ line_id: String(lineTwo), count: 1 }]);

    // Remove the setup conflict too, proving neither source remains.
    await client.query("ROLLBACK TO SAVEPOINT setup_conflict");
    await client.query("RELEASE SAVEPOINT setup_conflict");

    const afterSetupRollback = await client.query(
      `SELECT COUNT(*)::int AS count
       FROM identity.identity_sources
       WHERE org_id = $1`,
      [orgId],
    );
    expect(afterSetupRollback.rows[0].count).toBe(0);
  });
});
