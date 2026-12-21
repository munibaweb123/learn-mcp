import { describe, expect, it, vi } from "vitest";
import {
  buildFlatSales,
  buildNormalizedLine,
  buildQuarantinedLine,
  buildSalesIdempotencyKey,
  completeSalesIdempotencyKey,
} from "../helpers/sales-fixtures";
import { RlsTestConfigError } from "../helpers/rls-test-database";
import type { RlsQueryResult } from "../helpers/rls-test-database";

/**
 * Unit tests for the sales/staging fixture builders with a mocked client: no
 * database is contacted and no trigger is exercised. The deferred disposition
 * rules are only checked by PostgreSQL at COMMIT or SET CONSTRAINTS.
 */

const DEFAULT_IDS: Record<string, string[]> = {
  row_id: ["7001"],
  category_id: ["9001"],
  product_id: ["9101"],
  customer_id: ["8001", "8002"],
  order_item_id: ["9201"],
};

function fakeTx(ids: Record<string, string[]> = DEFAULT_IDS) {
  const calls: Array<{ text: string; values?: unknown[] }> = [];
  const queues = new Map(
    Object.entries(ids).map(([column, values]) => [column, [...values]]),
  );

  const query = vi.fn(
    async (text: string, values?: unknown[]): Promise<RlsQueryResult> => {
      calls.push({ text, values });
      const returning = text.match(/RETURNING\s+([a-z_]+)/i);
      if (!returning) return { rows: [] };
      const column = returning[1] as string;
      const value = queues.get(column)?.shift();
      return { rows: value === undefined ? [] : [{ [column]: value }] };
    },
  );

  return { tx: { query }, calls, query };
}

const insertCalls = (calls: Array<{ text: string; values?: unknown[] }>) =>
  calls.filter((call) => /^\s*INSERT INTO/i.test(call.text));

function position(calls: Array<{ text: string }>, fragment: string): number {
  return calls.findIndex((call) => call.text.includes(fragment));
}

describe("normalized source line", () => {
  it("parameterizes every value and scopes every insert to the tenant", async () => {
    const { tx, calls } = fakeTx();

    await buildNormalizedLine(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });

    expect(insertCalls(calls).length).toBeGreaterThan(0);
    for (const call of insertCalls(calls)) {
      expect(call.values?.[0]).toBe("rls-tenant-a");
      expect(call.text).not.toContain("rls-tenant-a");
      expect(call.text).not.toContain("ORD-A-NORM");
      expect(call.text).not.toContain("1001");
    }
  });

  it("returns generated ids and passes each parent id to its children", async () => {
    const { tx, calls } = fakeTx();

    const fixture = await buildNormalizedLine(tx, {
      orgId: "rls-tenant-a",
      suffix: "a",
      lineId: 1001,
    });

    expect(fixture).toMatchObject({
      customerId: "8001",
      categoryId: "9001",
      productId: "9101",
      orderItemId: "9201",
    });

    const orderItem = calls.find((call) => call.text.includes("INSERT INTO sales.order_items"));
    expect(orderItem?.values).toEqual([
      "rls-tenant-a",
      "ORD-A-NORM",
      1001,
      "9101",
      1,
      10,
    ]);

    const order = calls.find((call) => call.text.includes("INSERT INTO sales.orders"));
    expect(order?.values).toContain("8001");

    const product = calls.find((call) => call.text.includes("INSERT INTO sales.products"));
    expect(product?.values).toContain("9001");
  });

  it("builds exactly one normalized line with one order item and no quarantine", async () => {
    const { tx, calls } = fakeTx();

    await buildNormalizedLine(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });

    expect(position(calls, "INSERT INTO staging.sales_lines")).toBeGreaterThanOrEqual(0);
    expect(calls.filter((call) => call.text.includes("INSERT INTO staging.sales_line_products"))).toHaveLength(1);
    expect(calls.filter((call) => call.text.includes("INSERT INTO sales_2nf.line_products"))).toHaveLength(1);
    expect(calls.filter((call) => call.text.includes("INSERT INTO sales.order_items"))).toHaveLength(1);
    expect(calls.filter((call) => call.text.includes("INSERT INTO sales.unallocated_order_lines"))).toHaveLength(0);

    const registry = calls.find((call) => call.text.includes("INSERT INTO sales.source_line_registry"));
    expect(registry?.values).toEqual(["rls-tenant-a", 1001, "normalized"]);
  });
});

describe("quarantined source line", () => {
  it("builds one quarantined line with two occurrences and no order item", async () => {
    const { tx, calls } = fakeTx();

    const fixture = await buildQuarantinedLine(tx, {
      orgId: "rls-tenant-a",
      suffix: "a",
      lineId: 1002,
    });

    expect(fixture.productKeys).toHaveLength(2);
    expect(calls.filter((call) => call.text.includes("INSERT INTO staging.sales_line_products"))).toHaveLength(2);
    expect(calls.filter((call) => call.text.includes("INSERT INTO sales_2nf.product_catalog"))).toHaveLength(2);
    expect(calls.filter((call) => call.text.includes("INSERT INTO sales_2nf.line_products"))).toHaveLength(2);
    expect(calls.filter((call) => call.text.includes("INSERT INTO sales.order_items"))).toHaveLength(0);
    expect(calls.filter((call) => call.text.includes("INSERT INTO sales.unallocated_order_lines"))).toHaveLength(1);

    const registry = calls.find((call) => call.text.includes("INSERT INTO sales.source_line_registry"));
    expect(registry?.values).toEqual(["rls-tenant-a", 1002, "quarantined"]);

    const unallocated = calls.find((call) =>
      call.text.includes("INSERT INTO sales.unallocated_order_lines"),
    );
    expect(unallocated?.values).toEqual([
      "rls-tenant-a",
      1002,
      "ORD-A-QUAR",
      "multi_product_line",
    ]);
  });

  it("stays independent of the normalized line", async () => {
    const normalized = fakeTx();
    const quarantined = fakeTx();

    await buildNormalizedLine(normalized.tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });
    await buildQuarantinedLine(quarantined.tx, {
      orgId: "rls-tenant-a",
      suffix: "a",
      lineId: 1002,
    });

    const normalizedText = normalized.calls.map((call) => call.text).join("\n");
    const quarantinedText = quarantined.calls.map((call) => call.text).join("\n");

    expect(normalizedText).not.toContain("sales.unallocated_order_lines");
    expect(quarantinedText).not.toContain("sales.order_items");
    expect(normalized.calls.some((call) => call.values?.includes("ORD-A-NORM"))).toBe(true);
    expect(quarantined.calls.some((call) => call.values?.includes("ORD-A-QUAR"))).toBe(true);
  });
});

describe("tenant isolation of the fixtures", () => {
  it("uses distinct natural keys for Tenant A and Tenant B", async () => {
    const a = fakeTx();
    const b = fakeTx();

    await buildNormalizedLine(a.tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });
    await buildNormalizedLine(b.tx, { orgId: "rls-tenant-b", suffix: "b", lineId: 2001 });

    const valuesOf = (calls: Array<{ values?: unknown[] }>) =>
      calls.flatMap((call) => (call.values ?? []).map(String));

    const aValues = valuesOf(a.calls);
    const bValues = valuesOf(b.calls);

    const aMarkers = ["rls-tenant-a", "ORD-A-NORM", "widget norm a", "norm-a@example.test", "hardware-a"];
    const bMarkers = ["rls-tenant-b", "ORD-B-NORM", "widget norm b", "norm-b@example.test", "hardware-b"];

    for (const marker of aMarkers) {
      expect(aValues).toContain(marker);
      expect(bValues).not.toContain(marker);
    }
    for (const marker of bMarkers) {
      expect(bValues).toContain(marker);
      expect(aValues).not.toContain(marker);
    }
  });

  it("never copies rows with INSERT ... SELECT", async () => {
    const { tx, calls } = fakeTx();

    await buildNormalizedLine(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });
    await buildQuarantinedLine(tx, { orgId: "rls-tenant-b", suffix: "b", lineId: 2002 });

    for (const call of insertCalls(calls)) {
      expect(call.text).not.toMatch(/INSERT\s+INTO[\s\S]*\bSELECT\b/i);
    }
  });
});

describe("builder insertion order and transaction ownership", () => {
  it("inserts every parent before its children", async () => {
    const { tx, calls } = fakeTx();

    await buildNormalizedLine(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });

    const before = (parent: string, child: string) => {
      expect(position(calls, parent)).toBeGreaterThanOrEqual(0);
      expect(position(calls, child)).toBeGreaterThan(position(calls, parent));
    };

    before("INSERT INTO staging.sales_lines", "INSERT INTO staging.sales_line_products");
    before("INSERT INTO sales_2nf.order_headers", "INSERT INTO sales_2nf.order_lines");
    before("INSERT INTO sales_2nf.order_lines", "INSERT INTO sales_2nf.line_products");
    before("INSERT INTO sales_2nf.product_catalog", "INSERT INTO sales_2nf.line_products");
    before("INSERT INTO sales.categories", "INSERT INTO sales.products");
    before("INSERT INTO sales.customers", "INSERT INTO sales.orders");
    before("INSERT INTO sales.orders", "INSERT INTO sales.order_items");
    before("INSERT INTO sales.products", "INSERT INTO sales.order_items");
    before("INSERT INTO sales.source_line_registry", "INSERT INTO sales.order_items");
  });

  it("never begins, commits or rolls back the caller's transaction", async () => {
    const { tx, calls } = fakeTx();

    await buildNormalizedLine(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1001 });
    await buildQuarantinedLine(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 1002 });
    await buildFlatSales(tx, { orgId: "rls-tenant-a", orderId: "ORD-A-FLAT" });

    for (const call of calls) {
      expect(call.text).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i);
    }
  });
});

describe("flat sales and sales idempotency", () => {
  it("returns the serial row id for one tenant-scoped flat row", async () => {
    const { tx, calls } = fakeTx();

    const rowId = await buildFlatSales(tx, { orgId: "rls-tenant-b", orderId: "ORD-B-FLAT" });

    expect(rowId).toBe("7001");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.values?.[0]).toBe("rls-tenant-b");
    expect(calls[0]?.values?.[1]).toBe("ORD-B-FLAT");
  });

  it("starts the reservation in_progress and finalizes it with a parameterized UPDATE", async () => {
    const { tx, calls } = fakeTx();
    const digest = "a".repeat(64);
    const hash = "b".repeat(64);

    await buildSalesIdempotencyKey(tx, {
      orgId: "rls-tenant-a",
      keyDigest: digest,
      requestHash: hash,
    });
    await completeSalesIdempotencyKey(tx, {
      orgId: "rls-tenant-a",
      keyDigest: digest,
      orderId: "ORD-A-NORM",
      response: { ok: true },
    });

    expect(calls[0]?.text).toMatch(/INSERT INTO sales.idempotency_keys/);
    expect(calls[0]?.text).not.toMatch(/status/);
    expect(calls[0]?.values).toEqual(["rls-tenant-a", digest, hash]);

    expect(calls[1]?.text).toMatch(/UPDATE sales.idempotency_keys/);
    expect(calls[1]?.text).toMatch(/status = 'succeeded'/);
    expect(calls[1]?.values).toEqual([
      "rls-tenant-a",
      digest,
      "ORD-A-NORM",
      JSON.stringify({ ok: true }),
    ]);

    for (const call of calls) {
      expect(call.text).not.toMatch(/rls-tenant-a/);
      expect(call.text).not.toMatch(/\bCOMMIT\b/i);
    }
  });

  it("refuses malformed fixture inputs before querying", async () => {
    const { tx, query } = fakeTx();

    await expect(
      buildNormalizedLine(tx, { orgId: "Tenant A", suffix: "a", lineId: 1 }),
    ).rejects.toBeInstanceOf(RlsTestConfigError);
    await expect(
      buildNormalizedLine(tx, { orgId: "rls-tenant-a", suffix: "has space", lineId: 1 }),
    ).rejects.toBeInstanceOf(RlsTestConfigError);
    await expect(
      buildQuarantinedLine(tx, { orgId: "rls-tenant-a", suffix: "a", lineId: 0 }),
    ).rejects.toBeInstanceOf(RlsTestConfigError);
    await expect(
      buildSalesIdempotencyKey(tx, { orgId: "rls-tenant-a", keyDigest: "short", requestHash: "b".repeat(64) }),
    ).rejects.toBeInstanceOf(RlsTestConfigError);

    expect(query).not.toHaveBeenCalled();
  });
});
