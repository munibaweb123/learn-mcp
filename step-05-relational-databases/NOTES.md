# Step 05 notes

**Live `/mcp` URL:** _pending deployment._

## First Normal Form (1NF)

First Normal Form means that every cell holds one atomic value and that each row is a single, identifiable record. A cell must not hold a list, a repeating group, or several values that belong to different things.

In `staging.flat_sales`, one row is one order line. `row_id` is the primary key. Most cells already hold one value, but the two deliberate multi-product rows do not.

### The two rows that broke 1NF

Read-only inspection of the test branch showed:

| row_id | order_id | product_name | product_category | quantity |
|---:|---|---|---|---:|
| 241 | ORD-MULTI-001 | `Desk Lamp, Notebook` | `Lighting, Office` | 2 |
| 242 | ORD-MULTI-002 | `USB Cable, Water Bottle` | `Electronics, Lifestyle` | 1 |

`product_name` and `product_category` each contain two values in one cell. The pairing between a product and its category is also only implied by the order inside the string. The quantity and price apply to the whole line, so it would be wrong to guess how much of each product they represent.

### The 1NF structure

`staging.flat_sales` is kept unchanged as the raw source. Migration `0002_flat_sales_1nf.sql` adds:

- `staging.sales_lines`: one row per original order line.
  - Primary key: `(org_id, line_id)`.
  - Keeps customer, order, quantity and unit price information.
- `staging.sales_line_products`: one row per product on a line.
  - Primary key: `(org_id, line_id, product_index)`.
  - Foreign key `(org_id, line_id)` to `staging.sales_lines`.
  - Holds only the product name and category.

```mermaid
erDiagram
  SALES_LINES ||--o{ SALES_LINE_PRODUCTS : contains

  SALES_LINES {
    text org_id PK
    bigint line_id PK
    text order_id
    date order_date
    text customer_name
    text customer_email
    text customer_city
    numeric unit_price
    integer quantity
  }

  SALES_LINE_PRODUCTS {
    text org_id PK, FK
    bigint line_id PK, FK
    integer product_index PK
    text product_name
    text product_category
  }
```

The parent row for `ORD-MULTI-001` keeps `quantity = 2` and `unit_price = 4850.00`. Its two child rows are `Desk Lamp / Lighting` and `Notebook / Office`. Nothing divides or copies the quantity or price.

The same is true for `ORD-MULTI-002`: one parent with `quantity = 1`, and two child rows for `USB Cable / Electronics` and `Water Bottle / Lifestyle`.

### Integrity safeguards

The migration:

- Splits both lists with `regexp_split_to_table(... WITH ORDINALITY)`.
- Pairs product and category by their ordinal position.
- Trims each value.
- Fails before inserting if any row has an empty value or the two lists have different lengths.
- Enforces a composite primary key and a composite parent foreign key.
- Keeps `org_id` on both tables.

### Actual verification on the Neon test branch

| Check | Result |
|---|---|
| Original `staging.flat_sales` rows | 242 |
| `staging.sales_lines` rows | 242 |
| `staging.sales_line_products` rows | 244 |
| Original total quantity | 483 |
| Parent total quantity | 483 |
| Distinct organizations: raw / parent / child | 1 / 1 / 1 |
| Child rows with comma-separated values | 0 |
| Orphan child rows | 0 |
| Parent rows whose price or quantity differs from the source | 0 |
| `0002_flat_sales_1nf.sql` recorded in `schema_migrations` | yes |
| Recorded checksum matches the local migration file | yes |

The two multi-product orders produced four child rows in total, paired correctly:

```text
ORD-MULTI-001  1  Desk Lamp     Lighting
ORD-MULTI-001  2  Notebook      Office
ORD-MULTI-002  1  USB Cable     Electronics
ORD-MULTI-002  2  Water Bottle  Lifestyle
```

---

## How staging, 2NF and 3NF fit together

The same sales facts move through three layers, and none of them deletes the layer before it:

- **`staging`** is the raw evidence: the flat spreadsheet and its 1NF split into lines and product occurrences.
- **`sales_2nf`** is the teaching model: each fact is attached to the key it really describes (order, line, product), but some transitive dependencies are left in place on purpose.
- **`sales`** is the final 3NF business model: customers, categories, products and orders are stored once, and order items hold the sale.

A later migration never edits an earlier one. Each layer is built from the one before it.

## Second Normal Form (2NF)

**The rule.** In a table with a composite key, every non-key column must depend on the *whole* key, not just part of it.

**An honest note first.** The 1NF tables have surrogate keys (`row_id`, `line_id`), so they formally satisfy 2NF already. The problem appears when we name the business key of one order line: `(order_id, product)`. Under that key, the order's date and customer depend only on `order_id`, and the product's category depends only on the product. A surrogate key hides that; it does not remove it.

Migration `0013_sales_2nf_intermediate.sql` makes those dependencies visible by splitting the data:

- **`sales_2nf.order_headers`**, key `(org_id, order_id)`: one row per order, holding the order date and the customer's source details.
- **`sales_2nf.order_lines`**, key `(org_id, order_id, source_line_id)`: one row per source line, holding `quantity` and the line's `unit_price`. `source_line_id` is the original `staging.sales_lines.line_id`.
- **`sales_2nf.product_catalog`**, key `(org_id, product_key)`: one row per product identity, with its display name and category. `product_key` is the product name lowercased, trimmed and with repeated spaces collapsed.
- **`sales_2nf.line_products`**, key `(org_id, order_id, source_line_id, product_index)`: one row per product occurrence on a line.

The relationships are:

- `order_lines` points to `order_headers` on `(org_id, order_id)`.
- `order_lines` points back to `staging.sales_lines` on `(org_id, source_line_id)`.
- `line_products` points to `order_lines` on `(org_id, order_id, source_line_id)`.
- `line_products` points to `product_catalog` on `(org_id, product_key)`.

**Why this is still not 3NF.** `order_headers` still has `order_id → customer_email → customer name and city`. `product_catalog` repeats the category with every product. `line_products` repeats the product identity on every occurrence. Those are transitive dependencies, and they are exactly what 3NF removes.

For the demo data this layer holds 242 order headers, 242 order lines, 244 product occurrences and 5 catalog products.

## Third Normal Form (3NF)

**The rule.** No non-key column may depend on another non-key column. Each fact lives once, in the table it describes.

Migrations `0014_sales_3nf_reference_and_orders.sql` and `0015_sales_order_items.sql` build the final model:

- **`sales.customers`**, key `(org_id, customer_id)`, unique `(org_id, email_key)`: one row per customer per company. `email_key` is `lower(trim(email))`; the name and city are display values.
- **`sales.categories`**, key `(org_id, category_id)`, unique `(org_id, name_key)`: one row per category identity.
- **`sales.products`**, key `(org_id, product_id)`, unique `(org_id, name_key)`: one row per product, with a foreign key `(org_id, category_id)` to categories.
- **`sales.orders`**, key `(org_id, order_id)`: the order date and a foreign key `(org_id, customer_id)` to customers.
- **`sales.source_line_registry`**, key `(org_id, source_line_id)`: the one final disposition of each source line, either `normalized` or `quarantined`.
- **`sales.order_items`**, key `(org_id, order_id, source_line_id)`, unique `(org_id, source_line_id)`: the sale of one product, with `quantity` and the historical `unit_price`. Foreign keys point to orders, products and the registry.
- **`sales.unallocated_order_lines`**, key `(org_id, source_line_id)`: a whole source line set aside because it contains more than one product. Foreign keys point to orders and the registry.

**Why the registry and quarantine exist.** After 1NF, a line can contain several products, but its quantity and price describe the whole line. Splitting them per product would invent an allocation. Instead:

- exactly one product occurrence becomes one `order_items` row;
- more than one occurrence becomes one `unallocated_order_lines` row;
- zero occurrences is rejected.

The registry stores the decision once, and deferred database checks require the matching child. Migration `0016_staging_2nf_occurrence_integrity.sql` adds the exact bidirectional comparison between staging product occurrences and the 2NF copy, so neither side can drift unnoticed.

For the demo data: 242 registry rows = 240 order items + 2 quarantined lines. Quantities reconcile as 480 normalized + 3 quarantined = 483.

## Why `unit_price` stays on `sales.order_items`

`unit_price` on an order item is the price the customer actually paid at the time of sale. That is a fact about the sale, not about the product's current catalog entry. `sales.products` deliberately has no price column.

If the price were read from the product instead, a later catalog price change would silently rewrite old invoices. Keeping the value on the item is a **deliberate exception to 3NF**: the product's current price and the sale's price are different facts.

## Final ER diagram

This reflects the sales, staging and 2NF tables implemented by migrations `0001`–`0016`. The separate `identity` review schema is not part of the sales model.

```mermaid
erDiagram
  STAGING_SALES_LINES ||--o{ STAGING_SALES_LINE_PRODUCTS : "has occurrences"
  STAGING_SALES_LINES ||--o| SALES_2NF_ORDER_LINES : "is normalized as"
  STAGING_SALES_LINES ||--o| SALES_SOURCE_LINE_REGISTRY : "has disposition"

  SALES_2NF_ORDER_HEADERS ||--o{ SALES_2NF_ORDER_LINES : "has lines"
  SALES_2NF_ORDER_LINES ||--o{ SALES_2NF_LINE_PRODUCTS : "has occurrences"
  SALES_2NF_PRODUCT_CATALOG ||--o{ SALES_2NF_LINE_PRODUCTS : "identifies"

  SALES_CUSTOMERS ||--o{ SALES_ORDERS : "places"
  SALES_CATEGORIES ||--o{ SALES_PRODUCTS : "classifies"
  SALES_ORDERS ||--o{ SALES_ORDER_ITEMS : "has zero or more"
  SALES_PRODUCTS ||--o{ SALES_ORDER_ITEMS : "is sold as"
  SALES_SOURCE_LINE_REGISTRY ||--o| SALES_ORDER_ITEMS : "normalized"
  SALES_SOURCE_LINE_REGISTRY ||--o| SALES_UNALLOCATED_ORDER_LINES : "quarantined"
  SALES_ORDERS ||--o{ SALES_UNALLOCATED_ORDER_LINES : "may leave quarantined"

  STAGING_FLAT_SALES {
    bigint row_id PK
    text org_id
    text order_id
    date order_date
    text customer_name
    text customer_email
    text customer_city
    text product_name
    text product_category
    numeric unit_price
    integer quantity
  }

  STAGING_SALES_LINES {
    text org_id PK
    bigint line_id PK
    text order_id
    date order_date
    text customer_name
    text customer_email
    text customer_city
    numeric unit_price
    integer quantity
  }

  STAGING_SALES_LINE_PRODUCTS {
    text org_id PK, FK
    bigint line_id PK, FK
    integer product_index PK
    text product_name
    text product_category
  }

  SALES_2NF_ORDER_HEADERS {
    text org_id PK
    text order_id PK
    date order_date
    text customer_name
    text customer_email
    text customer_city
  }

  SALES_2NF_ORDER_LINES {
    text org_id PK
    text order_id PK, FK
    bigint source_line_id PK, FK
    integer quantity
    numeric unit_price
  }

  SALES_2NF_PRODUCT_CATALOG {
    text org_id PK
    text product_key PK
    text display_name
    text product_category
  }

  SALES_2NF_LINE_PRODUCTS {
    text org_id PK
    text order_id PK, FK
    bigint source_line_id PK, FK
    integer product_index PK
    text product_key FK
  }

  SALES_CUSTOMERS {
    text org_id PK
    bigint customer_id PK
    text email_key UK
    text display_name
    text city
  }

  SALES_CATEGORIES {
    text org_id PK
    bigint category_id PK
    text name_key UK
    text display_name
  }

  SALES_PRODUCTS {
    text org_id PK
    bigint product_id PK
    text name_key UK
    text display_name
    bigint category_id FK
  }

  SALES_ORDERS {
    text org_id PK
    text order_id PK
    date order_date
    bigint customer_id FK
  }

  SALES_SOURCE_LINE_REGISTRY {
    text org_id PK
    bigint source_line_id PK
    text disposition
  }

  SALES_ORDER_ITEMS {
    text org_id PK
    text order_id PK, FK
    bigint source_line_id PK, FK
    bigint product_id FK
    integer quantity
    numeric unit_price
    text disposition
  }

  SALES_UNALLOCATED_ORDER_LINES {
    text org_id PK
    bigint source_line_id PK, FK
    text order_id FK
    text reason
    text disposition
    timestamptz quarantined_at
  }
```

`staging.flat_sales` has no declared foreign key; migration `0002` copies it into `sales_lines`, pairing products and categories by position. Every relationship above carries `org_id` on both sides.

## Deploying and seeding this step

Before deploying, set your Worker's public origin in PowerShell. Production requires this value (the deploy stops with a configuration error without it); local development defaults to `http://localhost:8787`.

```powershell
$env:BETTER_AUTH_URL = "https://<your-worker>.<your-subdomain>.workers.dev"
npm run deploy
```

After deployment, seed the demo sales data into your own company. `--url` is required: there is no default Worker.

```powershell
# Preview only (the default)
node scripts/seed-demo-sales.ts --url https://<your-worker>.<your-subdomain>.workers.dev/mcp

# Confirmed seed; you must be an admin of your company
node scripts/seed-demo-sales.ts --url https://<your-worker>.<your-subdomain>.workers.dev/mcp --confirm

# Force a preview even if --confirm is also present
node scripts/seed-demo-sales.ts --url https://<your-worker>.<your-subdomain>.workers.dev/mcp --dry-run
```

## Step 05 Learning Reflection

### What I Learned

In Step 05 I learned how the same sales facts become clearer at each normal form. In 1NF every cell holds one value, so I split the flat sheet into sales lines and the products on each line. In 2NF I attached each fact to the key it really describes: an order header, an order line, a product occurrence and a product catalog entry. In 3NF I removed the remaining transitive dependencies, so customers, categories, products and orders are stored once and order items hold the sale itself.

Along the way I learned how tables relate: a primary key identifies a row, and a foreign key points at a row in another table. Because every table is owned by a company, most keys are composite - they include `org_id` alongside the business key - so a row can never point at another company's row even by accident. That is multi-tenant isolation at the data level, and it complements the authorization the MCP server already does when it resolves my company from my signed-in token.

I also learned how transactions protect a change: work happens completely or not at all, and a read-only transaction lets me inspect production without any risk of writing. Finally, I saw how MCP tools can answer business questions through fixed SQL strings - the model chooses a question, never writes SQL - which keeps the queries reviewable and safe.

One detail I want to remember: `sales.order_items.unit_price` is kept on purpose. It is the price the customer paid at the time of sale, not the product's current price, so it is a deliberate exception to 3NF rather than a mistake.

### What Was Difficult and How I Solved It

The hardest part was keeping exact consistency between staging sales lines and their 2NF product occurrences. The two layers look like copies, but a count agreeing is not enough: a product could be renamed, swapped or duplicated while the total stayed the same, so I needed a comparison of the actual occurrence sets - line, product index and normalized product key - in both directions.

I solved it by leaning on the database instead of trusting the code that writes it. Constraints (primary, unique and foreign keys) reject duplicates and orphans; the source-line disposition rules require exactly one outcome per line - a normalized item for a single-product line, or a quarantine row for a multi-product line, never both; and reconciliation queries compare staging, 2NF and 3NF row by row, so missing, duplicated, orphaned or mismatched records surface as a non-zero count. Running those checks read-only against production is what let me confirm the seed rather than assume it.

### What I Will Learn Next

Next I want to learn PostgreSQL Row-Level Security (RLS). Today the application decides which company's rows a query may touch, but RLS moves that rule into the database itself: a policy can make one company's rows the only ones a connection can even see. Learning it will show me how database-level tenant protection complements application-level authorization, so a single mistake in the application cannot leak another company's data.

### Final Outcome

I deployed the Step 05 MCP server to production and connected to it through MCP Inspector, where all six tools were visible. `describe_schema` returned 79 schema details covering tables, keys and indexes, and `answer_business_question` with `monthly_revenue` returned 12 rows for my authenticated company. I then ran a read-only production seed verification - the migration ledger and checksums, all 14 destination table counts, and the relationship and disposition integrity checks - and it passed with no discrepancies.
