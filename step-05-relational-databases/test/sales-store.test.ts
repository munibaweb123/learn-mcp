import { beforeEach, describe, expect, it, vi } from "vitest";

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));

vi.mock("../src/db/client", () => ({
  withPgClient: (
    _connectionString: string,
    work: (client: { query: typeof queryMock }) => Promise<unknown>,
  ) => work({ query: queryMock }),
}));

import {
  createSalesStore,
  runSeedDemoSales,
  SALES_QUESTIONS,
  salesQuestionTitle,
  SEED_FINGERPRINT_TABLES,
  SeedConflictError,
  type SalesQuestion,
  type SeedFingerprintTable,
  type SeedQueryClient,
} from "../src/sales-store";

const LIMIT_QUESTIONS: SalesQuestion[] = [
  "top_products",
  "best_customers",
  "repeat_customers",
  "product_month_trend",
];

describe("sales store", () => {
  beforeEach(() => {
    queryMock.mockReset();
  });

  it("maps all ten questions to distinct fixed queries with a bound org", async () => {
    const store = createSalesStore("not-a-real-connection");
    const seen = new Set<string>();

    for (const question of SALES_QUESTIONS) {
      queryMock.mockResolvedValueOnce({ rows: [{ ok: 1 }] });

      const answer = await store.answerBusinessQuestion("org-1", question, {
        limit: 7,
      });

      expect(answer.question).toBe(question);
      expect(answer.rowCount).toBe(1);
      expect(salesQuestionTitle(question)).not.toBe("");

      const [sql, values] = queryMock.mock.calls[queryMock.mock.calls.length - 1];
      expect(typeof sql).toBe("string");
      expect(seen.has(sql)).toBe(false);
      seen.add(sql);
      expect(values[0]).toBe("org-1");
      expect(values).toEqual(
        LIMIT_QUESTIONS.includes(question) ? ["org-1", 7] : ["org-1"],
      );
    }

    expect(seen.size).toBe(10);
  });

  it("never turns model text into SQL", async () => {
    const store = createSalesStore("not-a-real-connection");

    await expect(
      store.answerBusinessQuestion(
        "org-1",
        "monthly_revenue; DROP TABLE sales.orders" as unknown as SalesQuestion,
        { limit: 10 },
      ),
    ).rejects.toThrow();

    expect(queryMock).not.toHaveBeenCalled();
  });

  it("returns an empty result without inventing rows", async () => {
    const store = createSalesStore("not-a-real-connection");
    queryMock.mockResolvedValueOnce({ rows: [] });

    await expect(
      store.answerBusinessQuestion("org-1", "top_products", { limit: 5 }),
    ).resolves.toEqual({ question: "top_products", rowCount: 0, rows: [] });
  });

  it("propagates a database error", async () => {
    const store = createSalesStore("not-a-real-connection");
    const failure = new Error("database unavailable");
    queryMock.mockRejectedValueOnce(failure);

    await expect(
      store.answerBusinessQuestion("org-1", "monthly_revenue", { limit: 5 }),
    ).rejects.toBe(failure);
  });

  it("describes the schema with structure-only catalog queries", async () => {
    const store = createSalesStore("not-a-real-connection");
    queryMock
      .mockResolvedValueOnce({
        rows: [{ table_name: "orders", column_name: "org_id" }],
      })
      .mockResolvedValueOnce({ rows: [{ constraint_name: "orders_pkey" }] })
      .mockResolvedValueOnce({ rows: [{ index_name: "orders_pkey" }] });

    const schema = await store.describeSchema();

    expect(schema.tables).toEqual([
      { table_name: "orders", column_name: "org_id" },
    ]);
    expect(schema.constraints).toEqual([{ constraint_name: "orders_pkey" }]);
    expect(schema.indexes).toEqual([{ index_name: "orders_pkey" }]);
    expect(schema.note).toContain("Structure only");

    // No query takes a business parameter, and all three read catalog
    // metadata rather than a business table.
    const sqls = queryMock.mock.calls.map((call) => String(call[0]));
    expect(queryMock.mock.calls.every((call) => call[1] === undefined)).toBe(true);
    expect(sqls[0]).toContain("FROM pg_class");
    expect(sqls[1]).toContain("FROM pg_constraint");
    expect(sqls[2]).toContain("FROM pg_indexes");
    for (const sql of sqls) {
      expect(sql).not.toMatch(/FROM\s+(sales|sales_2nf|staging)\./i);
    }
  });

  it("compares the 2NF and 3NF designs for the authenticated org", async () => {
    const store = createSalesStore("not-a-real-connection");
    queryMock.mockResolvedValueOnce({
      rows: [
        {
          two_nf_order_lines: 242,
          two_nf_product_occurrences: 244,
          three_nf_registry: 242,
          three_nf_order_items: 240,
          three_nf_quarantined: 2,
          normalized_quantity: 480,
          quarantined_quantity: 3,
        },
      ],
    });

    const comparison = await store.compareDesigns("org-9");

    expect(queryMock).toHaveBeenCalledWith(expect.any(String), ["org-9"]);
    expect(comparison).toEqual({
      twoNf: { orderLines: 242, productOccurrences: 244 },
      threeNf: {
        registry: 242,
        orderItems: 240,
        quarantined: 2,
        normalizedQuantity: 480,
        quarantinedQuantity: 3,
      },
      notes: expect.any(Array),
    });
  });

  it("returns zeroed comparison counts when the source is empty", async () => {
    const store = createSalesStore("not-a-real-connection");
    queryMock.mockResolvedValueOnce({ rows: [{}] });

    const comparison = await store.compareDesigns("org-empty");

    expect(comparison.twoNf).toEqual({ orderLines: 0, productOccurrences: 0 });
    expect(comparison.threeNf).toEqual({
      registry: 0,
      orderItems: 0,
      quarantined: 0,
      normalizedQuantity: 0,
      quarantinedQuantity: 0,
    });
  });

  it("honours a valid limit and the store's default is applied by the caller", async () => {
    const store = createSalesStore("not-a-real-connection");
    queryMock.mockResolvedValue({ rows: [] });

    await store.answerBusinessQuestion("org-1", "best_customers", { limit: 1 });
    await store.answerBusinessQuestion("org-1", "best_customers", { limit: 100 });

    expect(queryMock.mock.calls[0][1]).toEqual(["org-1", 1]);
    expect(queryMock.mock.calls[1][1]).toEqual(["org-1", 100]);
  });

  function summaryRow(overrides: Record<string, unknown> = {}) {
    return {
      flat_sales: 242,
      sales_lines: 242,
      sales_line_products: 244,
      two_nf_order_headers: 242,
      two_nf_order_lines: 242,
      two_nf_line_products: 244,
      two_nf_product_catalog: 5,
      customers: 4,
      categories: 5,
      products: 5,
      orders: 242,
      order_items: 240,
      unallocated: 2,
      registry: 242,
      item_quantity: 480,
      item_revenue: "1000.00",
      customer_emails: 4,
      product_keys: 5,
      order_ids: 242,
      ...overrides,
    };
  }

  function emptySummary() {
    return summaryRow({
      flat_sales: 0,
      sales_lines: 0,
      sales_line_products: 0,
      two_nf_order_headers: 0,
      two_nf_order_lines: 0,
      two_nf_line_products: 0,
      two_nf_product_catalog: 0,
      customers: 0,
      categories: 0,
      products: 0,
      orders: 0,
      order_items: 0,
      unallocated: 0,
      registry: 0,
      item_quantity: 0,
      item_revenue: "0.00",
      customer_emails: 0,
      product_keys: 0,
      order_ids: 0,
    });
  }

  type FingerprintRows = Partial<
    Record<SeedFingerprintTable, Array<{ row_value: string; row_count: number }>>
  >;

  function fingerprint(overrides: FingerprintRows = {}): FingerprintRows {
    const result: FingerprintRows = {};
    for (const table of SEED_FINGERPRINT_TABLES) {
      result[table] = overrides[table] ?? [];
    }
    return result;
  }

  function seedClient(options: {
    target: Record<string, unknown>;
    demo: Record<string, unknown>;
    after?: Record<string, unknown>;
    failOn?: string;
    mappingBad?: number;
    fingerprints?: FingerprintRows[];
  }): SeedQueryClient & { calls: Array<{ sql: string; values?: unknown[] }> } {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    let summaryCall = 0;
    let fingerprintCall = 0;

    const query: SeedQueryClient["query"] = vi.fn(async (sql, values) => {
      calls.push({ sql, values });
      if (sql.includes("AS flat_sales")) {
        const responses = [options.target, options.demo, options.after ?? options.demo];
        const row = responses[Math.min(summaryCall, responses.length - 1)];
        summaryCall += 1;
        return { rows: [row] };
      }

      const table = sql.match(/'([a-z0-9_]+)' AS table_name/)?.[1] as
        | SeedFingerprintTable
        | undefined;
      if (table !== undefined) {
        const batch = Math.floor(fingerprintCall / SEED_FINGERPRINT_TABLES.length);
        fingerprintCall += 1;
        return { rows: options.fingerprints?.[batch]?.[table] ?? [] };
      }

      if (sql.includes("HAVING COUNT(tl.line_id) <> 1")) {
        return { rows: [{ bad: options.mappingBad ?? 0 }] };
      }

      if (options.failOn && sql.includes(options.failOn)) {
        throw new Error("copy failed");
      }
      return { rows: [] };
    });

    return { query, calls };
  }

  it("previews the seed in a read-only transaction and rolls back", async () => {
    const fake = seedClient({ target: emptySummary(), demo: summaryRow() });

    const result = await runSeedDemoSales(fake, "org-new", { confirm: false });

    expect(result.dryRun).toBe(true);
    expect(result.conflict).toBe(false);
    expect(fake.calls[0]?.sql).toBe("BEGIN READ ONLY");
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK");
    expect(fake.calls.some((call) => call.sql.startsWith("INSERT"))).toBe(false);
  });

  it("reports a conflict on preview without writing", async () => {
    const fake = seedClient({
      target: summaryRow({ orders: 1, order_items: 1, registry: 1 }),
      demo: summaryRow(),
      fingerprints: [
        fingerprint({ customers: [{ row_value: '["a","A","City"]', row_count: 1 }] }),
        fingerprint({ customers: [{ row_value: '["a","B","City"]', row_count: 1 }] }),
      ],
    });

    const result = await runSeedDemoSales(fake, "org-new", { confirm: false });

    expect(result.conflict).toBe(true);
    expect(fake.calls.some((call) => call.sql.startsWith("INSERT"))).toBe(false);
  });

  it("treats an exact existing seed as a no-op", async () => {
    const fake = seedClient({
      target: summaryRow(),
      demo: summaryRow(),
      fingerprints: [
        fingerprint({
          customers: [{ row_value: '["a","A","City"]', row_count: 1 }],
          order_items: [{ row_value: '["ORD-1","p",1,"10.00","normalized"]', row_count: 1 }],
        }),
        fingerprint({
          customers: [{ row_value: '["a","A","City"]', row_count: 1 }],
          order_items: [{ row_value: '["ORD-1","p",1,"10.00","normalized"]', row_count: 1 }],
        }),
      ],
    });

    const result = await runSeedDemoSales(fake, "org-seeded", { confirm: true });

    expect(result.alreadySeeded).toBe(true);
    expect(fake.calls.some((call) => call.sql.startsWith("INSERT"))).toBe(false);
    expect(fake.calls.at(-1)?.sql).toBe("COMMIT");
  });

  it("refuses a target that differs from the demo seed", async () => {
    const fake = seedClient({
      target: summaryRow({ orders: 1, order_items: 1, registry: 1 }),
      demo: summaryRow(),
      fingerprints: [
        fingerprint({ customers: [{ row_value: '["a","A","City"]', row_count: 1 }] }),
        fingerprint({ customers: [{ row_value: '["a","B","City"]', row_count: 1 }] }),
      ],
    });

    await expect(
      runSeedDemoSales(fake, "org-conflict", { confirm: true }),
    ).rejects.toBeInstanceOf(SeedConflictError);

    expect(fake.calls.some((call) => call.sql.startsWith("INSERT"))).toBe(false);
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK");
  });

  it("copies under the lock and commits a reconciled seed", async () => {
    const fake = seedClient({
      target: emptySummary(),
      demo: summaryRow(),
      after: summaryRow(),
      fingerprints: [
        fingerprint({ customers: [{ row_value: '["a","A","City"]', row_count: 1 }] }),
        fingerprint({ customers: [{ row_value: '["a","A","City"]', row_count: 1 }] }),
      ],
    });

    const result = await runSeedDemoSales(fake, "org-new", { confirm: true });

    expect(result.dryRun).toBe(false);
    expect(result.alreadySeeded).toBe(false);
    expect(
      fake.calls.some(
        (call) =>
          call.sql.includes("pg_advisory_xact_lock") && call.values?.[0] === 684322,
      ),
    ).toBe(true);
    expect(
      fake.calls.filter((call) => call.sql.startsWith("INSERT")).length,
    ).toBeGreaterThan(0);

    const position = (prefix: string) =>
      fake.calls.findIndex((call) => call.sql.startsWith(prefix));
    const n2Headers = position("INSERT INTO sales_2nf.order_headers");
    const n2Catalog = position("INSERT INTO sales_2nf.product_catalog");
    const n2Lines = position("INSERT INTO sales_2nf.order_lines");
    const n2Products = position("INSERT INTO sales_2nf.line_products");
    const registry = position("INSERT INTO sales.source_line_registry");
    const mapping = fake.calls.findIndex((call) =>
      call.sql.includes("HAVING COUNT(tl.line_id) <> 1"),
    );

    expect(mapping).toBeGreaterThan(-1);
    expect(mapping).toBeLessThan(n2Headers);
    expect(n2Headers).toBeGreaterThan(-1);
    expect(n2Headers).toBeLessThan(n2Catalog);
    expect(n2Catalog).toBeLessThan(n2Lines);
    expect(n2Lines).toBeLessThan(n2Products);
    expect(n2Products).toBeLessThan(registry);

    expect(fake.calls.at(-1)?.sql).toBe("COMMIT");
  });

  it("rolls back when a copy statement fails", async () => {
    const fake = seedClient({
      target: emptySummary(),
      demo: summaryRow(),
      failOn: "INSERT INTO sales.orders",
    });

    await expect(
      runSeedDemoSales(fake, "org-new", { confirm: true }),
    ).rejects.toThrow("copy failed");

    expect(fake.calls.some((call) => call.sql.startsWith("INSERT"))).toBe(true);
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK");
    expect(fake.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  });

  it("never treats equal aggregates as an exact seed", async () => {
    const fake = seedClient({
      target: summaryRow(),
      demo: summaryRow(),
      fingerprints: [
        fingerprint({ customers: [{ row_value: `["a","A","City"]`, row_count: 1 }] }),
        fingerprint({ customers: [{ row_value: `["a","B","City"]`, row_count: 1 }] }),
      ],
    });

    await expect(
      runSeedDemoSales(fake, "org-same-totals", { confirm: true }),
    ).rejects.toBeInstanceOf(SeedConflictError);

    expect(fake.calls.some((call) => call.sql.startsWith("INSERT"))).toBe(false);
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK");
  });

  it("detects a missing fingerprint row", async () => {
    const fake = seedClient({
      target: summaryRow(),
      demo: summaryRow(),
      fingerprints: [
        fingerprint(),
        fingerprint({ customers: [{ row_value: `["a","A","City"]`, row_count: 1 }] }),
      ],
    });

    await expect(
      runSeedDemoSales(fake, "org-missing-row", { confirm: true }),
    ).rejects.toBeInstanceOf(SeedConflictError);
  });

  it("detects an extra fingerprint row", async () => {
    const fake = seedClient({
      target: summaryRow(),
      demo: summaryRow(),
      fingerprints: [
        fingerprint({
          customers: [
            { row_value: `["a","A","City"]`, row_count: 1 },
            { row_value: `["b","B","City"]`, row_count: 1 },
          ],
        }),
        fingerprint({ customers: [{ row_value: `["a","A","City"]`, row_count: 1 }] }),
      ],
    });

    await expect(
      runSeedDemoSales(fake, "org-extra-row", { confirm: true }),
    ).rejects.toBeInstanceOf(SeedConflictError);
  });

  it("distinguishes NULL from an empty string and matches canonical numeric/date text", async () => {
    const nullVsEmpty = seedClient({
      target: summaryRow(),
      demo: summaryRow(),
      fingerprints: [
        fingerprint({ customers: [{ row_value: `[null,1,"2026-01-01"]`, row_count: 1 }] }),
        fingerprint({ customers: [{ row_value: `["",1,"2026-01-01"]`, row_count: 1 }] }),
      ],
    });

    await expect(
      runSeedDemoSales(nullVsEmpty, "org-null", { confirm: true }),
    ).rejects.toBeInstanceOf(SeedConflictError);

    const canonicalMatch = seedClient({
      target: summaryRow(),
      demo: summaryRow(),
      fingerprints: [
        fingerprint({ customers: [{ row_value: `[null,1.00,"2026-01-01"]`, row_count: 1 }] }),
        fingerprint({ customers: [{ row_value: `[null,1.00,"2026-01-01"]`, row_count: 1 }] }),
      ],
    });

    const result = await runSeedDemoSales(canonicalMatch, "org-canonical", {
      confirm: true,
    });
    expect(result.alreadySeeded).toBe(true);
  });

  it("queries all fourteen table fingerprints for an exact comparison", async () => {
    const fake = seedClient({
      target: summaryRow(),
      demo: summaryRow(),
      fingerprints: [fingerprint(), fingerprint()],
    });

    await runSeedDemoSales(fake, "org-tables", { confirm: true });

    const tables = new Set(
      fake.calls
        .map((call) => call.sql.match(/'([a-z0-9_]+)' AS table_name/)?.[1])
        .filter((name): name is string => name !== undefined),
    );
    expect([...tables].sort()).toEqual([...SEED_FINGERPRINT_TABLES].sort());
  });

  it("does not treat a target with only 2NF rows as empty", async () => {
    const fake = seedClient({
      target: summaryRow({
        flat_sales: 0,
        sales_lines: 0,
        sales_line_products: 0,
        two_nf_order_headers: 1,
        two_nf_order_lines: 1,
        two_nf_line_products: 1,
        two_nf_product_catalog: 1,
        customers: 0,
        categories: 0,
        products: 0,
        orders: 0,
        order_items: 0,
        unallocated: 0,
        registry: 0,
        item_quantity: 0,
        item_revenue: "0.00",
        customer_emails: 0,
        product_keys: 0,
        order_ids: 0,
      }),
      demo: summaryRow(),
      fingerprints: [
        fingerprint({
          sales_2nf_order_lines: [{ row_value: `["ORD-1",1,"10.00"]`, row_count: 1 }],
        }),
        fingerprint({
          sales_2nf_order_lines: [{ row_value: `["ORD-2",1,"10.00"]`, row_count: 1 }],
        }),
      ],
    });

    await expect(
      runSeedDemoSales(fake, "org-only-2nf", { confirm: true }),
    ).rejects.toBeInstanceOf(SeedConflictError);

    expect(fake.calls.some((call) => call.sql.startsWith("INSERT"))).toBe(false);
    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK");
  });

  it("detects a missing 2NF fingerprint row", async () => {
    const fake = seedClient({
      target: summaryRow(),
      demo: summaryRow(),
      fingerprints: [
        fingerprint(),
        fingerprint({
          sales_2nf_order_lines: [{ row_value: `["ORD-1",1,"10.00"]`, row_count: 1 }],
        }),
      ],
    });

    await expect(
      runSeedDemoSales(fake, "org-missing-2nf", { confirm: true }),
    ).rejects.toBeInstanceOf(SeedConflictError);
  });

  it("detects an extra 2NF fingerprint row", async () => {
    const fake = seedClient({
      target: summaryRow(),
      demo: summaryRow(),
      fingerprints: [
        fingerprint({
          sales_2nf_order_lines: [
            { row_value: `["ORD-1",1,"10.00"]`, row_count: 1 },
            { row_value: `["ORD-2",1,"10.00"]`, row_count: 1 },
          ],
        }),
        fingerprint({
          sales_2nf_order_lines: [{ row_value: `["ORD-1",1,"10.00"]`, row_count: 1 }],
        }),
      ],
    });

    await expect(
      runSeedDemoSales(fake, "org-extra-2nf", { confirm: true }),
    ).rejects.toBeInstanceOf(SeedConflictError);
  });

  it("fails closed when a source line is missing or ambiguous", async () => {
    const fake = seedClient({
      target: emptySummary(),
      demo: summaryRow(),
      mappingBad: 1,
    });

    await expect(
      runSeedDemoSales(fake, "org-bad-mapping", { confirm: true }),
    ).rejects.toBeInstanceOf(SeedConflictError);

    const inserts = fake.calls
      .filter((call) => call.sql.startsWith("INSERT"))
      .map((call) => call.sql);
    expect(inserts).toHaveLength(3);
    expect(inserts.every((sql) => sql.startsWith("INSERT INTO staging."))).toBe(true);

    const mappingIndex = fake.calls.findIndex((call) =>
      call.sql.includes("HAVING COUNT(tl.line_id) <> 1"),
    );
    expect(mappingIndex).toBeGreaterThan(-1);
    for (const prefix of [
      "INSERT INTO staging.flat_sales",
      "INSERT INTO staging.sales_lines",
      "INSERT INTO staging.sales_line_products",
    ]) {
      const index = fake.calls.findIndex((call) => call.sql.startsWith(prefix));
      expect(index).toBeGreaterThan(-1);
      expect(index).toBeLessThan(mappingIndex);
    }

    expect(fake.calls.at(-1)?.sql).toBe("ROLLBACK");
  });
});
