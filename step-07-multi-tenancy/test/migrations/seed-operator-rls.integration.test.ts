import { describe, expect, it } from "vitest";
import {
  RLS_TEST_DATABASE,
  setTenantContext,
  shouldRunRlsSuite,
  withRlsTestClient,
  withRlsTransaction,
  type RlsQuery,
  type RlsTestClient,
} from "../helpers/rls-test-database";
import {
  OperatorConflictError,
  previewOperatorSeed,
  runOperatorSeed,
  type OperatorIdentityCheck,
  type OperatorQueryClient,
} from "../../scripts/lib/operator-seed.ts";

/**
 * Forced-RLS coverage for the operator loader.
 *
 * Runs only with the documented opt-in (RUN_LOCAL_RLS_TESTS=true plus
 * DATABASE_URL_LOCAL_TEST_RLS, as step07_rls_test).
 *
 * The confirmed-loader scenarios do NOT wrap the loader in an outer
 * transaction: runOperatorSeed opens and COMMITs its own transaction on the
 * client, so an outer BEGIN would be joined by its COMMIT instead of
 * containing it. Every scenario therefore cleans up its own synthetic tenant
 * in a finally block.
 *
 * Skipped by default. The only sequence privilege a load needs is USAGE on
 * staging.flat_sales.row_id (a BIGSERIAL default); assertLoaderPrivileges
 * checks it before any mutation.
 */
const describeRls = shouldRunRlsSuite() ? describe : describe.skip;

const DEMO = "demo-company";

// One run gets its own tenant names, so a failed run is identifiable and its
// leftovers are never mixed with another run's.
const RUN = `op-it-${Date.now().toString(36)}`;
const orgFor = (name: string): string => `${RUN}-${name}`;

// Child tables before parents, the same order the existing seed test uses.
const CLEANUP_ORDER = [
  "sales.order_items",
  "sales.unallocated_order_lines",
  "sales.source_line_registry",
  "sales_2nf.line_products",
  "sales_2nf.order_lines",
  "sales_2nf.product_catalog",
  "sales_2nf.order_headers",
  "sales.orders",
  "sales.products",
  "sales.categories",
  "sales.customers",
  "staging.sales_line_products",
  "staging.sales_lines",
  "staging.flat_sales",
] as const;

/**
 * The live role precondition: the suite is meaningless if the role can bypass
 * RLS. Runs before any test mutation.
 */
async function assertRestrictedRole(tx: RlsQuery): Promise<void> {
  const result = await tx.query(
    "SELECT rolsuper AS superuser, rolbypassrls AS bypassrls FROM pg_roles WHERE rolname = current_user",
  );
  const row = result.rows[0];
  if (row?.superuser !== false || row?.bypassrls !== false) {
    throw new Error(
      "Refusing: the test role must be neither superuser nor BYPASSRLS.",
    );
  }
}

/**
 * The only sequence privilege a confirmed load needs: staging.flat_sales
 * uses a BIGSERIAL default (an ordinary nextval call), which checks USAGE.
 *
 * The identity columns of sales.customers, sales.categories, sales.products
 * and sales.order_items are GENERATED ALWAYS AS IDENTITY. PostgreSQL fills
 * them internally without a sequence ACL check, so they need no grant.
 * A missing USAGE grant is a blocker to report, never something this suite
 * changes.
 */
const REQUIRED_SEQUENCE_PRIVILEGES = [
  ["staging.flat_sales", "row_id"],
] as const;

async function assertLoaderPrivileges(tx: RlsQuery): Promise<void> {
  const missing: string[] = [];
  for (const [table, column] of REQUIRED_SEQUENCE_PRIVILEGES) {
    const result = await tx.query(
      "SELECT has_sequence_privilege(pg_get_serial_sequence($1, $2), 'USAGE') AS allowed",
      [table, column],
    );
    if (result.rows[0]?.allowed !== true) missing.push(`${table}.${column}`);
  }
  if (missing.length > 0) {
    throw new Error(
      `Refusing: the test role lacks sequence USAGE for ${missing.join(", ")}. ` +
        "An operator must decide on that grant; this suite never changes grants.",
    );
  }
}

/**
 * The local stand-in for the Neon branch identity check, which the local
 * cluster cannot satisfy. It still proves the connection is the local test
 * database, never a Neon branch.
 */
function localIdentityCheck(expectedDatabase = RLS_TEST_DATABASE): OperatorIdentityCheck {
  return async (client) => {
    const result = await client.query("SELECT current_database() AS database_name");
    if (result.rows[0]?.database_name !== expectedDatabase) {
      throw new Error("Refusing: the connection is not the local Step 07 test database.");
    }
  };
}

/** Deletes every row of one synthetic tenant, in its own committed transaction. */
async function cleanupOrg(client: RlsTestClient, orgId: string): Promise<void> {
  await client.query("BEGIN");
  try {
    await setTenantContext(client, orgId);
    for (const table of CLEANUP_ORDER) {
      await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** Counts every copied table for one tenant, inside one rolled-back transaction. */
async function countsFor(client: RlsTestClient, orgId: string): Promise<number[]> {
  const counts = await withRlsTransaction(client, async (tx) => {
    await setTenantContext(tx, orgId);
    const result: number[] = [];
    for (const table of CLEANUP_ORDER) {
      const rows = await tx.query(
        `SELECT COUNT(*)::int AS n FROM ${table} WHERE org_id = $1`,
        [orgId],
      );
      result.push(Number(rows.rows[0]?.n));
    }
    return result;
  });
  return counts;
}

/** Fails one chosen INSERT, to prove the loader rolls back. */
function clientFailingOn(base: RlsTestClient, statementPrefix: string): OperatorQueryClient {
  let failed = false;
  return {
    async query(text, values) {
      if (!failed && text.trim().startsWith(statementPrefix)) {
        failed = true;
        throw new Error("injected copy failure");
      }
      return base.query(text, values);
    },
  };
}

const COUNT_FLAT_SALES = "SELECT COUNT(*)::int AS n FROM staging.flat_sales WHERE org_id = $1";

describeRls("operator demo loader under forced RLS", () => {
  it("runs as a restricted role that is subject to forced RLS", async () => {
    const attributes = await withRlsTestClient({}, async (client) => {
      await assertRestrictedRole(client);
      const result = await client.query(
        "SELECT rolsuper AS superuser, rolbypassrls AS bypassrls FROM pg_roles WHERE rolname = current_user",
      );
      return result.rows[0];
    });
    expect(attributes).toEqual({ superuser: false, bypassrls: false });
  });

  it("shows no rows for either company without tenant context", async () => {
    const counts = await withRlsTestClient({}, async (client) =>
      withRlsTransaction(client, async (tx) => {
        const demo = await tx.query(COUNT_FLAT_SALES, [DEMO]);
        const target = await tx.query(COUNT_FLAT_SALES, [orgFor("isolation")]);
        return [demo.rows[0]?.n, target.rows[0]?.n];
      }),
    );
    expect(counts).toEqual([0, 0]);
  });

  it("scopes reads to the tenant that is set, and follows a switch", async () => {
    const result = await withRlsTestClient({}, async (client) =>
      withRlsTransaction(client, async (tx) => {
        await setTenantContext(tx, DEMO);
        const demoSeen = await tx.query(COUNT_FLAT_SALES, [DEMO]);
        const targetSeen = await tx.query(COUNT_FLAT_SALES, [orgFor("isolation")]);

        // set_config(..., true) is transaction-local but can be changed again.
        await setTenantContext(tx, orgFor("isolation"));
        const demoAfterSwitch = await tx.query(COUNT_FLAT_SALES, [DEMO]);

        return [
          Number(demoSeen.rows[0]?.n),
          Number(targetSeen.rows[0]?.n),
          Number(demoAfterSwitch.rows[0]?.n),
        ];
      }),
    );
    expect(result?.[0]).toBeGreaterThan(0);
    expect(result?.[1]).toBe(0);
    expect(result?.[2]).toBe(0);
  });

  it("keeps the demo snapshot readable after switching to the target", async () => {
    const result = await withRlsTestClient({}, async (client) =>
      withRlsTransaction(client, async (tx) => {
        await setTenantContext(tx, DEMO);
        await tx.query(
          "CREATE TEMP TABLE seed_it_snapshot ON COMMIT DROP AS SELECT * FROM staging.flat_sales WHERE org_id = $1",
          [DEMO],
        );

        await setTenantContext(tx, orgFor("isolation"));
        const snapshot = await tx.query("SELECT COUNT(*)::int AS n FROM seed_it_snapshot");
        const demoVisibleAsTarget = await tx.query(COUNT_FLAT_SALES, [DEMO]);

        return [
          Number(snapshot.rows[0]?.n),
          Number(demoVisibleAsTarget.rows[0]?.n),
        ];
      }),
    );
    expect(result?.[0]).toBeGreaterThan(0);
    expect(result?.[1]).toBe(0);
  });

  it("refuses a write into another company", async () => {
    await withRlsTestClient({}, async (client) =>
      withRlsTransaction(client, async (tx) => {
        await assertRestrictedRole(tx);
        await setTenantContext(tx, orgFor("isolation"));
        await expect(
          tx.query(
            `INSERT INTO staging.flat_sales
               (org_id, order_id, order_date, customer_name, customer_email,
                customer_city, product_name, product_category, unit_price, quantity)
             VALUES ($1, 'ORD-IT-001', DATE '2026-01-01', 'Test', 'test@example.invalid',
                     'Test City', 'Desk Lamp', 'Lighting', 100.00, 1)`,
            [DEMO],
          ),
        ).rejects.toThrow();
      }),
    );
  });

  it("previews the target without writes", async () => {
    const preview = await withRlsTestClient({}, (client) =>
      // The local cluster has no Neon branch identity, so the preview verifies
      // the local database name instead (the same validator's local-test mode).
      previewOperatorSeed(client, orgFor("isolation"), { target: "local-test" }),
    );

    expect(preview).not.toBeNull();
    expect(preview?.sourceMissing).toBe(false);
    expect(preview?.targetHasRows).toBe(false);
    expect(preview?.conflict).toBe(false);
    expect(preview?.expected.orders).toBe(242);
  });

  it("copies the dataset, reconciles it, and repeats idempotently", async () => {
    await withRlsTestClient({}, async (client) => {
      await assertRestrictedRole(client);
      await assertLoaderPrivileges(client);
      const org = orgFor("copy");

      try {
        const first = await runOperatorSeed(client, org, {
          target: "development",
          verifyIdentity: localIdentityCheck(),
        });
        expect(first.copied).toBe(true);
        expect(first.alreadySeeded).toBe(false);
        // Every summary field, not only a row count.
        expect(first.target).toEqual(first.demo);

        // The loader committed: the rows are visible to a later transaction.
        const afterCommit = await countsFor(client, org);
        expect(Math.max(...afterCommit)).toBeGreaterThan(0);

        const second = await runOperatorSeed(client, org, {
          target: "development",
          verifyIdentity: localIdentityCheck(),
        });
        expect(second.alreadySeeded).toBe(true);
        expect(second.copied).toBe(false);
      } finally {
        await cleanupOrg(client, org);
      }

      expect((await countsFor(client, org)).every((count) => count === 0)).toBe(true);
    });
  });

  it("refuses a conflicting target and keeps it unchanged", async () => {
    await withRlsTestClient({}, async (client) => {
      await assertRestrictedRole(client);
      await assertLoaderPrivileges(client);
      const org = orgFor("conflict");

      try {
        await runOperatorSeed(client, org, {
          target: "development",
          verifyIdentity: localIdentityCheck(),
        });

        // One extra customer makes the target differ from the demo dataset.
        await client.query("BEGIN");
        try {
          await setTenantContext(client, org);
          await client.query(
            `INSERT INTO sales.customers (org_id, email_key, display_name, city)
             VALUES ($1, 'conflict@example.invalid', 'Seed Conflict', 'Review City')`,
            [org],
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        }

        await expect(
          runOperatorSeed(client, org, {
            target: "development",
            verifyIdentity: localIdentityCheck(),
          }),
        ).rejects.toBeInstanceOf(OperatorConflictError);
      } finally {
        await cleanupOrg(client, org);
      }
    });
  });

  it("rolls back every copied row when a copy statement fails", async () => {
    await withRlsTestClient({}, async (client) => {
      await assertRestrictedRole(client);
      await assertLoaderPrivileges(client);
      const org = orgFor("rollback");

      try {
        await expect(
          runOperatorSeed(clientFailingOn(client, "INSERT INTO sales.order_items"), org, {
            target: "development",
            verifyIdentity: localIdentityCheck(),
          }),
        ).rejects.toThrow("injected copy failure");

        expect((await countsFor(client, org)).every((count) => count === 0)).toBe(true);
      } finally {
        await cleanupOrg(client, org);
      }
    });
  });

  it("keeps a loaded tenant isolated from other tenants and the demo source", async () => {
    await withRlsTestClient({}, async (client) => {
      await assertRestrictedRole(client);
      await assertLoaderPrivileges(client);
      const org = orgFor("isolation-loaded");
      const other = orgFor("isolation-other");

      try {
        const demoBefore = await withRlsTransaction(client, async (tx) => {
          await setTenantContext(tx, DEMO);
          return Number((await tx.query(COUNT_FLAT_SALES, [DEMO])).rows[0]?.n);
        });

        await runOperatorSeed(client, org, {
          target: "development",
          verifyIdentity: localIdentityCheck(),
        });

        const otherVisible = await withRlsTransaction(client, async (tx) => {
          await setTenantContext(tx, other);
          return Number((await tx.query(COUNT_FLAT_SALES, [org])).rows[0]?.n);
        });
        expect(otherVisible).toBe(0);

        const demoAfter = await withRlsTransaction(client, async (tx) => {
          await setTenantContext(tx, DEMO);
          return Number((await tx.query(COUNT_FLAT_SALES, [DEMO])).rows[0]?.n);
        });
        expect(demoAfter).toBe(demoBefore);
      } finally {
        await cleanupOrg(client, org);
      }
    });
  });
});
