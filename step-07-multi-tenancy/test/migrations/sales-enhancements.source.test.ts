import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Source-level checks for 0017-0020.
 *
 * There is no disposable local PostgreSQL in this environment (no server, no
 * Docker) and connecting to Neon is prohibited in this phase, so the database
 * behavior is verified by reading the migration SQL, not by executing it.
 */

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "../../db/migrations");

function read(name: string): string {
  return readFileSync(path.join(MIGRATIONS_DIR, name), "utf8");
}

const orderMetadata = read("0017_order_metadata.sql");
const orderItems = read("0018_order_item_identity.sql");
const pricing = read("0019_product_pricing.sql");
const idempotency = read("0020_sales_idempotency.sql");

const enhancements = [orderMetadata, orderItems, pricing, idempotency];
const allEnhancements = enhancements.join("\n");

describe("migration inventory", () => {
  it("has a contiguous migration inventory including 0017-0020", () => {
    const numbers = readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith(".sql"))
      .map((name) => Number(name.slice(0, 4)))
      .sort((a, b) => a - b);

    expect(numbers).toEqual(
      Array.from({ length: numbers.length }, (_value, index) => index + 1),
    );
    // Later steps add migrations after 0020, so the inventory only has to
    // include this phase's four files, not end at them.
    expect(numbers).toEqual(expect.arrayContaining([17, 18, 19, 20]));
  });

  it("leaves 0016 in place", () => {
    const baseline = read("0016_staging_2nf_occurrence_integrity.sql");
    expect(baseline).toContain(
      "CREATE OR REPLACE FUNCTION sales.check_source_line_disposition",
    );
  });
});

describe("0017 order metadata", () => {
  it("gives existing orders PKR, imported origin and a creation time", () => {
    expect(orderMetadata).toContain("created_at TIMESTAMPTZ NOT NULL DEFAULT now()");
    expect(orderMetadata).toContain("origin TEXT NOT NULL DEFAULT 'imported'");
    expect(orderMetadata).toContain("currency TEXT NOT NULL DEFAULT 'PKR'");
  });

  it("rejects invalid origin and currency values", () => {
    expect(orderMetadata).toContain("orders_origin_check");
    expect(orderMetadata).toMatch(/origin IN \('manual', 'imported'\)/);
    expect(orderMetadata).toContain("orders_currency_check");
    expect(orderMetadata).toContain("currency ~ '^[A-Z]{3}$'");
  });

  it("requires UUID order IDs only for manual orders", () => {
    expect(orderMetadata).toContain("orders_manual_order_id_check");
    expect(orderMetadata).toMatch(/origin <> 'manual'/);
  });

  it("does not convert any amount", () => {
    expect(orderMetadata).not.toMatch(/UPDATE\s/i);
    expect(orderMetadata).not.toMatch(/unit_price\s*=/i);
  });
});

describe("0018 order-item identity", () => {
  it("adds a generated surrogate identity", () => {
    expect(orderItems).toContain(
      "ADD COLUMN order_item_id BIGINT GENERATED ALWAYS AS IDENTITY",
    );
    expect(orderItems).toContain(
      "ADD CONSTRAINT order_items_pkey PRIMARY KEY (org_id, order_item_id)",
    );
  });

  it("allows NULL source lines for manual items", () => {
    expect(orderItems).toContain("ALTER COLUMN source_line_id DROP NOT NULL");
  });

  it("drops the old primary key before making source_line_id nullable", () => {
    const drop = orderItems.indexOf("DROP CONSTRAINT order_items_pkey");
    const nullable = orderItems.indexOf("ALTER COLUMN source_line_id DROP NOT NULL");
    const add = orderItems.indexOf(
      "ADD CONSTRAINT order_items_pkey PRIMARY KEY (org_id, order_item_id)",
    );

    expect(drop).toBeGreaterThan(-1);
    expect(nullable).toBeGreaterThan(drop);
    expect(add).toBeGreaterThan(nullable);
  });

  it("keeps a partial unique index for non-null source lines", () => {
    expect(orderItems).toContain("CREATE UNIQUE INDEX order_items_source_line_key");
    expect(orderItems).toContain("(org_id, source_line_id)");
    expect(orderItems).toContain("WHERE source_line_id IS NOT NULL");
  });

  it("allows many NULL source lines because they are outside the index", () => {
    // The partial predicate excludes NULL, so multiple manual items are legal.
    expect(orderItems).toMatch(/WHERE source_line_id IS NOT NULL/);
  });

  it("keeps the registry relationship for imported rows", () => {
    expect(orderItems).not.toContain("DROP CONSTRAINT order_items_registry_fk");
    expect(orderItems).not.toContain("DROP CONSTRAINT order_items_order_fk");
    expect(orderItems).not.toContain("DROP CONSTRAINT order_items_product_fk");
  });

  it("ties the item representation to the parent order origin", () => {
    expect(orderItems).toContain("sales.assert_order_item_origin");
    expect(orderItems).toContain("a manual order item requires a manual order");
    expect(orderItems).toContain("an imported order item requires an imported order");
    expect(orderItems).toContain("orders_origin_immutable");
  });

  it("replaces the wrapper from 0016 with NULL-aware checks", () => {
    expect(orderItems).toContain(
      "CREATE OR REPLACE FUNCTION sales.assert_source_line_disposition",
    );
    expect(orderItems).toMatch(/NEW\.source_line_id IS NOT NULL/);
    expect(orderItems).toMatch(/OLD\.source_line_id IS NOT NULL/);
    expect(orderItems).not.toContain(
      "CREATE OR REPLACE FUNCTION sales.check_source_line_disposition",
    );
  });
});

describe("0019 product pricing", () => {
  it("allows NULL and zero prices with a nonnegative check", () => {
    expect(pricing).toContain("current_unit_price NUMERIC(12, 2) NULL");
    expect(pricing).toContain("price_updated_at TIMESTAMPTZ NULL");
    expect(pricing).toContain("products_current_unit_price_check");
    expect(pricing).toContain("current_unit_price IS NULL OR current_unit_price >= 0");
  });

  it("rejects out-of-range values by the NUMERIC(12,2) type", () => {
    expect(pricing).toContain("NUMERIC(12, 2)");
  });

  it("pairs the price and its timestamp", () => {
    expect(pricing).toContain("products_price_pair_check");
    expect(pricing).toContain(
      "(current_unit_price IS NULL) = (price_updated_at IS NULL)",
    );
  });

  it("never backfills a price", () => {
    expect(pricing).not.toMatch(/UPDATE\s/i);
    expect(pricing).not.toContain("order_items");
  });
});

describe("0020 sales idempotency", () => {
  it("is company-scoped with a unique key per organization", () => {
    expect(idempotency).toContain("CREATE TABLE sales.idempotency_keys");
    expect(idempotency).toContain(
      "CONSTRAINT idempotency_keys_pkey PRIMARY KEY (org_id, key_digest)",
    );
  });

  it("stores a canonical request hash and the replay payload", () => {
    expect(idempotency).toContain("request_hash TEXT NOT NULL");
    expect(idempotency).toContain("response JSONB");
    expect(idempotency).toContain("order_id TEXT");
  });

  it("rejects cross-organization order references", () => {
    expect(idempotency).toContain("FOREIGN KEY (org_id, order_id)");
    expect(idempotency).toContain("REFERENCES sales.orders (org_id, order_id)");
  });

  it("cannot commit an in-progress reservation", () => {
    expect(idempotency).toContain("DEFERRABLE INITIALLY DEFERRED");
    expect(idempotency).toContain("still in_progress at commit");
    // A failed transaction rolls this row back with the order work.
    expect(idempotency).not.toMatch(/\bCOMMIT\s*;/i);
  });

  it("guards insert, update and delete transitions", () => {
    expect(idempotency).toContain(
      "CREATE FUNCTION sales.idempotency_keys_transition_guard()",
    );
    expect(idempotency).toContain(
      "BEFORE INSERT OR UPDATE OR DELETE ON sales.idempotency_keys",
    );
    expect(idempotency).toContain("TG_OP = 'INSERT'");
    expect(idempotency).toContain("TG_OP = 'DELETE'");
    expect(idempotency).toContain("OLD.status <> 'in_progress'");
    expect(idempotency).toContain("NEW.status NOT IN ('succeeded', 'rejected')");
  });

  it("keeps the reservation identity fields immutable", () => {
    for (const field of [
      "org_id",
      "key_digest",
      "operation",
      "request_hash",
      "created_at",
    ]) {
      expect(idempotency).toContain(`NEW.${field} <> OLD.${field}`);
    }
  });

  it("keeps the table state constraints and the deferred final check", () => {
    expect(idempotency).toContain("idempotency_keys_state_check");
    expect(idempotency).toContain("idempotency_keys_final_at_commit");
  });
});

describe("phase scope", () => {
  it("adds no RLS, roles or grants yet", () => {
    for (const sql of enhancements) {
      expect(sql).not.toMatch(/ROW LEVEL SECURITY/i);
      expect(sql).not.toMatch(/CREATE ROLE/i);
      expect(sql).not.toMatch(/^\s*GRANT\s/im);
      expect(sql).not.toMatch(/CREATE POLICY/i);
    }
  });

  it("keeps every new table tenant-keyed", () => {
    expect(idempotency).toMatch(/org_id TEXT NOT NULL/);
  });
});
