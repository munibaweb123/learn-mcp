import { describe, expect, it } from "vitest";
import {
  setTenantContext,
  shouldRunRlsSuite,
  withRlsTestClient,
  withRlsTransaction,
  withSavepoint,
} from "../helpers/rls-test-database";
import type { RlsQuery } from "../helpers/rls-test-database";
import { clearTenantContext } from "../helpers/rls-isolation";
import type { TenantPair } from "../helpers/rls-isolation";

/**
 * RLS proof for identity.review_cases and identity.review_case_events as
 * step07_rls_test.
 *
 * Both tables are append-only history: INSERT and SELECT are tested for tenant
 * isolation, while own UPDATE/DELETE must be rejected by the immediate
 * append-only trigger with 23514. Foreign UPDATE/DELETE affect zero rows
 * because USING hides them.
 *
 * Fixtures are parent first: a review case is inserted under its tenant and its
 * generated case_id is read with RETURNING; the event then references it.
 *
 * Deferred validators (review_cases_have_state and tenant_context_guard) are
 * never forced: every case runs in one transaction that is always rolled back,
 * so no commit-time invariant is covered.
 *
 * It runs only with RUN_LOCAL_RLS_TESTS=true and DATABASE_URL_LOCAL_TEST_RLS.
 */

const enabled = shouldRunRlsSuite();
const describeRls = enabled ? describe : describe.skip;

const TENANTS: TenantPair = { a: "rls-cases-a", b: "rls-cases-b" };

const INSERT_CASE = `
  INSERT INTO identity.review_cases (org_id, candidate_key, candidate_key_version)
  VALUES ($1, $2, 'v1')
  RETURNING case_id
`;

const INSERT_EVENT = `
  INSERT INTO identity.review_case_events (org_id, case_id, event_type, actor_user_id)
  VALUES ($1, $2, 'noted', 'rls-user')
  RETURNING event_id
`;

const COUNT_CASES = "SELECT count(*)::int AS n FROM identity.review_cases WHERE org_id = $1";
const COUNT_EVENTS = "SELECT count(*)::int AS n FROM identity.review_case_events WHERE org_id = $1";

async function count(tx: RlsQuery, sql: string, orgId: string): Promise<number> {
  const result = await tx.query(sql, [orgId]);
  return Number(result.rows[0]?.n);
}

async function insertCase(tx: RlsQuery, orgId: string): Promise<string> {
  const result = await tx.query(INSERT_CASE, [orgId, `candidate ${orgId}`]);
  return String(result.rows[0]?.case_id);
}

async function insertEvent(tx: RlsQuery, orgId: string, caseId: string): Promise<void> {
  await tx.query(INSERT_EVENT, [orgId, caseId]);
}

/** One rollback-safe transaction. */
async function run(work: (tx: RlsQuery) => Promise<void>): Promise<void> {
  await withRlsTestClient({}, async (client) => {
    if (client === null) return;
    await withRlsTransaction(client, work);
  });
}

/** One case per tenant, inserted under that tenant's context. */
async function seedCases(tx: RlsQuery): Promise<Map<string, string>> {
  const cases = new Map<string, string>();
  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);
    cases.set(orgId, await insertCase(tx, orgId));
  }
  return cases;
}

/** One event per tenant, referencing that tenant's case. */
async function seedEvents(tx: RlsQuery, cases: Map<string, string>): Promise<void> {
  for (const orgId of [TENANTS.a, TENANTS.b]) {
    await setTenantContext(tx, orgId);
    await insertEvent(tx, orgId, cases.get(orgId) as string);
  }
}

describeRls("identity case history RLS as step07_rls_test", () => {
  it("review_cases isolates SELECT by tenant context", async () => {
    await run(async (tx) => {
      await seedCases(tx);

      await setTenantContext(tx, TENANTS.a);
      expect(await count(tx, COUNT_CASES, TENANTS.a)).toBe(1);
      expect(await count(tx, COUNT_CASES, TENANTS.b)).toBe(0);

      await clearTenantContext(tx);
      expect(await count(tx, COUNT_CASES, TENANTS.a)).toBe(0);
      expect(await count(tx, COUNT_CASES, TENANTS.b)).toBe(0);
    });
  });

  it("review_cases accepts an own INSERT and rejects a foreign one", async () => {
    await run(async (tx) => {
      await seedCases(tx);
      await setTenantContext(tx, TENANTS.a);

      await insertCase(tx, TENANTS.a);
      expect(await count(tx, COUNT_CASES, TENANTS.a)).toBe(2);

      await expect(
        withSavepoint(tx, "case_insert_foreign", () => insertCase(tx, TENANTS.b)),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("review_cases rejects own UPDATE/DELETE and hides foreign rows", async () => {
    await run(async (tx) => {
      await seedCases(tx);
      await setTenantContext(tx, TENANTS.a);

      const update = (orgId: string) =>
        tx.query(
          "UPDATE identity.review_cases SET candidate_key = candidate_key || 'x' WHERE org_id = $1 RETURNING 1",
          [orgId],
        );
      const remove = (orgId: string) =>
        tx.query("DELETE FROM identity.review_cases WHERE org_id = $1 RETURNING 1", [orgId]);
      const move = () =>
        tx.query("UPDATE identity.review_cases SET org_id = $2 WHERE org_id = $1 RETURNING 1", [
          TENANTS.a,
          TENANTS.b,
        ]);

      expect((await update(TENANTS.b)).rows.length).toBe(0);
      await expect(withSavepoint(tx, "case_update_own", () => update(TENANTS.a))).rejects.toMatchObject(
        { code: "23514", message: expect.stringContaining("immutable history") },
      );
      await expect(withSavepoint(tx, "case_move", move)).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("immutable history"),
      });
      expect((await remove(TENANTS.b)).rows.length).toBe(0);
      await expect(withSavepoint(tx, "case_delete_own", () => remove(TENANTS.a))).rejects.toMatchObject(
        { code: "23514", message: expect.stringContaining("immutable history") },
      );
    });
  });

  it("review_case_events isolates SELECT by tenant context", async () => {
    await run(async (tx) => {
      const cases = await seedCases(tx);
      await seedEvents(tx, cases);

      await setTenantContext(tx, TENANTS.a);
      expect(await count(tx, COUNT_EVENTS, TENANTS.a)).toBe(1);
      expect(await count(tx, COUNT_EVENTS, TENANTS.b)).toBe(0);

      await clearTenantContext(tx);
      expect(await count(tx, COUNT_EVENTS, TENANTS.a)).toBe(0);
      expect(await count(tx, COUNT_EVENTS, TENANTS.b)).toBe(0);
    });
  });

  it("review_case_events accepts an own INSERT and rejects a foreign one", async () => {
    await run(async (tx) => {
      const cases = await seedCases(tx);
      await seedEvents(tx, cases);
      await setTenantContext(tx, TENANTS.a);

      await insertEvent(tx, TENANTS.a, cases.get(TENANTS.a) as string);
      expect(await count(tx, COUNT_EVENTS, TENANTS.a)).toBe(2);

      await expect(
        withSavepoint(tx, "event_insert_foreign", () =>
          insertEvent(tx, TENANTS.b, cases.get(TENANTS.b) as string),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("review_case_events rejects own UPDATE/DELETE and hides foreign rows", async () => {
    await run(async (tx) => {
      const cases = await seedCases(tx);
      await seedEvents(tx, cases);
      await setTenantContext(tx, TENANTS.a);

      const update = (orgId: string) =>
        tx.query(
          "UPDATE identity.review_case_events SET note = 'changed' WHERE org_id = $1 RETURNING 1",
          [orgId],
        );
      const remove = (orgId: string) =>
        tx.query("DELETE FROM identity.review_case_events WHERE org_id = $1 RETURNING 1", [orgId]);
      const move = () =>
        tx.query(
          "UPDATE identity.review_case_events SET org_id = $2 WHERE org_id = $1 RETURNING 1",
          [TENANTS.a, TENANTS.b],
        );

      expect((await update(TENANTS.b)).rows.length).toBe(0);
      await expect(withSavepoint(tx, "event_update_own", () => update(TENANTS.a))).rejects.toMatchObject(
        { code: "23514", message: expect.stringContaining("immutable history") },
      );
      await expect(withSavepoint(tx, "event_move", move)).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("immutable history"),
      });
      expect((await remove(TENANTS.b)).rows.length).toBe(0);
      await expect(withSavepoint(tx, "event_delete_own", () => remove(TENANTS.a))).rejects.toMatchObject(
        { code: "23514", message: expect.stringContaining("immutable history") },
      );
    });
  });
});
