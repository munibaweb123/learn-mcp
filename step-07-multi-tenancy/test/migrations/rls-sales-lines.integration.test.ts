import { describe, expect, it } from "vitest";
import {
  setTenantContext,
  shouldRunRlsSuite,
  withRlsTestClient,
  withRlsTransaction,
  withSavepoint,
} from "../helpers/rls-test-database";
import type { RlsQuery } from "../helpers/rls-test-database";
import { clearTenantContext, runIsolationMatrix } from "../helpers/rls-isolation";
import type { IsolationAdapter, TenantPair } from "../helpers/rls-isolation";

/**
 * RLS proof for staging.sales_lines as step07_rls_test.
 *
 * Two parts:
 * - the four-operation isolation matrix on bare rows (no child records);
 * - the deferred tenant-context guard, forced by name with
 *   `SET CONSTRAINTS staging.tenant_context_guard IMMEDIATE`.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS,
 * and every test runs in one transaction that is always rolled back. The
 * disposition trigger is deliberately left deferred: it is never named here.
 *
 * The guard tests observe 23514 only when the role holds EXECUTE on
 * identity.assert_tenant_context(text); scripts/provision-rls-test-role.sql
 * grants exactly that. Without it the guard's nested call fails with 42501.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-sales-lines-a", b: "rls-sales-lines-b" };

// line_id has no default and no sequence: the caller supplies it.
const INSERT_LINE = `
  INSERT INTO staging.sales_lines (
    org_id, line_id, order_id, order_date, customer_name, customer_email, customer_city,
    unit_price, quantity
  ) VALUES ($1, $2, $3, '2026-01-15', 'RLS Customer', $4, 'Lahore', 10, 1)
`;

async function insertLine(tx: RlsQuery, orgId: string, lineId: number): Promise<void> {
  await tx.query(INSERT_LINE, [
    orgId,
    lineId,
    `ORD-${orgId}-${lineId}`,
    `rls-${orgId}-${lineId}@example.test`,
  ]);
}

/**
 * Bare rows only. Each insert takes a fresh line id, so the expected foreign
 * INSERT failure is an RLS error (42501), never a primary-key conflict.
 */
function salesLinesAdapter(startLineId: number): IsolationAdapter {
  let nextLineId = startLineId;

  return {
    label: "staging.sales_lines",
    insert: async (tx, orgId) => {
      nextLineId += 1;
      await insertLine(tx, orgId, nextLineId);
    },
    count: async (tx, orgId) => {
      const result = await tx.query(
        "SELECT count(*)::int AS n FROM staging.sales_lines WHERE org_id = $1",
        [orgId],
      );
      return Number(result.rows[0]?.n);
    },
    update: async (tx, orgId) =>
      (
        await tx.query(
          "UPDATE staging.sales_lines SET quantity = quantity + 1 WHERE org_id = $1 RETURNING 1",
          [orgId],
        )
      ).rows.length,
    moveOrg: async (tx, from, to) =>
      (
        await tx.query(
          "UPDATE staging.sales_lines SET org_id = $2 WHERE org_id = $1 RETURNING 1",
          [from, to],
        )
      ).rows.length,
    remove: async (tx, orgId) =>
      (
        await tx.query("DELETE FROM staging.sales_lines WHERE org_id = $1 RETURNING 1", [orgId])
      ).rows.length,
  };
}

async function runMatrix(adapter: IsolationAdapter): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, (tx) => runIsolationMatrix(tx, adapter, TENANTS));
  });
}

async function runGuard(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

// Named on purpose: SET CONSTRAINTS ALL IMMEDIATE would also fire the
// disposition validator, which is outside this phase.
// The constraint trigger belongs to the staging schema, which is not in the
// restricted role's default search path, so the name must be qualified.
const FORCE_TENANT_GUARD =
  "SET CONSTRAINTS staging.tenant_context_guard IMMEDIATE";

describeRls("staging.sales_lines RLS as step07_rls_test", () => {
  it("isolates SELECT, INSERT, UPDATE and DELETE", async () => {
    await runMatrix(salesLinesAdapter(1000));
  });

  it("accepts a row when the tenant context matches", async () => {
    await runGuard(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      await insertLine(tx, TENANTS.a, 3001);

      await tx.query(FORCE_TENANT_GUARD);
    });
  });

  it("rejects a row when the tenant context is missing", async () => {
    await runGuard(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      await insertLine(tx, TENANTS.a, 3002);
      await clearTenantContext(tx);

      await expect(
        withSavepoint(tx, "guard_missing", () => tx.query(FORCE_TENANT_GUARD)),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });

  it("rejects a row when the tenant context is another tenant", async () => {
    await runGuard(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      await insertLine(tx, TENANTS.a, 3003);
      await setTenantContext(tx, TENANTS.b);

      await expect(
        withSavepoint(tx, "guard_foreign", () => tx.query(FORCE_TENANT_GUARD)),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });

  it("keeps the transaction usable after an expected guard failure", async () => {
    await runGuard(async (tx) => {
      await setTenantContext(tx, TENANTS.a);
      await insertLine(tx, TENANTS.a, 3004);
      await setTenantContext(tx, TENANTS.b);

      await expect(
        withSavepoint(tx, "guard_foreign", () => tx.query(FORCE_TENANT_GUARD)),
      ).rejects.toMatchObject({ code: "23514" });

      // Recovery: back to the right tenant, a fresh row, and the guard passes.
      await setTenantContext(tx, TENANTS.a);
      await insertLine(tx, TENANTS.a, 3005);
      await tx.query(FORCE_TENANT_GUARD);
    });
  });
});
