/**
 * The generic four-operation tenant-isolation matrix used by the behavioral
 * RLS suite.
 *
 * It is adapter-based so the same sequence runs against any table: the caller
 * supplies parameterized SQL operations, and this module only switches tenant
 * context, expects the RLS outcomes and keeps every expected failure inside a
 * savepoint. It never manages the transaction: the caller runs it inside
 * `withRlsTransaction`.
 */
import { expect } from "vitest";
import { setTenantContext, withSavepoint } from "./rls-test-database";
import type { RlsQuery } from "./rls-test-database";

export type TenantPair = { a: string; b: string };

/**
 * Reads one generated id from a fixture map, or fails with a fixed message.
 * The message names the fixture kind only, never a tenant or a value.
 */
export function requireFixtureId(
  fixtureIds: Map<string, string>,
  key: string,
  fixtureLabel: string,
): string {
  const value = fixtureIds.get(key);
  if (value === undefined || value.length === 0) {
    throw new Error(`The ${fixtureLabel} fixture is missing.`);
  }
  return value;
}

/**
 * One table's operations. Every function receives the tenant id as a
 * parameter and must use it in its SQL values, never in the SQL text.
 */
export type IsolationAdapter = {
  label: string;
  /**
   * Expected SQLSTATE when inserting under another tenant. Defaults to 42501
   * (RLS WITH CHECK). An immediate BEFORE trigger can reject first instead.
   */
  foreignInsertCode?: string;
  /**
   * Expected SQLSTATE when moving a row to another tenant. Defaults to 42501
   * (RLS WITH CHECK). An immediate BEFORE trigger can reject first instead.
   */
  moveOrgCode?: string;
  /** Inserts one row for the tenant. Called under that tenant's context. */
  insert: (tx: RlsQuery, orgId: string) => Promise<void>;
  /** Counts rows the current context can see for the tenant. */
  count: (tx: RlsQuery, orgId: string) => Promise<number>;
  /** Updates the tenant's own row; returns the affected row count. */
  update: (tx: RlsQuery, orgId: string) => Promise<number>;
  /** Moves a row to another tenant; RLS must reject it. */
  moveOrg: (tx: RlsQuery, from: string, to: string) => Promise<number>;
  /** Deletes the tenant's row; returns the affected row count. */
  remove: (tx: RlsQuery, orgId: string) => Promise<number>;
};

/**
 * Drops the tenant setting for this transaction. `RESET` is transactional, so
 * the rollback restores the caller's original context.
 */
export async function clearTenantContext(tx: RlsQuery): Promise<void> {
  await tx.query("RESET app.tenant_id");
}

/**
 * Proves the RLS contract for one table:
 * - SELECT: own rows visible, other rows hidden, no context sees nothing;
 * - INSERT: own org accepted, other org rejected with 42501;
 * - UPDATE: own row affected, other row 0, org change rejected with 42501;
 * - DELETE: other row 0, own row removed.
 *
 * Every expected error runs under a savepoint, so the transaction stays
 * usable afterwards.
 */
export async function runIsolationMatrix(
  tx: RlsQuery,
  adapter: IsolationAdapter,
  tenants: TenantPair,
): Promise<void> {
  // One row per tenant, each created under its own context.
  await setTenantContext(tx, tenants.a);
  await adapter.insert(tx, tenants.a);

  await setTenantContext(tx, tenants.b);
  await adapter.insert(tx, tenants.b);

  // SELECT: only the matching context sees a row.
  await setTenantContext(tx, tenants.a);
  expect(await adapter.count(tx, tenants.a), `${adapter.label}: own row visible`).toBe(1);
  expect(await adapter.count(tx, tenants.b), `${adapter.label}: foreign row hidden`).toBe(0);

  await clearTenantContext(tx);
  expect(await adapter.count(tx, tenants.a), `${adapter.label}: no context hides A`).toBe(0);
  expect(await adapter.count(tx, tenants.b), `${adapter.label}: no context hides B`).toBe(0);

  // INSERT: a foreign org id is rejected by WITH CHECK.
  await setTenantContext(tx, tenants.a);
  await expect(
    withSavepoint(tx, "insert_foreign", () => adapter.insert(tx, tenants.b)),
    `${adapter.label}: foreign insert`,
  ).rejects.toMatchObject({ code: adapter.foreignInsertCode ?? "42501" });

  // UPDATE: USING filters the foreign row; WITH CHECK rejects the org change.
  expect(await adapter.update(tx, tenants.a), `${adapter.label}: own update`).toBe(1);
  expect(await adapter.update(tx, tenants.b), `${adapter.label}: foreign update`).toBe(0);

  await expect(
    withSavepoint(tx, "move_org", () => adapter.moveOrg(tx, tenants.a, tenants.b)),
    `${adapter.label}: org change`,
  ).rejects.toMatchObject({ code: adapter.moveOrgCode ?? "42501" });

  // DELETE: USING filters the foreign row; the own row is removed.
  expect(await adapter.remove(tx, tenants.b), `${adapter.label}: foreign delete`).toBe(0);
  expect(await adapter.remove(tx, tenants.a), `${adapter.label}: own delete`).toBe(1);
}
