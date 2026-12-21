import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTestConnectionString } from "../helpers/local-test-database";

// Integration tests for migration 0012.
//
// 0012 is prepared locally and is NOT applied. The suite stays skipped until
// 0012 is approved and applied to the confirmed Neon test branch. Deferred
// constraint triggers only run at COMMIT (or SET CONSTRAINTS), so each
// negative test isolates one invariant and then rolls back.
const connectionString = localTestConnectionString();

describe.skip("0012 decision-integrity aliases and case-source lock", () => {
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
      application_name: "learn-mcp-step-07-0012-test",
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

  async function expectDeferredFailure(expected: {
    code: string;
    message?: unknown;
  }): Promise<void> {
    let caught: unknown;
    try {
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject(expected);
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
      [orgId, lineId, `REVIEW-0012-${lineId}`],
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

  async function insertCase(
    orgId: string,
    parentCaseId: string | null = null,
  ): Promise<string> {
    const result = await client.query(
      `INSERT INTO identity.review_cases
         (org_id, candidate_key, candidate_key_version, parent_case_id)
       VALUES ($1, $2, 'customer-v1', $3)
       RETURNING case_id::text AS case_id`,
      [orgId, `review:case:${suffix}`, parentCaseId],
    );
    return result.rows[0].case_id as string;
  }

  async function insertCustomer(orgId: string): Promise<string> {
    const result = await client.query(
      `INSERT INTO identity.customers (org_id) VALUES ($1)
       RETURNING customer_id::text AS customer_id`,
      [orgId],
    );
    return result.rows[0].customer_id as string;
  }

  async function insertCaseSource(
    orgId: string,
    caseId: string,
    sourceId: string,
  ): Promise<void> {
    await client.query(
      `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
       VALUES ($1, $2, $3)`,
      [orgId, caseId, sourceId],
    );
  }

  async function insertOpenCaseSource(
    orgId: string,
    sourceId: string,
    caseId: string,
  ): Promise<void> {
    await client.query(
      `INSERT INTO identity.review_open_case_sources (org_id, source_id, case_id)
       VALUES ($1, $2, $3)`,
      [orgId, sourceId, caseId],
    );
  }

  async function insertCaseState(input: {
    orgId: string;
    caseId: string;
    status?: string;
    effective?: string | null;
    version?: number;
  }): Promise<void> {
    await client.query(
      `INSERT INTO identity.review_case_state
         (org_id, case_id, status, effective_decision_id, version)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        input.orgId,
        input.caseId,
        input.status ?? "pending",
        input.effective ?? null,
        input.version ?? 0,
      ],
    );
  }

  async function insertReservation(orgId: string, operation: string): Promise<string> {
    const key = nextDigest();
    await client.query(
      `INSERT INTO identity.idempotency_keys
         (org_id, key_digest, request_hash, operation)
       VALUES ($1, $2, $3, $4)`,
      [orgId, key, nextDigest(), operation],
    );
    return key;
  }

  async function finalizeReservation(orgId: string, key: string): Promise<void> {
    await client.query(
      `UPDATE identity.idempotency_keys
       SET status = 'succeeded', completed_at = now()
       WHERE org_id = $1 AND key_digest = $2`,
      [orgId, key],
    );
  }

  async function insertDecision(input: {
    orgId: string;
    caseId: string;
    type: string;
    key: string;
    target?: string | null;
    supersedes?: string | null;
  }): Promise<string> {
    const result = await client.query(
      `INSERT INTO identity.review_decisions
         (org_id, case_id, decision_type, target_customer_id,
          idempotency_key_digest, expected_version, supersedes_decision_id,
          reason, decided_by, role_snapshot, auth_checked_at)
       VALUES ($1, $2, $3, $4, $5, 0, $6, 'review test',
               'user-test', 'admin', now())
       RETURNING decision_id::text AS decision_id`,
      [
        input.orgId,
        input.caseId,
        input.type,
        input.target ?? null,
        input.key,
        input.supersedes ?? null,
      ],
    );
    return result.rows[0].decision_id as string;
  }

  async function insertDecisionSource(input: {
    orgId: string;
    decisionId: string;
    type: string;
    sourceId: string;
    target?: string | null;
  }): Promise<void> {
    await client.query(
      `INSERT INTO identity.review_decision_sources
         (org_id, decision_id, decision_type, source_id, target_customer_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [input.orgId, input.decisionId, input.type, input.sourceId, input.target ?? null],
    );
  }

  async function insertDecisionCase(
    orgId: string,
    decisionId: string,
    caseId: string,
  ): Promise<void> {
    await client.query(
      `INSERT INTO identity.review_decision_cases (org_id, decision_id, case_id)
       VALUES ($1, $2, $3)`,
      [orgId, decisionId, caseId],
    );
  }

  /**
   * A valid base for correction tests: one open case with one customer source,
   * one no_merge decision with its case and source, and a finalized
   * reservation.
   */
  async function setupCorrectionBase(orgId: string): Promise<{
    caseId: string;
    source: string;
    first: string;
  }> {
    const caseId = await insertCase(orgId);
    await insertCaseState({ orgId, caseId });
    const lineId = -Math.floor(Date.now() * 1_000) - 100;
    await insertStagingLine(orgId, lineId);
    const source = await insertCustomerSource(orgId, lineId);
    await insertCaseSource(orgId, caseId, source);
    await insertOpenCaseSource(orgId, source, caseId);

    const firstKey = await insertReservation(orgId, "no_merge");
    const first = await insertDecision({
      orgId,
      caseId,
      type: "no_merge",
      key: firstKey,
    });
    await insertDecisionCase(orgId, first, caseId);
    await insertDecisionSource({
      orgId,
      decisionId: first,
      type: "no_merge",
      sourceId: source,
    });
    await finalizeReservation(orgId, firstKey);
    return { caseId, source, first };
  }

  it("accepts a correct_assignments decision without SQLSTATE 42702", async () => {
    await withRollback(async () => {
      const orgId = `review-0012-correction-${suffix}`;
      const { caseId, source, first } = await setupCorrectionBase(orgId);

      const secondKey = await insertReservation(orgId, "correct_assignments");
      const second = await insertDecision({
        orgId,
        caseId,
        type: "correct_assignments",
        key: secondKey,
        supersedes: first,
      });
      await insertDecisionCase(orgId, second, caseId);
      await insertDecisionSource({
        orgId,
        decisionId: second,
        type: "correct_assignments",
        sourceId: source,
      });
      await finalizeReservation(orgId, secondKey);

      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    });
  });

  it("rejects a correction with mismatched source assignments", async () => {
    await withRollback(async () => {
      const orgId = `review-0012-sources-${suffix}`;
      const { caseId, source, first } = await setupCorrectionBase(orgId);
      const secondCase = await insertCase(orgId);
      await insertCaseState({ orgId, caseId: secondCase });

      const secondLine = -Math.floor(Date.now() * 1_000) - 101;
      await insertStagingLine(orgId, secondLine);
      const secondSource = await insertCustomerSource(orgId, secondLine);
      await insertCaseSource(orgId, secondCase, secondSource);
      await insertOpenCaseSource(orgId, secondSource, secondCase);

      const secondKey = await insertReservation(orgId, "correct_assignments");
      const second = await insertDecision({
        orgId,
        caseId,
        type: "correct_assignments",
        key: secondKey,
        supersedes: first,
      });
      await insertDecisionCase(orgId, second, caseId);
      await insertDecisionCase(orgId, second, secondCase);
      // Both case sources are covered, so only the correction's source-set
      // equality can reject this decision.
      await insertDecisionSource({
        orgId,
        decisionId: second,
        type: "correct_assignments",
        sourceId: source,
      });
      await insertDecisionSource({
        orgId,
        decisionId: second,
        type: "correct_assignments",
        sourceId: secondSource,
      });
      await finalizeReservation(orgId, secondKey);

      await expectDeferredFailure({
        code: "23514",
        message: expect.stringContaining("superseded sources"),
      });
    });
  });

  it("rejects a correction with mismatched case assignments", async () => {
    await withRollback(async () => {
      const orgId = `review-0012-cases-${suffix}`;
      const { caseId, source, first } = await setupCorrectionBase(orgId);
      const secondCase = await insertCase(orgId);
      await insertCaseState({ orgId, caseId: secondCase });

      const secondKey = await insertReservation(orgId, "correct_assignments");
      const second = await insertDecision({
        orgId,
        caseId,
        type: "correct_assignments",
        key: secondKey,
        supersedes: first,
      });
      await insertDecisionCase(orgId, second, caseId);
      await insertDecisionCase(orgId, second, secondCase);
      await insertDecisionSource({
        orgId,
        decisionId: second,
        type: "correct_assignments",
        sourceId: source,
      });
      await finalizeReservation(orgId, secondKey);

      await expectDeferredFailure({
        code: "23514",
        message: expect.stringContaining("superseded cases"),
      });
    });
  });

  it("rejects a source that uses another tenant's case", async () => {
    await withRollback(async () => {
      const orgA = `review-0012-tenant-a-${suffix}`;
      const orgB = `review-0012-tenant-b-${suffix}`;
      const caseA = await insertCase(orgA);
      await insertCaseState({ orgId: orgA, caseId: caseA });
      const lineB = -Math.floor(Date.now() * 1_000) - 102;
      await insertStagingLine(orgB, lineB);
      const sourceB = await insertCustomerSource(orgB, lineB);

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
             VALUES ($1, $2, $3)`,
            [orgB, caseA, sourceB],
          ),
        { code: "23514", message: expect.stringContaining("not open") },
      );
    });
  });

  it("accepts a source while the case is pending", async () => {
    await withRollback(async () => {
      const orgId = `review-0012-pending-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState({ orgId, caseId });
      const lineId = -Math.floor(Date.now() * 1_000) - 103;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);

      await insertCaseSource(orgId, caseId, source);
    });
  });

  it("accepts a source inserted while open before a later partially_resolved state", async () => {
    await withRollback(async () => {
      const orgId = `review-0012-partial-${suffix}`;
      const parent = await insertCase(orgId);
      const child = await insertCase(orgId, parent);
      await insertCaseState({ orgId, caseId: parent });
      await insertCaseState({ orgId, caseId: child });
      const confirmedLine = -Math.floor(Date.now() * 1_000) - 104;
      const residualLine = confirmedLine - 1;
      await insertStagingLine(orgId, confirmedLine);
      await insertStagingLine(orgId, residualLine);
      const confirmed = await insertCustomerSource(orgId, confirmedLine);
      const residual = await insertCustomerSource(orgId, residualLine);
      await insertCaseSource(orgId, parent, confirmed);
      await insertCaseSource(orgId, parent, residual);
      await insertCaseSource(orgId, child, residual);
      await insertOpenCaseSource(orgId, residual, child);
      const customer = await insertCustomer(orgId);

      const key = await insertReservation(orgId, "confirm_same");
      const decision = await insertDecision({
        orgId,
        caseId: parent,
        type: "confirm_same",
        key,
        target: customer,
      });
      await insertDecisionSource({
        orgId,
        decisionId: decision,
        type: "confirm_same",
        sourceId: confirmed,
        target: customer,
      });
      await insertDecisionCase(orgId, decision, parent);
      await insertDecisionCase(orgId, decision, child);
      await client.query(
        `INSERT INTO identity.review_decision_residuals
           (org_id, decision_id, source_id, child_case_id)
         VALUES ($1, $2, $3, $4)`,
        [orgId, decision, residual, child],
      );
      await client.query(
        `UPDATE identity.review_case_state
         SET status = 'partially_resolved', effective_decision_id = $3
         WHERE org_id = $1 AND case_id = $2`,
        [orgId, parent, decision],
      );
      await finalizeReservation(orgId, key);

      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    });
  });

  it("keeps the immediate BEFORE INSERT trigger configuration", async () => {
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

  it("locks the case-state row with FOR NO KEY UPDATE", async () => {
    const result = await client.query(
      `SELECT
         position('FOR NO KEY UPDATE' in p.prosrc) > 0 AS no_key_update,
         position('FOR SHARE' in p.prosrc) = 0 AS no_share
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'identity'
         AND p.proname = 'assert_case_sources_case_open'`,
    );
    expect(result.rows[0]).toEqual({ no_key_update: true, no_share: true });
  });

  it("keeps PUBLIC execute revoked on both functions", async () => {
    const result = await client.query(
      `SELECT p.proname,
              EXISTS (
                SELECT 1
                FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
              ) AS public_execute
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'identity'
         AND p.proname IN ('assert_decision_integrity', 'assert_case_sources_case_open')
       ORDER BY p.proname`,
    );
    expect(result.rows).toEqual([
      { proname: "assert_case_sources_case_open", public_execute: false },
      { proname: "assert_decision_integrity", public_execute: false },
    ]);
  });

  it("keeps the 0008 deferred integrity checks effective", async () => {
    await withRollback(async () => {
      const orgId = `review-0012-deferred-${suffix}`;
      await insertCase(orgId);

      await expectDeferredFailure({
        code: "23514",
        message: expect.stringContaining("state row"),
      });
    });
  });
});
