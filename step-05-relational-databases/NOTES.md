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

This completes 1NF only. 2NF and 3NF are still to come.
