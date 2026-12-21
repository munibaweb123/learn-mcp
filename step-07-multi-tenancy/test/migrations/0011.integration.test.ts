import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTestConnectionString } from "../helpers/local-test-database";

// Integration tests for migration 0011.
//
// 0011 is prepared locally and is NOT applied. The suite stays skipped until
// 0011 is approved and applied to the confirmed Neon test branch.
const connectionString = localTestConnectionString();

describe.skip("0011 immediate case-open source trigger", () => {
  let client: Client;
  let suffix: string;
  let digestCounter = 0;

  beforeAll(async () => {
    if (!connectionString) {
      throw new Error(
        "DATABASE_URL_LOCAL_TEST is required; this suite never falls back to another connection.",
      );
    }
    client = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
      application_name: "learn-mcp-step-07-0011-test",
    });
    client.on("error", (error) => {
      const code = (error as { code?: string }).code;
      console.error("client error", error.name, code ?? "");
    });
    await client.connect();
    suffix = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  });

  afterAll(async () => {
    await client?.end().catch(() => {});
  });

  function nextDigest(): string {
    digestCounter += 1;
    return digestCounter.toString(16).padStart(64, "0");
  }

  async function withRollback(work: () => Promise<void>): Promise<void> {
    await client.query("BEGIN");
    try {
      await work();
    } finally {
      await client.query("ROLLBACK");
    }
  }

  async function expectFailureInSavepoint(
    work: () => Promise<unknown>,
    expected: { code: string; message?: unknown },
  ): Promise<void> {
    await client.query("SAVEPOINT expected_failure");
    let caught: unknown;
    try {
      await work();
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject(expected);
    await client.query("ROLLBACK TO SAVEPOINT expected_failure");
  }

  async function insertStagingLine(orgId: string, lineId: number): Promise<void> {
    await client.query(
      `INSERT INTO staging.sales_lines
         (org_id, line_id, order_id, order_date, customer_name, customer_email,
          customer_city, unit_price, quantity)
       VALUES ($1, $2, $3, DATE '2026-01-01', 'Review User',
               'review@example.invalid', 'Review City', 10.00, 1)`,
      [orgId, lineId, `REVIEW-0011-${lineId}`],
    );
  }

  async function insertCustomerSource(orgId: string, lineId: number): Promise<string> {
    const result = await client.query(
      `INSERT INTO identity.identity_sources
         (org_id, entity_type, source_table, source_line_id, source_product_index,
          candidate_key, candidate_key_version, display_values, provenance)
       VALUES ($1, 'customer', 'staging.sales_lines', $2, NULL,
               'review:customer', 'customer-v1', '{}'::jsonb, '{}'::jsonb)
       RETURNING source_id::text AS source_id`,
      [orgId, lineId],
    );
    return result.rows[0].source_id as string;
  }

  async function insertCase(orgId: string): Promise<string> {
    const result = await client.query(
      `INSERT INTO identity.review_cases
         (org_id, candidate_key, candidate_key_version)
       VALUES ($1, $2, 'customer-v1')
       RETURNING case_id::text AS case_id`,
      [orgId, `review:case:${suffix}`],
    );
    return result.rows[0].case_id as string;
  }

  async function insertCaseState(
    orgId: string,
    caseId: string,
    status = "pending",
    version = 0,
  ): Promise<void> {
    await client.query(
      `INSERT INTO identity.review_case_state (org_id, case_id, status, version)
       VALUES ($1, $2, $3, $4)`,
      [orgId, caseId, status, version],
    );
  }

  async function insertReservation(orgId: string, operation: string): Promise<string> {
    const key = nextDigest();
    await client.query(
      `INSERT INTO identity.idempotency_keys (org_id, key_digest, request_hash, operation)
       VALUES ($1, $2, $3, $4)`,
      [orgId, key, nextDigest(), operation],
    );
    return key;
  }

  async function insertDecision(
    orgId: string,
    caseId: string,
    key: string,
    type: string,
  ): Promise<string> {
    const result = await client.query(
      `INSERT INTO identity.review_decisions
         (org_id, case_id, decision_type, idempotency_key_digest, expected_version,
          reason, decided_by, role_snapshot, auth_checked_at)
       VALUES ($1, $2, $3, $4, 0, 'review test', 'user-test', 'admin', now())
       RETURNING decision_id::text AS decision_id`,
      [orgId, caseId, type, key],
    );
    return result.rows[0].decision_id as string;
  }

  // Immediate-trigger acceptance only: rollback-only, with no guard row, so
  // this does not establish commit-time validity. The deferred guard and state
  // integrity checks remain enabled.
  it("accepts a source in a pending case", async () => {
    await withRollback(async () => {
      const orgId = `review-0011-pending-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState(orgId, caseId);
      const lineId = -Math.floor(Date.now() * 1_000) - 1;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);

      await client.query(
        `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
         VALUES ($1, $2, $3)`,
        [orgId, caseId, source],
      );
    });
  });

  // Immediate-trigger acceptance only: rollback-only, with no guard row, so
  // this does not establish commit-time validity. The deferred guard and state
  // integrity checks remain enabled.
  it("accepts a source in an in-review case", async () => {
    await withRollback(async () => {
      const orgId = `review-0011-in-review-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState(orgId, caseId);
      await client.query(
        `UPDATE identity.review_case_state
         SET status = 'in_review', version = 1
         WHERE org_id = $1 AND case_id = $2`,
        [orgId, caseId],
      );
      const lineId = -Math.floor(Date.now() * 1_000) - 2;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);

      await client.query(
        `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
         VALUES ($1, $2, $3)`,
        [orgId, caseId, source],
      );
    });
  });

  it("rejects a source in a closed case", async () => {
    await withRollback(async () => {
      const orgId = `review-0011-closed-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState(orgId, caseId);
      const key = await insertReservation(orgId, "no_merge");
      const decision = await insertDecision(orgId, caseId, key, "no_merge");
      await client.query(
        `INSERT INTO identity.review_decision_cases (org_id, decision_id, case_id)
         VALUES ($1, $2, $3)`,
        [orgId, decision, caseId],
      );
      await client.query(
        `UPDATE identity.review_case_state
         SET status = 'no_merge', effective_decision_id = $3, version = 1
         WHERE org_id = $1 AND case_id = $2`,
        [orgId, caseId, decision],
      );
      const lineId = -Math.floor(Date.now() * 1_000) - 3;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
             VALUES ($1, $2, $3)`,
            [orgId, caseId, source],
          ),
        { code: "23514", message: expect.stringContaining("not open") },
      );
    });
  });

  it("rejects a source when no state row exists", async () => {
    await withRollback(async () => {
      const orgId = `review-0011-no-state-${suffix}`;
      const caseId = await insertCase(orgId);
      const lineId = -Math.floor(Date.now() * 1_000) - 4;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
             VALUES ($1, $2, $3)`,
            [orgId, caseId, source],
          ),
        { code: "23514", message: expect.stringContaining("not open") },
      );
    });
  });

  it("rejects a source that references another organization's case", async () => {
    await withRollback(async () => {
      const orgA = `review-0011-org-a-${suffix}`;
      const orgB = `review-0011-org-b-${suffix}`;
      const lineA = -Math.floor(Date.now() * 1_000) - 5;
      await insertStagingLine(orgA, lineA);
      const sourceA = await insertCustomerSource(orgA, lineA);
      const caseB = await insertCase(orgB);

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
             VALUES ($1, $2, $3)`,
            [orgA, caseB, sourceA],
          ),
        { code: "23514", message: expect.stringContaining("not open") },
      );
    });
  });

  it("accepts a source inserted while the case is open before a later state transition in the same transaction", async () => {
    await withRollback(async () => {
      const orgId = `review-0011-insert-then-close-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState(orgId, caseId);
      const lineId = -Math.floor(Date.now() * 1_000) - 6;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);

      await client.query(
        `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
         VALUES ($1, $2, $3)`,
        [orgId, caseId, source],
      );

      const key = await insertReservation(orgId, "no_merge");
      const decision = await insertDecision(orgId, caseId, key, "no_merge");
      await client.query(
        `INSERT INTO identity.review_decision_cases (org_id, decision_id, case_id)
         VALUES ($1, $2, $3)`,
        [orgId, decision, caseId],
      );
      await client.query(
        `UPDATE identity.review_case_state
         SET status = 'no_merge', effective_decision_id = $3, version = 1
         WHERE org_id = $1 AND case_id = $2`,
        [orgId, caseId, decision],
      );

      const result = await client.query(
        `SELECT count(*)::int AS n FROM identity.review_case_sources
         WHERE org_id = $1 AND case_id = $2 AND source_id = $3`,
        [orgId, caseId, source],
      );
      expect(result.rows[0].n).toBe(1);
    });
  });

  it.todo("two source insertions hold compatible FOR SHARE locks (needs a disposable branch)");
  it.todo("a concurrent state UPDATE conflicts with FOR SHARE (needs a disposable branch)");

  it("installs an ordinary immediate BEFORE INSERT trigger", async () => {
    const result = await client.query(
      `SELECT
         c.relname AS table_name,
         (t.tgtype & 2) = 2 AS before,
         (t.tgtype & 1) = 1 AS row_level,
         (t.tgtype & 4) = 4 AS on_insert,
         t.tgdeferrable,
         t.tginitdeferred,
         t.tgconstraint
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       WHERE t.tgname = 'review_case_sources_open'
         AND c.relname = 'review_case_sources'`,
    );
    expect(result.rows[0]).toEqual({
      table_name: "review_case_sources",
      before: true,
      row_level: true,
      on_insert: true,
      tgdeferrable: false,
      tginitdeferred: false,
      tgconstraint: 0,
    });
  });

  it("keeps the function invoker-safe with PUBLIC execute revoked", async () => {
    const result = await client.query(
      `SELECT
         p.prosecdef,
         p.proconfig,
         (p.proacl IS NULL OR EXISTS (
           SELECT 1 FROM aclexplode(p.proacl) a
           WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public_execute
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'identity'
         AND p.proname = 'assert_case_sources_case_open'`,
    );
    expect(result.rows[0].prosecdef).toBe(false);
    expect(result.rows[0].proconfig).toContain("search_path=pg_catalog");
    expect(result.rows[0].public_execute).toBe(false);
  });
});
