import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTestConnectionString } from "../helpers/local-test-database";

// Integration tests for migration 0008.
//
// Migration 0008 is prepared locally and is NOT applied. The suite stays
// skipped until 0005-0008 and 0010 are approved and applied. Deferred
// constraint triggers only run at COMMIT (or SET CONSTRAINTS), so each test
// enables only the trigger it is checking and then rolls back.
const connectionString = localTestConnectionString();

describe.skip("0008 identity review integrity against the Neon test branch", () => {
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
      application_name: "learn-mcp-step-07-0008-test",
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

  async function expectDeferredFailure(
    _constraintNames: string,
    expected: { code: string; message?: string },
  ): Promise<void> {
    let caught: unknown;
    try {
      // PostgreSQL does not accept CREATE CONSTRAINT TRIGGER names in a named
      // SET CONSTRAINTS. ALL fires every deferred check, so each fixture must
      // be valid for every invariant except the one under test.
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject(expected);
  }

  async function insertStagingLine(orgId: string, lineId: number): Promise<void> {
    await client.query(
      `INSERT INTO staging.sales_lines
         (org_id, line_id, order_id, order_date, customer_name, customer_email,
          customer_city, unit_price, quantity)
       VALUES ($1, $2, $3, DATE '2026-01-01', 'Review User',
               'review@example.invalid', 'Review City', 10.00, 1)`,
      [orgId, lineId, `REVIEW-0008-${lineId}`],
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

  async function insertCase(orgId: string, parentCaseId: string | null = null): Promise<string> {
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

  async function insertCaseSource(orgId: string, caseId: string, sourceId: string): Promise<void> {
    await client.query(
      `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
       VALUES ($1, $2, $3)`,
      [orgId, caseId, sourceId],
    );
  }

  async function insertOpenCaseSource(orgId: string, sourceId: string, caseId: string): Promise<void> {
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
    partition?: number | null;
  }): Promise<void> {
    await client.query(
      `INSERT INTO identity.review_decision_sources
         (org_id, decision_id, decision_type, source_id,
          target_customer_id, partition_index)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        input.orgId,
        input.decisionId,
        input.type,
        input.sourceId,
        input.target ?? null,
        input.partition ?? null,
      ],
    );
  }

  async function insertDecisionCase(orgId: string, decisionId: string, caseId: string): Promise<void> {
    await client.query(
      `INSERT INTO identity.review_decision_cases (org_id, decision_id, case_id)
       VALUES ($1, $2, $3)`,
      [orgId, decisionId, caseId],
    );
  }

  it("accepts a valid open case with state, source and guard", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-open-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 1;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const caseId = await insertCase(orgId);
      await insertCaseSource(orgId, caseId, source);
      await insertCaseState({ orgId, caseId });
      await insertOpenCaseSource(orgId, source, caseId);

      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    });
  });

  it("rejects a case with no state row", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-no-state-${suffix}`;
      await insertCase(orgId);

      await expectDeferredFailure("review_cases_have_state", {
        code: "23514",
        message: expect.stringContaining("state"),
      });
    });
  });

  it("rejects deleting a state without a replacement", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-state-delete-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState({ orgId, caseId });
      await client.query(
        `DELETE FROM identity.review_case_state WHERE org_id = $1 AND case_id = $2`,
        [orgId, caseId],
      );

      await expectDeferredFailure("review_case_state_coverage", {
        code: "23514",
        message: expect.stringContaining("state row"),
      });
    });
  });

  it("accepts deleting and replacing a state in one transaction", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-state-replace-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState({ orgId, caseId });
      await client.query(
        `DELETE FROM identity.review_case_state WHERE org_id = $1 AND case_id = $2`,
        [orgId, caseId],
      );
      await insertCaseState({ orgId, caseId });

      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    });
  });

  it("rejects a state key move that abandons the old case", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-state-move-${suffix}`;
      const caseA = await insertCase(orgId);
      const caseB = await insertCase(orgId);
      await insertCaseState({ orgId, caseId: caseA });
      await client.query(
        `UPDATE identity.review_case_state SET case_id = $2
         WHERE org_id = $1 AND case_id = $3`,
        [orgId, caseB, caseA],
      );

      await expectDeferredFailure("review_case_state_coverage", {
        code: "23514",
        message: expect.stringContaining("case"),
      });
    });
  });

  it("accepts a state key move when the old case is replaced", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-state-move-ok-${suffix}`;
      const caseA = await insertCase(orgId);
      const caseB = await insertCase(orgId);
      await insertCaseState({ orgId, caseId: caseA });
      await client.query(
        `UPDATE identity.review_case_state SET case_id = $2
         WHERE org_id = $1 AND case_id = $3`,
        [orgId, caseB, caseA],
      );
      await insertCaseState({ orgId, caseId: caseA });

      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    });
  });

  it("accepts a non-key state update", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-state-update-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState({ orgId, caseId });
      await client.query(
        `UPDATE identity.review_case_state SET status = 'in_review', version = 1
         WHERE org_id = $1 AND case_id = $2`,
        [orgId, caseId],
      );

      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    });
  });

  it("rejects a case status that does not match its effective decision type", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-status-${suffix}`;
      const caseId = await insertCase(orgId);
      const key = await insertReservation(orgId, "no_merge");
      const decision = await insertDecision({ orgId, caseId, type: "no_merge", key });
      await insertDecisionCase(orgId, decision, caseId);
      await insertCaseState({ orgId, caseId });
      await client.query(
        `UPDATE identity.review_case_state
         SET status = 'confirmed', effective_decision_id = $3
         WHERE org_id = $1 AND case_id = $2`,
        [orgId, caseId, decision],
      );
      const lineId = -Math.floor(Date.now() * 1_000) - 41;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      await insertCaseSource(orgId, caseId, source);
      await insertOpenCaseSource(orgId, source, caseId);
      await finalizeReservation(orgId, key);

      await expectDeferredFailure("review_case_state_consistency", {
        code: "23514",
        message: expect.stringContaining("does not match"),
      });
    });
  });

  it("rejects a case state that still references a superseded decision", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-superseded-state-${suffix}`;
      const parent = await insertCase(orgId);
      const holder = await insertCase(orgId);
      await insertCaseState({ orgId, caseId: parent });
      await insertCaseState({ orgId, caseId: holder });
      const lineId = -Math.floor(Date.now() * 1_000) - 43;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      await insertCaseSource(orgId, holder, source);
      await insertOpenCaseSource(orgId, source, holder);

      const firstKey = await insertReservation(orgId, "no_merge");
      const first = await insertDecision({ orgId, caseId: parent, type: "no_merge", key: firstKey });
      await insertDecisionCase(orgId, first, parent);
      await insertDecisionCase(orgId, first, holder);
      await insertDecisionSource({
        orgId,
        decisionId: first,
        type: "no_merge",
        sourceId: source,
      });
      await finalizeReservation(orgId, firstKey);

      await client.query(
        `UPDATE identity.review_case_state
         SET status = 'no_merge', effective_decision_id = $3
         WHERE org_id = $1 AND case_id = $2`,
        [orgId, parent, first],
      );
      // Flush while the first decision is not yet superseded, then defer again.
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      await client.query("SET CONSTRAINTS ALL DEFERRED");

      const secondKey = await insertReservation(orgId, "correct_assignments");
      const second = await insertDecision({
        orgId,
        caseId: parent,
        type: "correct_assignments",
        key: secondKey,
        supersedes: first,
      });
      await insertDecisionCase(orgId, second, parent);
      await insertDecisionCase(orgId, second, holder);
      await insertDecisionSource({
        orgId,
        decisionId: second,
        type: "correct_assignments",
        sourceId: source,
      });
      await finalizeReservation(orgId, secondKey);

      await expectDeferredFailure("review_decision_supersession_projection", {
        code: "23514",
        message: expect.stringContaining("superseded"),
      });
    });
  });

  it("rejects a resolution that still references a superseded decision", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-superseded-resolution-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState({ orgId, caseId });
      const customer = await insertCustomer(orgId);
      const lineId = -Math.floor(Date.now() * 1_000) - 2;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      await insertCaseSource(orgId, caseId, source);
      await insertOpenCaseSource(orgId, source, caseId);
      const firstKey = await insertReservation(orgId, "confirm_same");
      const first = await insertDecision({
        orgId,
        caseId,
        type: "confirm_same",
        key: firstKey,
        target: customer,
      });
      await insertDecisionSource({
        orgId,
        decisionId: first,
        type: "confirm_same",
        sourceId: source,
        target: customer,
      });
      await insertDecisionCase(orgId, first, caseId);
      await client.query(
        `INSERT INTO identity.customer_resolutions
           (org_id, source_id, customer_id, decision_id)
         VALUES ($1, $2, $3, $4)`,
        [orgId, source, customer, first],
      );
      await finalizeReservation(orgId, firstKey);

      const secondKey = await insertReservation(orgId, "correct_assignments");
      await insertDecision({
        orgId,
        caseId,
        type: "correct_assignments",
        key: secondKey,
        supersedes: first,
      });
      await finalizeReservation(orgId, secondKey);

      await expectDeferredFailure("customer_resolutions_not_superseded", {
        code: "23514",
        message: expect.stringContaining("superseded"),
      });
    });
  });

  it("rejects an in-progress reservation at commit", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-in-progress-${suffix}`;
      await insertReservation(orgId, "no_merge");

      await expectDeferredFailure("idempotency_keys_final_at_commit", {
        code: "23514",
        message: expect.stringContaining("in_progress"),
      });
    });
  });

  it("rejects a decision whose reservation is not succeeded", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-reservation-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState({ orgId, caseId });
      const lineId = -Math.floor(Date.now() * 1_000) - 40;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      await insertCaseSource(orgId, caseId, source);
      await insertOpenCaseSource(orgId, source, caseId);
      const key = await insertReservation(orgId, "no_merge");
      const decision = await insertDecision({ orgId, caseId, type: "no_merge", key });
      await insertDecisionCase(orgId, decision, caseId);
      await insertDecisionSource({
        orgId,
        decisionId: decision,
        type: "no_merge",
        sourceId: source,
      });
      // A rejected reservation is a valid final state (0006 CHECK and lifecycle
      // trigger), so invariant #1 passes and #2 sees a non-succeeded status.
      await client.query(
        `UPDATE identity.idempotency_keys
         SET status = 'rejected', reason_code = 'TEST_REJECTED', completed_at = now()
         WHERE org_id = $1 AND key_digest = $2`,
        [orgId, key],
      );

      await expectDeferredFailure("review_decisions_reservation_succeeded", {
        code: "23514",
        message: expect.stringContaining("succeeded"),
      });
    });
  });

  it("rejects a decision source outside the decision's cases", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-source-case-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState({ orgId, caseId });
      const lineId = -Math.floor(Date.now() * 1_000) - 3;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const key = await insertReservation(orgId, "no_merge");
      const decision = await insertDecision({ orgId, caseId, type: "no_merge", key });
      await insertDecisionCase(orgId, decision, caseId);
      await insertDecisionSource({
        orgId,
        decisionId: decision,
        type: "no_merge",
        sourceId: source,
      });
      await finalizeReservation(orgId, key);

      await expectDeferredFailure("review_decision_integrity", {
        code: "23514",
        message: expect.stringContaining("customer-only cases"),
      });
    });
  });

  it("rejects confirm_same sources with more than one target", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-multi-target-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState({ orgId, caseId });
      const customerA = await insertCustomer(orgId);
      const customerB = await insertCustomer(orgId);
      const lineOne = -Math.floor(Date.now() * 1_000) - 4;
      const lineTwo = lineOne - 1;
      await insertStagingLine(orgId, lineOne);
      await insertStagingLine(orgId, lineTwo);
      const sourceOne = await insertCustomerSource(orgId, lineOne);
      const sourceTwo = await insertCustomerSource(orgId, lineTwo);
      await insertCaseSource(orgId, caseId, sourceOne);
      await insertCaseSource(orgId, caseId, sourceTwo);
      await insertOpenCaseSource(orgId, sourceOne, caseId);
      await insertOpenCaseSource(orgId, sourceTwo, caseId);
      const key = await insertReservation(orgId, "confirm_same");
      const decision = await insertDecision({
        orgId,
        caseId,
        type: "confirm_same",
        key,
        target: customerA,
      });
      await insertDecisionCase(orgId, decision, caseId);
      await insertDecisionSource({
        orgId,
        decisionId: decision,
        type: "confirm_same",
        sourceId: sourceOne,
        target: customerA,
      });
      await insertDecisionSource({
        orgId,
        decisionId: decision,
        type: "confirm_same",
        sourceId: sourceTwo,
        target: customerB,
      });
      await finalizeReservation(orgId, key);

      await expectDeferredFailure("review_decision_integrity", {
        code: "23514",
        message: expect.stringContaining("different from its header"),
      });
    });
  });

  it("rejects one customer appearing in two distinct partitions", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-distinct-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState({ orgId, caseId });
      const customer = await insertCustomer(orgId);
      const lineOne = -Math.floor(Date.now() * 1_000) - 10;
      const lineTwo = lineOne - 1;
      await insertStagingLine(orgId, lineOne);
      await insertStagingLine(orgId, lineTwo);
      const sourceOne = await insertCustomerSource(orgId, lineOne);
      const sourceTwo = await insertCustomerSource(orgId, lineTwo);
      await insertCaseSource(orgId, caseId, sourceOne);
      await insertCaseSource(orgId, caseId, sourceTwo);
      await insertOpenCaseSource(orgId, sourceOne, caseId);
      await insertOpenCaseSource(orgId, sourceTwo, caseId);

      const sameKey = await insertReservation(orgId, "confirm_same");
      const same = await insertDecision({
        orgId,
        caseId,
        type: "confirm_same",
        key: sameKey,
        target: customer,
      });
      await insertDecisionCase(orgId, same, caseId);
      await insertDecisionSource({
        orgId,
        decisionId: same,
        type: "confirm_same",
        sourceId: sourceOne,
        target: customer,
      });
      await insertDecisionSource({
        orgId,
        decisionId: same,
        type: "confirm_same",
        sourceId: sourceTwo,
        target: customer,
      });
      for (const sourceId of [sourceOne, sourceTwo]) {
        await client.query(
          `INSERT INTO identity.customer_resolutions
             (org_id, source_id, customer_id, decision_id)
           VALUES ($1, $2, $3, $4)`,
          [orgId, sourceId, customer, same],
        );
      }
      await finalizeReservation(orgId, sameKey);

      const distinctKey = await insertReservation(orgId, "confirm_distinct");
      const distinct = await insertDecision({
        orgId,
        caseId,
        type: "confirm_distinct",
        key: distinctKey,
      });
      await insertDecisionCase(orgId, distinct, caseId);
      await insertDecisionSource({
        orgId,
        decisionId: distinct,
        type: "confirm_distinct",
        sourceId: sourceOne,
        partition: 1,
      });
      await insertDecisionSource({
        orgId,
        decisionId: distinct,
        type: "confirm_distinct",
        sourceId: sourceTwo,
        partition: 2,
      });
      await finalizeReservation(orgId, distinctKey);

      await expectDeferredFailure("review_distinct_partitions", {
        code: "23514",
        message: expect.stringContaining("more than one distinct partition"),
      });
    });
  });

  it("rejects a partial decision with no residual rows", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-partial-empty-${suffix}`;
      const parent = await insertCase(orgId);
      const child = await insertCase(orgId, parent);
      const customer = await insertCustomer(orgId);
      const lineOne = -Math.floor(Date.now() * 1_000) - 5;
      const lineTwo = lineOne - 1;
      await insertStagingLine(orgId, lineOne);
      await insertStagingLine(orgId, lineTwo);
      const confirmed = await insertCustomerSource(orgId, lineOne);
      const residual = await insertCustomerSource(orgId, lineTwo);
      await insertCaseSource(orgId, parent, confirmed);
      await insertCaseSource(orgId, parent, residual);
      await insertCaseSource(orgId, child, residual);
      await insertOpenCaseSource(orgId, residual, child);
      await insertCaseState({ orgId, caseId: parent });
      await insertCaseState({ orgId, caseId: child });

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
        `UPDATE identity.review_case_state
         SET status = 'partially_resolved', effective_decision_id = $3
         WHERE org_id = $1 AND case_id = $2`,
        [orgId, parent, decision],
      );
      await finalizeReservation(orgId, key);

      await expectDeferredFailure(
        "review_partial_from_decisions, review_partial_from_decision_cases, review_partial_from_residuals, review_partial_from_case_state, review_partial_from_guard, review_partial_from_case_sources",
        { code: "23514", message: expect.stringContaining("no residual") },
      );
    });
  });

  it("rejects a residual source that is also confirmed", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-partial-overlap-${suffix}`;
      const parent = await insertCase(orgId);
      const child = await insertCase(orgId, parent);
      const customer = await insertCustomer(orgId);
      const lineOne = -Math.floor(Date.now() * 1_000) - 6;
      const lineTwo = lineOne - 1;
      await insertStagingLine(orgId, lineOne);
      await insertStagingLine(orgId, lineTwo);
      const source = await insertCustomerSource(orgId, lineOne);
      await insertCaseSource(orgId, parent, source);
      await insertCaseSource(orgId, child, source);
      await insertOpenCaseSource(orgId, source, child);
      await insertCaseState({ orgId, caseId: parent });
      await insertCaseState({ orgId, caseId: child });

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
        sourceId: source,
        target: customer,
      });
      await insertDecisionCase(orgId, decision, parent);
      await insertDecisionCase(orgId, decision, child);
      await client.query(
        `INSERT INTO identity.review_decision_residuals
           (org_id, decision_id, source_id, child_case_id)
         VALUES ($1, $2, $3, $4)`,
        [orgId, decision, source, child],
      );
      await client.query(
        `UPDATE identity.review_case_state
         SET status = 'partially_resolved', effective_decision_id = $3
         WHERE org_id = $1 AND case_id = $2`,
        [orgId, parent, decision],
      );
      await finalizeReservation(orgId, key);

      await expectDeferredFailure(
        "review_partial_from_decisions, review_partial_from_decision_cases, review_partial_from_residuals, review_partial_from_case_state, review_partial_from_guard, review_partial_from_case_sources",
        { code: "23514", message: expect.stringContaining("both confirmed and residual") },
      );
    });
  });

  it("rejects an open case source with no guard row", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-guard-missing-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 7;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const caseId = await insertCase(orgId);
      await insertCaseSource(orgId, caseId, source);
      await insertCaseState({ orgId, caseId });

      await expectDeferredFailure(
        "review_guard_from_guard, review_guard_from_case_state, review_guard_from_case_sources",
        { code: "23514", message: expect.stringContaining("no matching guard") },
      );
    });
  });

  it("rejects a guard row for a source not in its case at the foreign key", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-guard-stale-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 8;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const caseId = await insertCase(orgId);
      await insertCaseState({ orgId, caseId });

      // The deferred guard invariant is unreachable for this shape: the
      // composite FK already forbids a guard whose case does not contain the
      // source. The stale-guard case is covered by the closed-state test.
      await expect(
        client.query(
          `INSERT INTO identity.review_open_case_sources (org_id, source_id, case_id)
           VALUES ($1, $2, $3)`,
          [orgId, source, caseId],
        ),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "review_open_case_sources_case_source_fk",
      });
    });
  });

  it("rejects updates and deletes of cases and case sources", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-append-only-${suffix}`;
      const lineId = -Math.floor(Date.now() * 1_000) - 9;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const caseId = await insertCase(orgId);
      await insertCaseSource(orgId, caseId, source);

      await client.query("SAVEPOINT case_update");
      await expect(
        client.query(
          `UPDATE identity.review_cases SET candidate_key = 'changed'
           WHERE org_id = $1 AND case_id = $2`,
          [orgId, caseId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await client.query("ROLLBACK TO SAVEPOINT case_update");

      await client.query("SAVEPOINT source_update");
      await expect(
        client.query(
          `UPDATE identity.review_case_sources SET added_at = now()
           WHERE org_id = $1 AND case_id = $2`,
          [orgId, caseId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await client.query("ROLLBACK TO SAVEPOINT source_update");
    });
  });

  it("accepts a reservation finalized after its in-progress insert event", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-late-final-${suffix}`;
      const key = await insertReservation(orgId, "no_merge");
      await client.query(
        `UPDATE identity.idempotency_keys
         SET status = 'succeeded', completed_at = now()
         WHERE org_id = $1 AND key_digest = $2`,
        [orgId, key],
      );
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    });
  });

  it("accepts a decision and children created before reservation finalization", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-late-decision-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState({ orgId, caseId });
      const lineId = -Math.floor(Date.now() * 1_000) - 20;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      await insertCaseSource(orgId, caseId, source);
      await insertOpenCaseSource(orgId, source, caseId);
      const key = await insertReservation(orgId, "no_merge");
      const decision = await insertDecision({ orgId, caseId, type: "no_merge", key });
      await insertDecisionCase(orgId, decision, caseId);
      await insertDecisionSource({
        orgId,
        decisionId: decision,
        type: "no_merge",
        sourceId: source,
      });
      await client.query(
        `UPDATE identity.idempotency_keys
         SET status = 'succeeded', completed_at = now()
         WHERE org_id = $1 AND key_digest = $2`,
        [orgId, key],
      );
      await client.query(
        "SET CONSTRAINTS ALL IMMEDIATE",
      );
    });
  });

  it("rejects deleting a partial state while residuals remain", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-partial-delete-${suffix}`;
      const parent = await insertCase(orgId);
      const child = await insertCase(orgId, parent);
      const customer = await insertCustomer(orgId);
      const lineOne = -Math.floor(Date.now() * 1_000) - 21;
      const lineTwo = lineOne - 1;
      await insertStagingLine(orgId, lineOne);
      await insertStagingLine(orgId, lineTwo);
      const confirmed = await insertCustomerSource(orgId, lineOne);
      const residual = await insertCustomerSource(orgId, lineTwo);
      await insertCaseSource(orgId, parent, confirmed);
      await insertCaseSource(orgId, parent, residual);
      await insertCaseSource(orgId, child, residual);
      await insertOpenCaseSource(orgId, residual, child);
      await insertCaseState({ orgId, caseId: parent });
      await insertCaseState({ orgId, caseId: child });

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

      // Replace the partial state with a pending one; the residual remains.
      await client.query(
        `DELETE FROM identity.review_case_state WHERE org_id = $1 AND case_id = $2`,
        [orgId, parent],
      );
      await insertCaseState({ orgId, caseId: parent });
      await finalizeReservation(orgId, key);

      await expectDeferredFailure(
        "review_partial_from_decisions, review_partial_from_decision_cases, review_partial_from_residuals, review_partial_from_case_state, review_partial_from_guard, review_partial_from_case_sources",
        {
          code: "23514",
          message: expect.stringContaining("without a partial parent state"),
        },
      );
    });
  });

  it("rejects replacing an open state with a closed one while its guard remains", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-guard-close-${suffix}`;
      const caseId = await insertCase(orgId);
      const lineId = -Math.floor(Date.now() * 1_000) - 22;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      await insertCaseSource(orgId, caseId, source);
      await insertCaseState({ orgId, caseId });
      await insertOpenCaseSource(orgId, source, caseId);

      const key = await insertReservation(orgId, "no_merge");
      const decision = await insertDecision({ orgId, caseId, type: "no_merge", key });
      await insertDecisionCase(orgId, decision, caseId);
      await insertDecisionSource({
        orgId,
        decisionId: decision,
        type: "no_merge",
        sourceId: source,
      });
      await finalizeReservation(orgId, key);

      // Flush while the case is still open, so only the later close is deferred.
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      await client.query("SET CONSTRAINTS ALL DEFERRED");

      await client.query(
        `UPDATE identity.review_case_state
         SET status = 'no_merge', effective_decision_id = $3
         WHERE org_id = $1 AND case_id = $2`,
        [orgId, caseId, decision],
      );

      await expectDeferredFailure(
        "review_guard_from_guard, review_guard_from_case_state, review_guard_from_case_sources",
        { code: "23514", message: expect.stringContaining("does not match") },
      );
    });
  });

  it("rejects a residual source outside the parent case", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-residual-extra-${suffix}`;
      const parent = await insertCase(orgId);
      const child = await insertCase(orgId, parent);
      const customer = await insertCustomer(orgId);
      const base = -Math.floor(Date.now() * 1_000) - 23;
      const lines = [base, base - 1, base - 2];
      for (const lineId of lines) await insertStagingLine(orgId, lineId);
      const [sourceOne, sourceTwo, sourceThree] = [
        await insertCustomerSource(orgId, lines[0]!),
        await insertCustomerSource(orgId, lines[1]!),
        await insertCustomerSource(orgId, lines[2]!),
      ];
      await insertCaseSource(orgId, parent, sourceOne);
      await insertCaseSource(orgId, parent, sourceTwo);
      await insertCaseSource(orgId, child, sourceTwo);
      await insertCaseSource(orgId, child, sourceThree);
      await insertOpenCaseSource(orgId, sourceTwo, child);
      await insertOpenCaseSource(orgId, sourceThree, child);
      await insertCaseState({ orgId, caseId: parent });
      await insertCaseState({ orgId, caseId: child });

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
        sourceId: sourceOne,
        target: customer,
      });
      await insertDecisionCase(orgId, decision, parent);
      await insertDecisionCase(orgId, decision, child);
      for (const sourceId of [sourceTwo, sourceThree]) {
        await client.query(
          `INSERT INTO identity.review_decision_residuals
             (org_id, decision_id, source_id, child_case_id)
           VALUES ($1, $2, $3, $4)`,
          [orgId, decision, sourceId, child],
        );
      }
      await client.query(
        `UPDATE identity.review_case_state
         SET status = 'partially_resolved', effective_decision_id = $3
         WHERE org_id = $1 AND case_id = $2`,
        [orgId, parent, decision],
      );
      await finalizeReservation(orgId, key);

      await expectDeferredFailure(
        "review_partial_from_decisions, review_partial_from_decision_cases, review_partial_from_residuals, review_partial_from_case_state, review_partial_from_guard, review_partial_from_case_sources",
        {
          code: "23514",
          message: expect.stringContaining("residual source is not in the parent case"),
        },
      );
    });
  });

  it("rejects a confirmed source outside the parent case", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-confirmed-extra-${suffix}`;
      const parent = await insertCase(orgId);
      const child = await insertCase(orgId, parent);
      const customer = await insertCustomer(orgId);
      const base = -Math.floor(Date.now() * 1_000) - 26;
      const lines = [base, base - 1, base - 2];
      for (const lineId of lines) await insertStagingLine(orgId, lineId);
      const [sourceOne, sourceTwo, sourceThree] = [
        await insertCustomerSource(orgId, lines[0]!),
        await insertCustomerSource(orgId, lines[1]!),
        await insertCustomerSource(orgId, lines[2]!),
      ];
      await insertCaseSource(orgId, parent, sourceOne);
      await insertCaseSource(orgId, parent, sourceTwo);
      await insertCaseSource(orgId, child, sourceTwo);
      await insertOpenCaseSource(orgId, sourceTwo, child);
      await insertCaseState({ orgId, caseId: parent });
      await insertCaseState({ orgId, caseId: child });

      const key = await insertReservation(orgId, "confirm_same");
      const decision = await insertDecision({
        orgId,
        caseId: parent,
        type: "confirm_same",
        key,
        target: customer,
      });
      for (const sourceId of [sourceOne, sourceThree]) {
        await insertDecisionSource({
          orgId,
          decisionId: decision,
          type: "confirm_same",
          sourceId,
          target: customer,
        });
      }
      await insertDecisionCase(orgId, decision, parent);
      await insertDecisionCase(orgId, decision, child);
      await client.query(
        `INSERT INTO identity.review_decision_residuals
           (org_id, decision_id, source_id, child_case_id)
         VALUES ($1, $2, $3, $4)`,
        [orgId, decision, sourceTwo, child],
      );
      await client.query(
        `UPDATE identity.review_case_state
         SET status = 'partially_resolved', effective_decision_id = $3
         WHERE org_id = $1 AND case_id = $2`,
        [orgId, parent, decision],
      );
      await finalizeReservation(orgId, key);

      await expectDeferredFailure(
        "review_partial_from_decisions, review_partial_from_decision_cases, review_partial_from_residuals, review_partial_from_case_state, review_partial_from_guard, review_partial_from_case_sources",
        {
          code: "23514",
          message: expect.stringContaining("confirmed source is not in the parent case"),
        },
      );
    });
  });

  it("rejects a confirm_same header without a target customer", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-null-header-${suffix}`;
      const caseId = await insertCase(orgId);
      const key = await insertReservation(orgId, "confirm_same");

      await expect(
        client.query(
          `INSERT INTO identity.review_decisions
             (org_id, case_id, decision_type, target_customer_id,
              idempotency_key_digest, expected_version, reason,
              decided_by, role_snapshot, auth_checked_at)
           VALUES ($1, $2, 'confirm_same', NULL, $3, 0, 'review test',
                   'user-test', 'admin', now())`,
          [orgId, caseId, key],
        ),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "review_decisions_target_check",
      });
    });
  });

  it("accepts a partial decision whose primary case is the parent", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-partial-primary-ok-${suffix}`;
      const parent = await insertCase(orgId);
      const child = await insertCase(orgId, parent);
      const customer = await insertCustomer(orgId);
      const lineOne = -Math.floor(Date.now() * 1_000) - 27;
      const lineTwo = lineOne - 1;
      await insertStagingLine(orgId, lineOne);
      await insertStagingLine(orgId, lineTwo);
      const confirmed = await insertCustomerSource(orgId, lineOne);
      const residual = await insertCustomerSource(orgId, lineTwo);
      await insertCaseSource(orgId, parent, confirmed);
      await insertCaseSource(orgId, parent, residual);
      await insertCaseSource(orgId, child, residual);
      await insertOpenCaseSource(orgId, residual, child);
      await insertCaseState({ orgId, caseId: parent });
      await insertCaseState({ orgId, caseId: child });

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

      await client.query(
        "SET CONSTRAINTS ALL IMMEDIATE",
      );
    });
  });

  it("rejects a partial decision whose primary case is the child", async () => {
    await withRollback(async () => {
      const orgId = `review-0008-partial-primary-bad-${suffix}`;
      const parent = await insertCase(orgId);
      const child = await insertCase(orgId, parent);
      const customer = await insertCustomer(orgId);
      const lineOne = -Math.floor(Date.now() * 1_000) - 29;
      const lineTwo = lineOne - 1;
      await insertStagingLine(orgId, lineOne);
      await insertStagingLine(orgId, lineTwo);
      const confirmed = await insertCustomerSource(orgId, lineOne);
      const residual = await insertCustomerSource(orgId, lineTwo);
      await insertCaseSource(orgId, parent, confirmed);
      await insertCaseSource(orgId, parent, residual);
      await insertCaseSource(orgId, child, residual);
      await insertOpenCaseSource(orgId, residual, child);
      await insertCaseState({ orgId, caseId: parent });
      await insertCaseState({ orgId, caseId: child });

      const key = await insertReservation(orgId, "confirm_same");
      const decision = await insertDecision({
        orgId,
        caseId: child, // deliberately wrong: the parent is the partial case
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

      await expectDeferredFailure(
        "review_partial_from_decisions, review_partial_from_decision_cases, review_partial_from_residuals, review_partial_from_case_state, review_partial_from_guard, review_partial_from_case_sources",
        {
          code: "23514",
          message: expect.stringContaining("primary case is not its parent"),
        },
      );
    });
  });

  it("scopes open-case guard validation by organization", async () => {
    await withRollback(async () => {
      const orgA = `review-0008-guard-scope-a-${suffix}`;
      const orgB = `review-0008-guard-scope-b-${suffix}`;
      const lineA = -Math.floor(Date.now() * 1_000) - 31;
      const lineB = lineA - 1;
      await insertStagingLine(orgA, lineA);
      await insertStagingLine(orgB, lineB);
      const sourceA = await insertCustomerSource(orgA, lineA);
      const sourceB = await insertCustomerSource(orgB, lineB);
      const caseA = await insertCase(orgA);
      const caseB = await insertCase(orgB);
      await insertCaseSource(orgA, caseA, sourceA);
      await insertCaseState({ orgId: orgA, caseId: caseA });
      await insertOpenCaseSource(orgA, sourceA, caseA);
      // Invalid in org B only: the guard's case has no state row.
      await insertCaseSource(orgB, caseB, sourceB);
      await insertOpenCaseSource(orgB, sourceB, caseB);

      // Org A is valid, so its scoped check ignores org B's invalid data.
      await client.query("SELECT identity.assert_open_case_guard_for_org($1)", [orgA]);

      await expect(
        client.query("SELECT identity.assert_open_case_guard_for_org($1)", [orgB]),
      ).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("does not match"),
      });
    });
  });

  it("routing guard trigger events per organization", async () => {
    await withRollback(async () => {
      const orgA = `review-0008-guard-route-a-${suffix}`;
      const orgB = `review-0008-guard-route-b-${suffix}`;
      const lineA = -Math.floor(Date.now() * 1_000) - 33;
      const lineB = lineA - 1;
      await insertStagingLine(orgA, lineA);
      await insertStagingLine(orgB, lineB);
      const sourceA = await insertCustomerSource(orgA, lineA);
      const sourceB = await insertCustomerSource(orgB, lineB);
      const caseA = await insertCase(orgA);
      const caseB = await insertCase(orgB);
      await insertCaseSource(orgA, caseA, sourceA);
      await insertCaseState({ orgId: orgA, caseId: caseA });
      await insertOpenCaseSource(orgA, sourceA, caseA);
      // Org B starts valid too; it is closed below so only its guard is invalid.
      await insertCaseSource(orgB, caseB, sourceB);
      await insertCaseState({ orgId: orgB, caseId: caseB });
      await insertOpenCaseSource(orgB, sourceB, caseB);

      const keyB = await insertReservation(orgB, "no_merge");
      const decisionB = await insertDecision({
        orgId: orgB,
        caseId: caseB,
        type: "no_merge",
        key: keyB,
      });
      await insertDecisionCase(orgB, decisionB, caseB);
      await insertDecisionSource({
        orgId: orgB,
        decisionId: decisionB,
        type: "no_merge",
        sourceId: sourceB,
      });
      await finalizeReservation(orgB, keyB);

      // A valid operation on org A, then a flush while both cases are open.
      await client.query(
        `UPDATE identity.review_case_state SET version = version + 1
         WHERE org_id = $1 AND case_id = $2`,
        [orgA, caseA],
      );
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      await client.query("SET CONSTRAINTS ALL DEFERRED");

      // Closing org B's case leaves its guard row without an open case.
      await client.query(
        `UPDATE identity.review_case_state
         SET status = 'no_merge', effective_decision_id = $3
         WHERE org_id = $1 AND case_id = $2`,
        [orgB, caseB, decisionB],
      );

      await expectDeferredFailure("review_guard_from_guard", {
        code: "23514",
        message: expect.stringContaining("does not match"),
      });
    });
  });

  it("validates both organizations when a guard row changes tenant", async () => {
    await withRollback(async () => {
      const orgA = `review-0008-guard-move-a-${suffix}`;
      const orgB = `review-0008-guard-move-b-${suffix}`;
      const lineA = -Math.floor(Date.now() * 1_000) - 32;
      const lineB = lineA - 1;
      await insertStagingLine(orgA, lineA);
      await insertStagingLine(orgB, lineB);
      const sourceA = await insertCustomerSource(orgA, lineA);
      const sourceB = await insertCustomerSource(orgB, lineB);
      const caseA = await insertCase(orgA);
      const caseB = await insertCase(orgB);
      await insertCaseSource(orgA, caseA, sourceA);
      await insertCaseSource(orgB, caseB, sourceB);
      await insertCaseState({ orgId: orgA, caseId: caseA });
      await insertCaseState({ orgId: orgB, caseId: caseB });

      // Insert the two valid guards, then check them now so only the later
      // update is deferred.
      await insertOpenCaseSource(orgA, sourceA, caseA);
      await insertOpenCaseSource(orgB, sourceB, caseB);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      await client.query("SET CONSTRAINTS ALL DEFERRED");

      // Free B's key, then move A's guard to B. A is left without a guard.
      await client.query(
        `DELETE FROM identity.review_open_case_sources
         WHERE org_id = $1 AND source_id = $2`,
        [orgB, sourceB],
      );
      await client.query(
        `UPDATE identity.review_open_case_sources
         SET org_id = $2, source_id = $3, case_id = $4
         WHERE org_id = $1 AND source_id = $5`,
        [orgA, orgB, sourceB, caseB, sourceA],
      );

      await expectDeferredFailure("review_guard_from_guard", {
        code: "23514",
        message: expect.stringContaining("no matching guard"),
      });
    });
  });
});
