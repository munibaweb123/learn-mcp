import { withPgClient } from "./db/client";

/**
 * The sales data layer for the read-only MCP tools.
 *
 * Every data query is a fixed SQL string with `$1` bound to the authenticated
 * organization. Callers pass the org from verified auth context; no tool
 * argument ever reaches a SQL string. There is no query builder and no
 * model-generated SQL.
 */

export const SALES_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "orders_by_month",
  "average_order_value",
  "customer_city_breakdown",
  "category_share",
  "repeat_customers",
  "product_month_trend",
] as const;

export type SalesQuestion = (typeof SALES_QUESTIONS)[number];

export type SalesQueryOptions = {
  /** Maximum rows for the questions that rank or list. */
  limit: number;
};

export type SalesRow = Record<string, unknown>;

export type SchemaDescription = {
  tables: SalesRow[];
  constraints: SalesRow[];
  indexes: SalesRow[];
  note: string;
};

export type BusinessAnswer = {
  question: SalesQuestion;
  rowCount: number;
  rows: SalesRow[];
};

export type DesignComparison = {
  twoNf: {
    orderLines: number;
    productOccurrences: number;
  };
  threeNf: {
    registry: number;
    orderItems: number;
    quarantined: number;
    normalizedQuantity: number;
    quarantinedQuantity: number;
  };
  notes: string[];
};

export type SeedSummary = {
  flatSales: number;
  salesLines: number;
  salesLineProducts: number;
  twoNfOrderHeaders: number;
  twoNfOrderLines: number;
  twoNfLineProducts: number;
  twoNfProductCatalog: number;
  customers: number;
  categories: number;
  products: number;
  orders: number;
  orderItems: number;
  unallocated: number;
  registry: number;
  itemQuantity: number;
  itemRevenue: string;
  customerEmails: number;
  productKeys: number;
  orderIds: number;
};

export type SeedResult = {
  sourceOrgId: string;
  targetOrgId: string;
  dryRun: boolean;
  alreadySeeded: boolean;
  conflict: boolean;
  target: SeedSummary;
  demo: SeedSummary;
};

export class SeedConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedConflictError";
  }
}

export type SalesStore = {
  describeSchema(): Promise<SchemaDescription>;
  answerBusinessQuestion(
    orgId: string,
    question: SalesQuestion,
    options: SalesQueryOptions,
  ): Promise<BusinessAnswer>;
  compareDesigns(orgId: string): Promise<DesignComparison>;
  seedDemoSales(orgId: string, options: { confirm: boolean }): Promise<SeedResult>;
};

type QuestionQuery = {
  title: string;
  sql: string;
  usesLimit: boolean;
};

const QUESTION_QUERIES: Record<SalesQuestion, QuestionQuery> = {
  monthly_revenue: {
    title: "Monthly revenue",
    usesLimit: false,
    sql: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        SUM(i.quantity * i.unit_price)::numeric(14, 2) AS revenue,
        COUNT(DISTINCT o.order_id)::int AS orders_with_items
      FROM sales.orders o
      JOIN sales.order_items i
        ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1
    `,
  },
  top_products: {
    title: "Top products",
    usesLimit: true,
    sql: `
      SELECT
        p.display_name AS product,
        c.display_name AS category,
        SUM(i.quantity)::int AS units_sold,
        SUM(i.quantity * i.unit_price)::numeric(14, 2) AS revenue
      FROM sales.order_items i
      JOIN sales.products p
        ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN sales.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1
      GROUP BY p.product_id, p.display_name, c.display_name
      ORDER BY revenue DESC, product
      LIMIT $2
    `,
  },
  best_customers: {
    title: "Best customers",
    usesLimit: true,
    sql: `
      SELECT
        cu.display_name AS customer,
        cu.email_key AS email,
        cu.city,
        COUNT(DISTINCT o.order_id)::int AS orders,
        SUM(i.quantity * i.unit_price)::numeric(14, 2) AS revenue
      FROM sales.customers cu
      JOIN sales.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN sales.order_items i
        ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.display_name, cu.email_key, cu.city
      ORDER BY revenue DESC, customer
      LIMIT $2
    `,
  },
  revenue_by_category: {
    title: "Revenue by category",
    usesLimit: false,
    sql: `
      SELECT
        c.display_name AS category,
        SUM(i.quantity)::int AS units_sold,
        SUM(i.quantity * i.unit_price)::numeric(14, 2) AS revenue
      FROM sales.order_items i
      JOIN sales.products p
        ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN sales.categories c
        ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1
      GROUP BY c.category_id, c.display_name
      ORDER BY revenue DESC, category
    `,
  },
  orders_by_month: {
    title: "Orders by month",
    usesLimit: false,
    sql: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        COUNT(DISTINCT o.order_id)::int AS orders,
        COUNT(DISTINCT i.order_id)::int AS orders_with_items,
        COALESCE(SUM(i.quantity), 0)::int AS items_sold
      FROM sales.orders o
      LEFT JOIN sales.order_items i
        ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1
    `,
  },
  average_order_value: {
    title: "Average order value",
    usesLimit: false,
    sql: `
      WITH per_order AS (
        SELECT
          o.org_id,
          o.order_id,
          SUM(i.quantity * i.unit_price) AS order_value
        FROM sales.orders o
        JOIN sales.order_items i
          ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = $1
        GROUP BY o.org_id, o.order_id
      )
      SELECT
        COUNT(*)::int AS orders_with_items,
        ROUND(AVG(order_value), 2)::numeric(14, 2) AS average_order_value,
        ((SELECT COUNT(*)::int FROM sales.orders o WHERE o.org_id = $1) - COUNT(*)::int) AS empty_orders
      FROM per_order
    `,
  },
  customer_city_breakdown: {
    title: "Customer city breakdown",
    usesLimit: false,
    sql: `
      SELECT
        cu.city,
        COUNT(DISTINCT cu.customer_id)::int AS customers,
        COUNT(DISTINCT o.order_id)::int AS orders,
        COALESCE(SUM(i.quantity * i.unit_price), 0)::numeric(14, 2) AS revenue
      FROM sales.customers cu
      LEFT JOIN sales.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      LEFT JOIN sales.order_items i
        ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.city
      ORDER BY revenue DESC, city
    `,
  },
  category_share: {
    title: "Category share of revenue",
    usesLimit: false,
    sql: `
      WITH category_revenue AS (
        SELECT
          c.category_id,
          c.display_name AS category,
          SUM(i.quantity * i.unit_price) AS revenue
        FROM sales.order_items i
        JOIN sales.products p
          ON p.org_id = i.org_id AND p.product_id = i.product_id
        JOIN sales.categories c
          ON c.org_id = p.org_id AND c.category_id = p.category_id
        WHERE i.org_id = $1
        GROUP BY c.category_id, c.display_name
      )
      SELECT
        category,
        revenue::numeric(14, 2) AS revenue,
        ROUND(100 * revenue / NULLIF(SUM(revenue) OVER (), 0), 2)::numeric(5, 2) AS share_percent
      FROM category_revenue
      ORDER BY revenue DESC, category
    `,
  },
  repeat_customers: {
    title: "Repeat customers",
    usesLimit: true,
    sql: `
      SELECT
        cu.display_name AS customer,
        cu.email_key AS email,
        cu.city,
        COUNT(DISTINCT o.order_id)::int AS orders_with_items
      FROM sales.customers cu
      JOIN sales.orders o
        ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN sales.order_items i
        ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.display_name, cu.email_key, cu.city
      HAVING COUNT(DISTINCT o.order_id) > 1
      ORDER BY orders_with_items DESC, customer
      LIMIT $2
    `,
  },
  product_month_trend: {
    title: "Product month trend",
    usesLimit: true,
    sql: `
      SELECT
        p.display_name AS product,
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        SUM(i.quantity)::int AS units_sold,
        SUM(i.quantity * i.unit_price)::numeric(14, 2) AS revenue
      FROM sales.order_items i
      JOIN sales.orders o
        ON o.org_id = i.org_id AND o.order_id = i.order_id
      JOIN sales.products p
        ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1
      GROUP BY p.product_id, p.display_name, 2
      ORDER BY product, month
      LIMIT $2
    `,
  },
};

export function salesQuestionTitle(question: SalesQuestion): string {
  return QUESTION_QUERIES[question].title;
}

const DESCRIBE_TABLES_SQL = `
  SELECT
    n.nspname AS schema_name,
    c.relname AS table_name,
    a.attnum AS position,
    a.attname AS column_name,
    format_type(a.atttypid, a.atttypmod) AS data_type,
    a.attnotnull AS not_null
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a
    ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  WHERE n.nspname IN ('sales', 'sales_2nf', 'staging')
    AND c.relkind IN ('r', 'p')
  ORDER BY n.nspname, c.relname, a.attnum
`;

const DESCRIBE_CONSTRAINTS_SQL = `
  SELECT
    n.nspname AS schema_name,
    c.relname AS table_name,
    con.conname AS constraint_name,
    con.contype AS constraint_type,
    pg_get_constraintdef(con.oid) AS definition
  FROM pg_constraint con
  JOIN pg_class c ON c.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('sales', 'sales_2nf', 'staging')
    AND con.contype <> 'n'
  ORDER BY n.nspname, c.relname, con.conname
`;

const DESCRIBE_INDEXES_SQL = `
  SELECT
    schemaname AS schema_name,
    tablename AS table_name,
    indexname AS index_name,
    indexdef AS definition
  FROM pg_indexes
  WHERE schemaname IN ('sales', 'sales_2nf', 'staging')
  ORDER BY schemaname, tablename, indexname
`;

const COMPARE_DESIGNS_SQL = `
  SELECT
    (SELECT COUNT(*)::int FROM sales_2nf.order_lines WHERE org_id = $1) AS two_nf_order_lines,
    (SELECT COUNT(*)::int FROM sales_2nf.line_products WHERE org_id = $1) AS two_nf_product_occurrences,
    (SELECT COUNT(*)::int FROM sales.source_line_registry WHERE org_id = $1) AS three_nf_registry,
    (SELECT COUNT(*)::int FROM sales.order_items WHERE org_id = $1) AS three_nf_order_items,
    (SELECT COUNT(*)::int FROM sales.unallocated_order_lines WHERE org_id = $1) AS three_nf_quarantined,
    (SELECT COALESCE(SUM(quantity), 0)::int FROM sales.order_items WHERE org_id = $1) AS normalized_quantity,
    (SELECT COALESCE(SUM(ol.quantity), 0)::int
     FROM sales.unallocated_order_lines u
     JOIN sales_2nf.order_lines ol
       ON ol.org_id = u.org_id AND ol.source_line_id = u.source_line_id
     WHERE u.org_id = $1) AS quarantined_quantity
`;

const COMPARE_DESIGN_NOTES = [
  "2NF keeps one row per source line and one row per product occurrence, repeating order and product facts.",
  "3NF stores customers, categories, products and orders once, with order items holding the sale.",
  "A multi-product source line is quarantined whole, so no price or quantity is split.",
  "unit_price on order_items is the price at the time of sale, a deliberate exception to 3NF.",
  "The counts show the same source lines represented as normalized items plus quarantined lines.",
];

const SCHEMA_NOTE =
  "Structure only: schemas sales, sales_2nf and staging, no business rows. " +
  "sales.order_items keeps unit_price as the historical sale price, a deliberate exception to 3NF.";

const SEED_SOURCE_ORG = "demo-company";
const SEED_LOCK_KEY = 684322;

const SEED_SUMMARY_SQL = `
  SELECT
    (SELECT COUNT(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_sales,
    (SELECT COUNT(*)::int FROM staging.sales_lines WHERE org_id = $1) AS sales_lines,
    (SELECT COUNT(*)::int FROM staging.sales_line_products WHERE org_id = $1) AS sales_line_products,
    (SELECT COUNT(*)::int FROM sales_2nf.order_headers WHERE org_id = $1) AS two_nf_order_headers,
    (SELECT COUNT(*)::int FROM sales_2nf.order_lines WHERE org_id = $1) AS two_nf_order_lines,
    (SELECT COUNT(*)::int FROM sales_2nf.line_products WHERE org_id = $1) AS two_nf_line_products,
    (SELECT COUNT(*)::int FROM sales_2nf.product_catalog WHERE org_id = $1) AS two_nf_product_catalog,
    (SELECT COUNT(*)::int FROM sales.customers WHERE org_id = $1) AS customers,
    (SELECT COUNT(*)::int FROM sales.categories WHERE org_id = $1) AS categories,
    (SELECT COUNT(*)::int FROM sales.products WHERE org_id = $1) AS products,
    (SELECT COUNT(*)::int FROM sales.orders WHERE org_id = $1) AS orders,
    (SELECT COUNT(*)::int FROM sales.order_items WHERE org_id = $1) AS order_items,
    (SELECT COUNT(*)::int FROM sales.unallocated_order_lines WHERE org_id = $1) AS unallocated,
    (SELECT COUNT(*)::int FROM sales.source_line_registry WHERE org_id = $1) AS registry,
    (SELECT COALESCE(SUM(quantity), 0)::int FROM sales.order_items WHERE org_id = $1) AS item_quantity,
    (SELECT COALESCE(SUM(quantity * unit_price), 0)::numeric(14, 2)::text FROM sales.order_items WHERE org_id = $1) AS item_revenue,
    (SELECT COUNT(DISTINCT email_key)::int FROM sales.customers WHERE org_id = $1) AS customer_emails,
    (SELECT COUNT(DISTINCT name_key)::int FROM sales.products WHERE org_id = $1) AS product_keys,
    (SELECT COUNT(DISTINCT order_id)::int FROM sales.orders WHERE org_id = $1) AS order_ids
`;

const SEED_DUPLICATE_ORDER_SQL = `
  SELECT COUNT(*)::int AS duplicates
  FROM (
    SELECT order_id
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY order_id
    HAVING COUNT(*) > 1
  ) d
`;

const SEED_LINE_MAPPING_SQL = `
  SELECT COUNT(*)::int AS bad
  FROM (
    SELECT dol.source_line_id, COUNT(tl.line_id) AS matches
    FROM sales_2nf.order_lines dol
    JOIN staging.sales_lines dsl
      ON dsl.org_id = $2 AND dsl.line_id = dol.source_line_id
    LEFT JOIN staging.sales_lines tl
      ON tl.org_id = $1 AND tl.order_id = dsl.order_id
    WHERE dol.org_id = $2
    GROUP BY dol.source_line_id
    HAVING COUNT(tl.line_id) <> 1
  ) m
`;

const SEED_STAGING_COPY_SQL = [
  `INSERT INTO staging.flat_sales
     (org_id, order_id, order_date, customer_name, customer_email,
      customer_city, product_name, product_category, unit_price, quantity)
   SELECT $1, order_id, order_date, customer_name, customer_email,
          customer_city, product_name, product_category, unit_price, quantity
   FROM staging.flat_sales
   WHERE org_id = $2
   ORDER BY order_id`,

  `INSERT INTO staging.sales_lines
     (org_id, line_id, order_id, order_date, customer_name, customer_email,
      customer_city, unit_price, quantity)
   SELECT $1, tf.row_id, sl.order_id, sl.order_date, sl.customer_name,
          sl.customer_email, sl.customer_city, sl.unit_price, sl.quantity
   FROM staging.sales_lines sl
   JOIN staging.flat_sales df
     ON df.org_id = $2 AND df.row_id = sl.line_id
   JOIN staging.flat_sales tf
     ON tf.org_id = $1 AND tf.order_id = df.order_id
   ORDER BY sl.line_id`,

  `INSERT INTO staging.sales_line_products
     (org_id, line_id, product_index, product_name, product_category)
   SELECT $1, tl.line_id, sp.product_index, sp.product_name, sp.product_category
   FROM staging.sales_line_products sp
   JOIN staging.sales_lines sl
     ON sl.org_id = $2 AND sl.line_id = sp.line_id
   JOIN staging.sales_lines tl
     ON tl.org_id = $1 AND tl.order_id = sl.order_id
   ORDER BY sp.line_id, sp.product_index`,
];

const SEED_COPY_SQL = [
  `INSERT INTO sales.customers (org_id, email_key, display_name, city)
   SELECT $1, email_key, display_name, city
   FROM sales.customers
   WHERE org_id = $2
   ORDER BY email_key`,

  `INSERT INTO sales.categories (org_id, name_key, display_name)
   SELECT $1, name_key, display_name
   FROM sales.categories
   WHERE org_id = $2
   ORDER BY name_key`,

  `INSERT INTO sales.products (org_id, name_key, display_name, category_id)
   SELECT $1, p.name_key, p.display_name, tc.category_id
   FROM sales.products p
   JOIN sales.categories dc
     ON dc.org_id = $2 AND dc.category_id = p.category_id
   JOIN sales.categories tc
     ON tc.org_id = $1 AND tc.name_key = dc.name_key
   WHERE p.org_id = $2
   ORDER BY p.name_key`,

  `INSERT INTO sales.orders (org_id, order_id, order_date, customer_id)
   SELECT $1, o.order_id, o.order_date, tc.customer_id
   FROM sales.orders o
   JOIN sales.customers dc
     ON dc.org_id = $2 AND dc.customer_id = o.customer_id
   JOIN sales.customers tc
     ON tc.org_id = $1 AND tc.email_key = dc.email_key
   WHERE o.org_id = $2
   ORDER BY o.order_id`,

  `INSERT INTO sales_2nf.order_headers
     (org_id, order_id, order_date, customer_name, customer_email, customer_city)
   SELECT $1, order_id, order_date, customer_name, customer_email, customer_city
   FROM sales_2nf.order_headers
   WHERE org_id = $2
   ORDER BY order_id`,

  `INSERT INTO sales_2nf.product_catalog
     (org_id, product_key, display_name, product_category)
   SELECT $1, product_key, display_name, product_category
   FROM sales_2nf.product_catalog
   WHERE org_id = $2
   ORDER BY product_key`,

  `INSERT INTO sales_2nf.order_lines
     (org_id, order_id, source_line_id, quantity, unit_price)
   SELECT $1, dol.order_id, tl.line_id, dol.quantity, dol.unit_price
   FROM sales_2nf.order_lines dol
   JOIN staging.sales_lines dsl
     ON dsl.org_id = $2 AND dsl.line_id = dol.source_line_id
   JOIN staging.sales_lines tl
     ON tl.org_id = $1 AND tl.order_id = dsl.order_id
   WHERE dol.org_id = $2
   ORDER BY dol.order_id, tl.line_id`,

  `INSERT INTO sales_2nf.line_products
     (org_id, order_id, source_line_id, product_index, product_key)
   SELECT $1, dlp.order_id, tol.source_line_id, dlp.product_index, dlp.product_key
   FROM sales_2nf.line_products dlp
   JOIN sales_2nf.order_lines dol
     ON dol.org_id = $2 AND dol.source_line_id = dlp.source_line_id
   JOIN sales_2nf.order_lines tol
     ON tol.org_id = $1 AND tol.order_id = dol.order_id
   WHERE dlp.org_id = $2
   ORDER BY dlp.order_id, dlp.product_index`,

  `INSERT INTO sales.source_line_registry (org_id, source_line_id, disposition)
   SELECT $1, tl.line_id, r.disposition
   FROM sales.source_line_registry r
   JOIN staging.sales_lines dsl
     ON dsl.org_id = $2 AND dsl.line_id = r.source_line_id
   JOIN staging.sales_lines tl
     ON tl.org_id = $1 AND tl.order_id = dsl.order_id
   ORDER BY tl.line_id`,

  `INSERT INTO sales.order_items
     (org_id, order_id, source_line_id, product_id, quantity, unit_price, disposition)
   SELECT $1, oi.order_id, tl.line_id, tp.product_id, oi.quantity, oi.unit_price, 'normalized'
   FROM sales.order_items oi
   JOIN staging.sales_lines dsl
     ON dsl.org_id = $2 AND dsl.line_id = oi.source_line_id
   JOIN staging.sales_lines tl
     ON tl.org_id = $1 AND tl.order_id = dsl.order_id
   JOIN sales.products dp
     ON dp.org_id = $2 AND dp.product_id = oi.product_id
   JOIN sales.products tp
     ON tp.org_id = $1 AND tp.name_key = dp.name_key
   WHERE oi.org_id = $2
   ORDER BY oi.order_id, oi.source_line_id`,

  `INSERT INTO sales.unallocated_order_lines
     (org_id, source_line_id, order_id, reason, disposition)
   SELECT $1, tl.line_id, u.order_id, u.reason, 'quarantined'
   FROM sales.unallocated_order_lines u
   JOIN staging.sales_lines dsl
     ON dsl.org_id = $2 AND dsl.line_id = u.source_line_id
   JOIN staging.sales_lines tl
     ON tl.org_id = $1 AND tl.order_id = dsl.order_id
   WHERE u.org_id = $2
   ORDER BY tl.line_id`,
];

export type SeedQueryClient = {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

function readSeedSummary(row: Record<string, unknown>): SeedSummary {
  return {
    flatSales: Number(row.flat_sales ?? 0),
    salesLines: Number(row.sales_lines ?? 0),
    salesLineProducts: Number(row.sales_line_products ?? 0),
    twoNfOrderHeaders: Number(row.two_nf_order_headers ?? 0),
    twoNfOrderLines: Number(row.two_nf_order_lines ?? 0),
    twoNfLineProducts: Number(row.two_nf_line_products ?? 0),
    twoNfProductCatalog: Number(row.two_nf_product_catalog ?? 0),
    customers: Number(row.customers ?? 0),
    categories: Number(row.categories ?? 0),
    products: Number(row.products ?? 0),
    orders: Number(row.orders ?? 0),
    orderItems: Number(row.order_items ?? 0),
    unallocated: Number(row.unallocated ?? 0),
    registry: Number(row.registry ?? 0),
    itemQuantity: Number(row.item_quantity ?? 0),
    itemRevenue: String(row.item_revenue ?? "0.00"),
    customerEmails: Number(row.customer_emails ?? 0),
    productKeys: Number(row.product_keys ?? 0),
    orderIds: Number(row.order_ids ?? 0),
  };
}

function summaryHasRows(summary: SeedSummary): boolean {
  return (
    summary.flatSales +
      summary.salesLines +
      summary.salesLineProducts +
      summary.twoNfOrderHeaders +
      summary.twoNfOrderLines +
      summary.twoNfLineProducts +
      summary.twoNfProductCatalog +
      summary.orders +
      summary.orderItems +
      summary.unallocated +
      summary.registry >
    0
  );
}

export const SEED_FINGERPRINT_TABLES = [
  "flat_sales",
  "sales_lines",
  "sales_line_products",
  "sales_2nf_order_headers",
  "sales_2nf_order_lines",
  "sales_2nf_line_products",
  "sales_2nf_product_catalog",
  "customers",
  "categories",
  "products",
  "orders",
  "source_line_registry",
  "order_items",
  "unallocated_order_lines",
] as const;

export type SeedFingerprintTable = (typeof SEED_FINGERPRINT_TABLES)[number];

/** Sorted `row_count:canonical_row` entries per copied table. */
export type SeedFingerprint = Record<SeedFingerprintTable, string[]>;

const SEED_FINGERPRINT_SQL: Record<SeedFingerprintTable, string> = {
  flat_sales: `
    SELECT 'flat_sales' AS table_name,
           jsonb_build_array(order_id, order_date, customer_name, customer_email,
                             customer_city, product_name, product_category,
                             unit_price, quantity)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM staging.flat_sales
    WHERE org_id = $1
    GROUP BY order_id, order_date, customer_name, customer_email, customer_city,
             product_name, product_category, unit_price, quantity
    ORDER BY 2
  `,
  sales_lines: `
    SELECT 'sales_lines' AS table_name,
           jsonb_build_array(order_id, order_date, customer_name, customer_email,
                             customer_city, unit_price, quantity)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM staging.sales_lines
    WHERE org_id = $1
    GROUP BY order_id, order_date, customer_name, customer_email, customer_city,
             unit_price, quantity
    ORDER BY 2
  `,
  sales_line_products: `
    SELECT 'sales_line_products' AS table_name,
           jsonb_build_array(l.order_id, p.product_index, p.product_name,
                             p.product_category)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM staging.sales_line_products p
    JOIN staging.sales_lines l
      ON l.org_id = p.org_id AND l.line_id = p.line_id
    WHERE p.org_id = $1
    GROUP BY l.order_id, p.product_index, p.product_name, p.product_category
    ORDER BY 2
  `,
  sales_2nf_order_headers: `
    SELECT 'sales_2nf_order_headers' AS table_name,
           jsonb_build_array(order_id, order_date, customer_name, customer_email,
                             customer_city)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM sales_2nf.order_headers
    WHERE org_id = $1
    GROUP BY order_id, order_date, customer_name, customer_email, customer_city
    ORDER BY 2
  `,
  sales_2nf_order_lines: `
    SELECT 'sales_2nf_order_lines' AS table_name,
           jsonb_build_array(order_id, quantity, unit_price)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM sales_2nf.order_lines
    WHERE org_id = $1
    GROUP BY order_id, quantity, unit_price
    ORDER BY 2
  `,
  sales_2nf_line_products: `
    SELECT 'sales_2nf_line_products' AS table_name,
           jsonb_build_array(order_id, product_index, product_key)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM sales_2nf.line_products
    WHERE org_id = $1
    GROUP BY order_id, product_index, product_key
    ORDER BY 2
  `,
  sales_2nf_product_catalog: `
    SELECT 'sales_2nf_product_catalog' AS table_name,
           jsonb_build_array(product_key, display_name, product_category)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM sales_2nf.product_catalog
    WHERE org_id = $1
    GROUP BY product_key, display_name, product_category
    ORDER BY 2
  `,
  customers: `
    SELECT 'customers' AS table_name,
           jsonb_build_array(email_key, display_name, city)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM sales.customers
    WHERE org_id = $1
    GROUP BY email_key, display_name, city
    ORDER BY 2
  `,
  categories: `
    SELECT 'categories' AS table_name,
           jsonb_build_array(name_key, display_name)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM sales.categories
    WHERE org_id = $1
    GROUP BY name_key, display_name
    ORDER BY 2
  `,
  products: `
    SELECT 'products' AS table_name,
           jsonb_build_array(p.name_key, p.display_name, c.name_key)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM sales.products p
    JOIN sales.categories c
      ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE p.org_id = $1
    GROUP BY p.name_key, p.display_name, c.name_key
    ORDER BY 2
  `,
  orders: `
    SELECT 'orders' AS table_name,
           jsonb_build_array(o.order_id, o.order_date, c.email_key)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM sales.orders o
    JOIN sales.customers c
      ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    WHERE o.org_id = $1
    GROUP BY o.order_id, o.order_date, c.email_key
    ORDER BY 2
  `,
  source_line_registry: `
    SELECT 'source_line_registry' AS table_name,
           jsonb_build_array(l.order_id, r.disposition)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM sales.source_line_registry r
    JOIN staging.sales_lines l
      ON l.org_id = r.org_id AND l.line_id = r.source_line_id
    WHERE r.org_id = $1
    GROUP BY l.order_id, r.disposition
    ORDER BY 2
  `,
  order_items: `
    SELECT 'order_items' AS table_name,
           jsonb_build_array(i.order_id, p.name_key, i.quantity, i.unit_price,
                             i.disposition)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM sales.order_items i
    JOIN sales.products p
      ON p.org_id = i.org_id AND p.product_id = i.product_id
    WHERE i.org_id = $1
    GROUP BY i.order_id, p.name_key, i.quantity, i.unit_price, i.disposition
    ORDER BY 2
  `,
  unallocated_order_lines: `
    SELECT 'unallocated_order_lines' AS table_name,
           jsonb_build_array(order_id, reason, disposition)::text AS row_value,
           COUNT(*)::int AS row_count
    FROM sales.unallocated_order_lines
    WHERE org_id = $1
    GROUP BY order_id, reason, disposition
    ORDER BY 2
  `,
};

function sameSeedFingerprint(a: SeedFingerprint, b: SeedFingerprint): boolean {
  return SEED_FINGERPRINT_TABLES.every((table) => {
    const left = a[table];
    const right = b[table];
    return (
      left.length === right.length &&
      left.every((value, index) => value === right[index])
    );
  });
}

async function readSeedFingerprint(
  client: SeedQueryClient,
  orgId: string,
): Promise<SeedFingerprint> {
  const fingerprint = {} as SeedFingerprint;

  for (const table of SEED_FINGERPRINT_TABLES) {
    const result = await client.query(SEED_FINGERPRINT_SQL[table], [orgId]);
    fingerprint[table] = result.rows
      .map((row) => `${Number(row.row_count)}:${String(row.row_value)}`)
      .sort();
  }

  return fingerprint;
}

async function readSeedSummaryFor(
  client: SeedQueryClient,
  orgId: string,
): Promise<SeedSummary> {
  const result = await client.query(SEED_SUMMARY_SQL, [orgId]);
  return readSeedSummary(result.rows[0] ?? {});
}

async function inspectSeed(client: SeedQueryClient, orgId: string) {
  const target = await readSeedSummaryFor(client, orgId);
  const demo = await readSeedSummaryFor(client, SEED_SOURCE_ORG);
  const targetHasRows = summaryHasRows(target);
  const sourceMissing = !summaryHasRows(demo);
  const alreadySeeded =
    !sourceMissing &&
    targetHasRows &&
    sameSeedFingerprint(
      await readSeedFingerprint(client, orgId),
      await readSeedFingerprint(client, SEED_SOURCE_ORG),
    );

  return {
    target,
    demo,
    targetHasRows,
    sourceMissing,
    alreadySeeded,
    conflict: sourceMissing || (targetHasRows && !alreadySeeded),
  };
}

/**
 * Copies the demo sales sample into one organization.
 *
 * All writes run in one transaction under an advisory lock. A target with no
 * rows is seeded; an exact existing seed is a no-op; anything else fails
 * closed and is never overwritten. The preview path is read-only.
 */
export async function runSeedDemoSales(
  client: SeedQueryClient,
  orgId: string,
  options: { confirm: boolean },
): Promise<SeedResult> {
  if (orgId === SEED_SOURCE_ORG) {
    throw new SeedConflictError("The demo company cannot be seeded into itself.");
  }

  if (!options.confirm) {
    await client.query("BEGIN READ ONLY");
    try {
      const state = await inspectSeed(client, orgId);
      return {
        sourceOrgId: SEED_SOURCE_ORG,
        targetOrgId: orgId,
        dryRun: true,
        alreadySeeded: state.alreadySeeded,
        conflict: state.conflict,
        target: state.target,
        demo: state.demo,
      };
    } finally {
      await client.query("ROLLBACK");
    }
  }

  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock($1)", [SEED_LOCK_KEY]);

    const state = await inspectSeed(client, orgId);
    if (state.sourceMissing) {
      throw new SeedConflictError("The demo sales source is missing or incomplete.");
    }
    if (state.targetHasRows) {
      if (state.alreadySeeded) {
        await client.query("COMMIT");
        return {
          sourceOrgId: SEED_SOURCE_ORG,
          targetOrgId: orgId,
          dryRun: false,
          alreadySeeded: true,
          conflict: false,
          target: state.target,
          demo: state.demo,
        };
      }
      throw new SeedConflictError(
        "This company already has sales data that differs from the demo seed. Nothing was overwritten.",
      );
    }

    // Staging must exist before the mapping guard can see target line IDs.
    for (const statement of SEED_STAGING_COPY_SQL) {
      await client.query(statement, [orgId, SEED_SOURCE_ORG]);
    }

    const duplicates = await client.query(SEED_DUPLICATE_ORDER_SQL, [SEED_SOURCE_ORG]);
    if (Number(duplicates.rows[0]?.duplicates ?? 0) > 0) {
      throw new SeedConflictError(
        "The demo source has more than one line for an order, so identifiers cannot be remapped safely.",
      );
    }

    const mapping = await client.query(SEED_LINE_MAPPING_SQL, [orgId, SEED_SOURCE_ORG]);
    if (Number(mapping.rows[0]?.bad ?? 0) > 0) {
      throw new SeedConflictError(
        "A demo source line does not map to exactly one target line. Nothing was copied.",
      );
    }

    for (const statement of SEED_COPY_SQL) {
      await client.query(statement, [orgId, SEED_SOURCE_ORG]);
    }

    const after = await readSeedSummaryFor(client, orgId);
    const demo = await readSeedSummaryFor(client, SEED_SOURCE_ORG);
    if (
      !sameSeedFingerprint(
        await readSeedFingerprint(client, orgId),
        await readSeedFingerprint(client, SEED_SOURCE_ORG),
      )
    ) {
      throw new SeedConflictError("The seed copy did not reconcile with the demo source.");
    }

    await client.query("COMMIT");
    return {
      sourceOrgId: SEED_SOURCE_ORG,
      targetOrgId: orgId,
      dryRun: false,
      alreadySeeded: false,
      conflict: false,
      target: after,
      demo,
    };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The original error is more useful than a rollback failure.
    }
    throw error;
  }
}

export function createSalesStore(connectionString: string): SalesStore {
  return {
    async describeSchema() {
      return withPgClient(connectionString, async (client) => {
        const [tables, constraints, indexes] = await Promise.all([
          client.query(DESCRIBE_TABLES_SQL),
          client.query(DESCRIBE_CONSTRAINTS_SQL),
          client.query(DESCRIBE_INDEXES_SQL),
        ]);

        return {
          tables: tables.rows as SalesRow[],
          constraints: constraints.rows as SalesRow[],
          indexes: indexes.rows as SalesRow[],
          note: SCHEMA_NOTE,
        };
      });
    },

    async answerBusinessQuestion(orgId, question, options) {
      const entry = QUESTION_QUERIES[question];
      const values = entry.usesLimit ? [orgId, options.limit] : [orgId];

      return withPgClient(connectionString, async (client) => {
        const result = await client.query(entry.sql, values);

        return {
          question,
          rowCount: result.rows.length,
          rows: result.rows as SalesRow[],
        };
      });
    },

    async compareDesigns(orgId) {
      return withPgClient(connectionString, async (client) => {
        const result = await client.query(COMPARE_DESIGNS_SQL, [orgId]);
        const row = result.rows[0] ?? {};

        return {
          twoNf: {
            orderLines: Number(row.two_nf_order_lines ?? 0),
            productOccurrences: Number(row.two_nf_product_occurrences ?? 0),
          },
          threeNf: {
            registry: Number(row.three_nf_registry ?? 0),
            orderItems: Number(row.three_nf_order_items ?? 0),
            quarantined: Number(row.three_nf_quarantined ?? 0),
            normalizedQuantity: Number(row.normalized_quantity ?? 0),
            quarantinedQuantity: Number(row.quarantined_quantity ?? 0),
          },
          notes: COMPARE_DESIGN_NOTES,
        };
      });
    },

    async seedDemoSales(orgId, options) {
      return withPgClient(connectionString, (client) =>
        runSeedDemoSales(client as unknown as SeedQueryClient, orgId, options),
      );
    },
  };
}
