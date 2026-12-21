/**
 * Parameterized fixture builders for the sales/staging domain (15 tables).
 *
 * They run on an RLS harness client inside the caller's transaction: they
 * never BEGIN, COMMIT or ROLLBACK, and they never set the tenant context. The
 * caller sets `app.tenant_id` with `setTenantContext` and rolls back with
 * `withRlsTransaction`.
 *
 * Two independent scenarios are built:
 * - normalized: one staging product occurrence -> normalized registry ->
 *   exactly one order item.
 * - quarantined: two staging product occurrences -> quarantined registry ->
 *   exactly one unallocated line.
 *
 * The deferred disposition validator is not exercised by these builders'
 * unit tests: its rules are only checked at COMMIT or SET CONSTRAINTS.
 */
import { RlsTestConfigError } from "./rls-test-database";
import type { RlsQuery } from "./rls-test-database";

/** pg returns int8 as a string; keep that shape end to end. */
export type GeneratedId = string;

export type NormalizedLineFixture = {
  orgId: string;
  stagingLineId: number;
  orderId: string;
  productKey: string;
  customerId: GeneratedId;
  categoryId: GeneratedId;
  productId: GeneratedId;
  orderItemId: GeneratedId;
};

export type QuarantinedLineFixture = {
  orgId: string;
  stagingLineId: number;
  orderId: string;
  productKeys: [string, string];
  customerId: GeneratedId;
};

export type LineFixtureInput = {
  orgId: string;
  /** Tenant/scenario marker used in every natural key. Lowercase, no spaces. */
  suffix: string;
  /** Explicit staging line id; unique per org. */
  lineId: number;
};

const ORG_ID = /^[a-z0-9][a-z0-9-]*$/;
const SUFFIX = /^[a-z0-9][a-z0-9-]*$/;

function assertInput(input: LineFixtureInput): void {
  if (!ORG_ID.test(input.orgId)) {
    throw new RlsTestConfigError("The fixture org id must be a lowercase tenant key.");
  }
  if (!SUFFIX.test(input.suffix)) {
    throw new RlsTestConfigError("The fixture suffix must be lowercase without spaces.");
  }
  if (!Number.isSafeInteger(input.lineId) || input.lineId <= 0) {
    throw new RlsTestConfigError("The fixture line id must be a positive integer.");
  }
}

/** Reads one generated id from RETURNING; the column name is static. */
async function insertReturning(
  tx: RlsQuery,
  sql: string,
  values: unknown[],
  column: string,
): Promise<GeneratedId> {
  const result = await tx.query(sql, values);
  const value = result.rows[0]?.[column];
  if (typeof value !== "string" && typeof value !== "number") {
    throw new RlsTestConfigError(`The fixture insert returned no ${column}.`);
  }
  return String(value);
}

// Every statement is static SQL with $n parameters. org_id is always $1.
const INSERT_FLAT_SALES = `
  INSERT INTO staging.flat_sales (
    org_id, order_id, order_date, customer_name, customer_email, customer_city,
    product_name, product_category, unit_price, quantity
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
  RETURNING row_id
`;

const INSERT_STAGING_LINE = `
  INSERT INTO staging.sales_lines (
    org_id, line_id, order_id, order_date, customer_name, customer_email, customer_city,
    unit_price, quantity
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
`;

const INSERT_STAGING_PRODUCT = `
  INSERT INTO staging.sales_line_products (
    org_id, line_id, product_index, product_name, product_category
  ) VALUES ($1, $2, $3, $4, $5)
`;

const INSERT_ORDER_HEADER = `
  INSERT INTO sales_2nf.order_headers (
    org_id, order_id, order_date, customer_name, customer_email, customer_city
  ) VALUES ($1, $2, $3, $4, $5, $6)
`;

const INSERT_ORDER_LINE = `
  INSERT INTO sales_2nf.order_lines (org_id, order_id, source_line_id, quantity, unit_price)
  VALUES ($1, $2, $3, $4, $5)
`;

const INSERT_PRODUCT_CATALOG = `
  INSERT INTO sales_2nf.product_catalog (org_id, product_key, display_name, product_category)
  VALUES ($1, $2, $3, $4)
`;

const INSERT_LINE_PRODUCT = `
  INSERT INTO sales_2nf.line_products (
    org_id, order_id, source_line_id, product_index, product_key
  ) VALUES ($1, $2, $3, $4, $5)
`;

const INSERT_SALES_CATEGORY = `
  INSERT INTO sales.categories (org_id, name_key, display_name)
  VALUES ($1, $2, $3)
  RETURNING category_id
`;

const INSERT_SALES_PRODUCT = `
  INSERT INTO sales.products (org_id, name_key, display_name, category_id)
  VALUES ($1, $2, $3, $4)
  RETURNING product_id
`;

const INSERT_SALES_CUSTOMER = `
  INSERT INTO sales.customers (org_id, email_key, display_name, city)
  VALUES ($1, $2, $3, $4)
  RETURNING customer_id
`;

const INSERT_SALES_ORDER = `
  INSERT INTO sales.orders (org_id, order_id, order_date, customer_id)
  VALUES ($1, $2, $3, $4)
`;

const INSERT_SOURCE_LINE_REGISTRY = `
  INSERT INTO sales.source_line_registry (org_id, source_line_id, disposition)
  VALUES ($1, $2, $3)
`;

const INSERT_ORDER_ITEM = `
  INSERT INTO sales.order_items (
    org_id, order_id, source_line_id, product_id, quantity, unit_price
  ) VALUES ($1, $2, $3, $4, $5, $6)
  RETURNING order_item_id
`;

const INSERT_UNALLOCATED_ORDER_LINE = `
  INSERT INTO sales.unallocated_order_lines (org_id, source_line_id, order_id, reason)
  VALUES ($1, $2, $3, $4)
`;

const INSERT_SALES_IDEMPOTENCY_KEY = `
  INSERT INTO sales.idempotency_keys (org_id, key_digest, request_hash, operation)
  VALUES ($1, $2, $3, 'create_order')
`;

const COMPLETE_SALES_IDEMPOTENCY_KEY = `
  UPDATE sales.idempotency_keys
  SET status = 'succeeded', completed_at = now(), order_id = $3, response = $4::jsonb
  WHERE org_id = $1 AND key_digest = $2
`;

const ORDER_DATE = "2026-01-15";

/** One standalone flat staging row; returns its serial row id. */
export async function buildFlatSales(
  tx: RlsQuery,
  input: { orgId: string; orderId: string },
): Promise<GeneratedId> {
  if (!ORG_ID.test(input.orgId)) {
    throw new RlsTestConfigError("The fixture org id must be a lowercase tenant key.");
  }

  return insertReturning(
    tx,
    INSERT_FLAT_SALES,
    [
      input.orgId,
      input.orderId,
      ORDER_DATE,
      "Flat Customer",
      `flat-${input.orderId.toLowerCase()}@example.test`,
      "Lahore",
      "Flat Widget",
      "Hardware",
      10,
      1,
    ],
    "row_id",
  );
}

/**
 * Scenario A: one normalized source line. Every parent id is captured with
 * RETURNING and passed to its children; no row is copied from another tenant.
 */
export async function buildNormalizedLine(
  tx: RlsQuery,
  input: LineFixtureInput,
): Promise<NormalizedLineFixture> {
  assertInput(input);

  const orderId = `ORD-${input.suffix.toUpperCase()}-NORM`;
  const productKey = `widget norm ${input.suffix}`;
  const email = `norm-${input.suffix}@example.test`;

  await tx.query(INSERT_STAGING_LINE, [
    input.orgId,
    input.lineId,
    orderId,
    ORDER_DATE,
    `Normalized ${input.suffix}`,
    email,
    "Lahore",
    10,
    1,
  ]);

  await tx.query(INSERT_STAGING_PRODUCT, [
    input.orgId,
    input.lineId,
    1,
    `Widget Norm ${input.suffix}`,
    "Hardware",
  ]);

  await tx.query(INSERT_ORDER_HEADER, [
    input.orgId,
    orderId,
    ORDER_DATE,
    `Normalized ${input.suffix}`,
    email,
    "Lahore",
  ]);

  await tx.query(INSERT_ORDER_LINE, [input.orgId, orderId, input.lineId, 1, 10]);

  await tx.query(INSERT_PRODUCT_CATALOG, [
    input.orgId,
    productKey,
    "Widget Normalized",
    "Hardware",
  ]);

  await tx.query(INSERT_LINE_PRODUCT, [input.orgId, orderId, input.lineId, 1, productKey]);

  const categoryId = await insertReturning(
    tx,
    INSERT_SALES_CATEGORY,
    [input.orgId, `hardware-${input.suffix}`, "Hardware"],
    "category_id",
  );

  const productId = await insertReturning(
    tx,
    INSERT_SALES_PRODUCT,
    [input.orgId, productKey, "Widget Normalized", categoryId],
    "product_id",
  );

  const customerId = await insertReturning(
    tx,
    INSERT_SALES_CUSTOMER,
    [input.orgId, email, `Normalized ${input.suffix}`, "Lahore"],
    "customer_id",
  );

  await tx.query(INSERT_SALES_ORDER, [input.orgId, orderId, ORDER_DATE, customerId]);

  await tx.query(INSERT_SOURCE_LINE_REGISTRY, [input.orgId, input.lineId, "normalized"]);

  const orderItemId = await insertReturning(
    tx,
    INSERT_ORDER_ITEM,
    [input.orgId, orderId, input.lineId, productId, 1, 10],
    "order_item_id",
  );

  return {
    orgId: input.orgId,
    stagingLineId: input.lineId,
    orderId,
    productKey,
    customerId,
    categoryId,
    productId,
    orderItemId,
  };
}

/**
 * Scenario B: one quarantined source line with two product occurrences. It is
 * independent of Scenario A (its own line id, order id and keys).
 */
export async function buildQuarantinedLine(
  tx: RlsQuery,
  input: LineFixtureInput,
): Promise<QuarantinedLineFixture> {
  assertInput(input);

  const orderId = `ORD-${input.suffix.toUpperCase()}-QUAR`;
  const productKeys: [string, string] = [
    `widget quar one ${input.suffix}`,
    `widget quar two ${input.suffix}`,
  ];
  const email = `quar-${input.suffix}@example.test`;

  await tx.query(INSERT_STAGING_LINE, [
    input.orgId,
    input.lineId,
    orderId,
    ORDER_DATE,
    `Quarantined ${input.suffix}`,
    email,
    "Karachi",
    5,
    2,
  ]);

  for (const [index, productKey] of productKeys.entries()) {
    await tx.query(INSERT_STAGING_PRODUCT, [
      input.orgId,
      input.lineId,
      index + 1,
      `Widget Quar ${index + 1} ${input.suffix}`,
      "Software",
    ]);

    await tx.query(INSERT_PRODUCT_CATALOG, [
      input.orgId,
      productKey,
      `Widget Quarantined ${index + 1}`,
      "Software",
    ]);
  }

  await tx.query(INSERT_ORDER_HEADER, [
    input.orgId,
    orderId,
    ORDER_DATE,
    `Quarantined ${input.suffix}`,
    email,
    "Karachi",
  ]);

  await tx.query(INSERT_ORDER_LINE, [input.orgId, orderId, input.lineId, 2, 5]);

  for (const [index, productKey] of productKeys.entries()) {
    await tx.query(INSERT_LINE_PRODUCT, [
      input.orgId,
      orderId,
      input.lineId,
      index + 1,
      productKey,
    ]);
  }

  const customerId = await insertReturning(
    tx,
    INSERT_SALES_CUSTOMER,
    [input.orgId, email, `Quarantined ${input.suffix}`, "Karachi"],
    "customer_id",
  );

  await tx.query(INSERT_SALES_ORDER, [input.orgId, orderId, ORDER_DATE, customerId]);

  await tx.query(INSERT_SOURCE_LINE_REGISTRY, [input.orgId, input.lineId, "quarantined"]);

  await tx.query(INSERT_UNALLOCATED_ORDER_LINE, [
    input.orgId,
    input.lineId,
    orderId,
    "multi_product_line",
  ]);

  return { orgId: input.orgId, stagingLineId: input.lineId, orderId, productKeys, customerId };
}

/**
 * Inserts a sales reservation in its only legal starting state,
 * `in_progress`. Nothing is reserved permanently: the caller finalizes it or
 * the transaction rolls back.
 */
export async function buildSalesIdempotencyKey(
  tx: RlsQuery,
  input: { orgId: string; keyDigest: string; requestHash: string },
): Promise<void> {
  if (!ORG_ID.test(input.orgId)) {
    throw new RlsTestConfigError("The fixture org id must be a lowercase tenant key.");
  }
  if (!/^[0-9a-f]{64}$/.test(input.keyDigest) || !/^[0-9a-f]{64}$/.test(input.requestHash)) {
    throw new RlsTestConfigError("Idempotency digests must be 64 lowercase hex characters.");
  }

  await tx.query(INSERT_SALES_IDEMPOTENCY_KEY, [
    input.orgId,
    input.keyDigest,
    input.requestHash,
  ]);
}

/** Moves the reservation to `succeeded`; the transition guard allows it once. */
export async function completeSalesIdempotencyKey(
  tx: RlsQuery,
  input: { orgId: string; keyDigest: string; orderId: string; response: unknown },
): Promise<void> {
  await tx.query(COMPLETE_SALES_IDEMPOTENCY_KEY, [
    input.orgId,
    input.keyDigest,
    input.orderId,
    JSON.stringify(input.response ?? {}),
  ]);
}
