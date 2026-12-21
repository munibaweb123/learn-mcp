import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTestConnectionString } from "../helpers/local-test-database";

// Integration tests for migration 0006.
//
// Migration 0006 is prepared locally and is NOT applied. The suite stays
// skipped until 0006 is approved and applied to the confirmed Neon test branch.
const connectionString = localTestConnectionString();

describe.skip("0006 identity review decisions against the Neon test branch", () => {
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
      application_name: "learn-mcp-step-07-0006-test",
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

  async function expectRejectedInRollback(
    work: () => Promise<unknown>,
    expected: { code: string; constraint?: string },
  ): Promise<void> {
    await client.query("BEGIN");
    try {
      let caught: unknown;
      try {
        await work();
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject(expected);
    } finally {
      await client.query("ROLLBACK");
    }
  }

  async function expectFailureInSavepoint(
    work: () => Promise<unknown>,
    expected: { code: string; constraint?: string },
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
      [orgId, lineId, `REVIEW-0006-${lineId}`],
    );
  }

  async function insertCustomerSource(
    orgId: string,
    lineId: number,
  ): Promise<string> {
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

  async function insertProductSource(
    orgId: string,
    lineId: number,
    productIndex: number,
  ): Promise<string> {
    const result = await client.query(
      `INSERT INTO identity.identity_sources
         (org_id, entity_type, source_table, source_line_id, source_product_index,
          candidate_key, candidate_key_version, display_values, provenance)
       VALUES ($1, 'product', 'staging.sales_line_products', $2, $3,
               'review:product', 'customer-v1', '{}'::jsonb, '{}'::jsonb)
       RETURNING source_id::text AS source_id`,
      [orgId, lineId, productIndex],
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

  async function insertCustomer(orgId: string): Promise<string> {
    const result = await client.query(
      `INSERT INTO identity.customers (org_id) VALUES ($1)
       RETURNING customer_id::text AS customer_id`,
      [orgId],
    );
    return result.rows[0].customer_id as string;
  }

  async function insertReservation(
    orgId: string,
    operation: string,
  ): Promise<string> {
    const keyDigest = nextDigest();
    await client.query(
      `INSERT INTO identity.idempotency_keys
         (org_id, key_digest, request_hash, operation)
       VALUES ($1, $2, $3, $4)`,
      [orgId, keyDigest, nextDigest(), operation],
    );
    return keyDigest;
  }

  async function finalizeReservation(
    orgId: string,
    keyDigest: string,
    status: "succeeded" | "rejected",
    options: { reason?: string; createdCaseId?: string } = {},
  ): Promise<void> {
    await client.query(
      `UPDATE identity.idempotency_keys
       SET status = $3, reason_code = $4, created_case_id = $5,
           completed_at = now()
       WHERE org_id = $1 AND key_digest = $2`,
      [
        orgId,
        keyDigest,
        status,
        options.reason ?? null,
        options.createdCaseId ?? null,
      ],
    );
  }

  async function insertDecision(input: {
    orgId: string;
    caseId: string;
    type: string;
    keyDigest: string;
    targetCustomerId?: string | null;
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
        input.targetCustomerId ?? null,
        input.keyDigest,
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
    targetCustomerId?: string | null;
    partitionIndex?: number | null;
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
        input.targetCustomerId ?? null,
        input.partitionIndex ?? null,
      ],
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

  it("has composite primary keys", async () => {
    const result = await client.query(
      `SELECT conrelid::regclass::text AS table_name, conname
       FROM pg_constraint
       WHERE conrelid IN (
         'identity.idempotency_keys'::regclass,
         'identity.review_decisions'::regclass,
         'identity.review_decision_sources'::regclass,
         'identity.review_decision_cases'::regclass
       ) AND contype = 'p'
       ORDER BY table_name`,
    );

    expect(result.rows).toEqual([
      { table_name: "identity.idempotency_keys", conname: "idempotency_keys_pkey" },
      {
        table_name: "identity.review_decision_cases",
        conname: "review_decision_cases_pkey",
      },
      {
        table_name: "identity.review_decision_sources",
        conname: "review_decision_sources_pkey",
      },
      { table_name: "identity.review_decisions", conname: "review_decisions_pkey" },
    ]);
  });

  it("accepts an in-progress reservation and a successful finalization", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-ok-${suffix}`;
      const key = await insertReservation(orgId, "confirm_same");
      await finalizeReservation(orgId, key, "succeeded");

      const result = await client.query(
        `SELECT status, completed_at IS NOT NULL AS completed
         FROM identity.idempotency_keys WHERE org_id = $1 AND key_digest = $2`,
        [orgId, key],
      );
      expect(result.rows[0]).toEqual({ status: "succeeded", completed: true });
    });
  });

  it("accepts a rejected finalization", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-rejected-${suffix}`;
      const key = await insertReservation(orgId, "no_merge");
      await finalizeReservation(orgId, key, "rejected", { reason: "TEST_REJECTED" });

      const result = await client.query(
        `SELECT status, reason_code FROM identity.idempotency_keys
         WHERE org_id = $1 AND key_digest = $2`,
        [orgId, key],
      );
      expect(result.rows[0]).toEqual({
        status: "rejected",
        reason_code: "TEST_REJECTED",
      });
    });
  });

  it("rejects invalid idempotency states", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-states-${suffix}`;
      const caseId = await insertCase(orgId);

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.idempotency_keys
               (org_id, key_digest, request_hash, operation, completed_at)
             VALUES ($1, $2, $3, 'confirm_same', now())`,
            [orgId, nextDigest(), nextDigest()],
          ),
        { code: "23514", constraint: "idempotency_keys_state_check" },
      );

      // Direct final inserts pass the CHECK shape far enough to reach the
      // lifecycle trigger first, so only the SQLSTATE is guaranteed here.
      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.idempotency_keys
               (org_id, key_digest, request_hash, operation, status)
             VALUES ($1, $2, $3, 'confirm_same', 'succeeded')`,
            [orgId, nextDigest(), nextDigest()],
          ),
        { code: "23514" },
      );

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.idempotency_keys
               (org_id, key_digest, request_hash, operation, status, completed_at)
             VALUES ($1, $2, $3, 'case_create', 'succeeded', now())`,
            [orgId, nextDigest(), nextDigest()],
          ),
        { code: "23514" },
      );

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.idempotency_keys
               (org_id, key_digest, request_hash, operation, status,
                reason_code, created_case_id, completed_at)
             VALUES ($1, $2, $3, 'confirm_same', 'rejected',
                     'TEST', $4, now())`,
            [orgId, nextDigest(), nextDigest(), caseId],
          ),
        { code: "23514" },
      );
    });
  });

  it("rejects mutating or deleting a final reservation", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-immutable-${suffix}`;
      const key = await insertReservation(orgId, "confirm_same");
      await finalizeReservation(orgId, key, "succeeded");

      await expectFailureInSavepoint(
        () =>
          client.query(
            `UPDATE identity.idempotency_keys SET reason_code = 'LATE'
             WHERE org_id = $1 AND key_digest = $2`,
            [orgId, key],
          ),
        { code: "23514" },
      );

      await expectFailureInSavepoint(
        () =>
          client.query(
            `DELETE FROM identity.idempotency_keys
             WHERE org_id = $1 AND key_digest = $2`,
            [orgId, key],
          ),
        { code: "23514" },
      );
    });
  });

  it("rejects a decision type that differs from the reservation operation", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-type-${suffix}`;
      const caseId = await insertCase(orgId);
      const key = await insertReservation(orgId, "confirm_same");
      await finalizeReservation(orgId, key, "succeeded");

      await expect(
        insertDecision({
          orgId,
          caseId,
          type: "confirm_distinct",
          keyDigest: key,
        }),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "review_decisions_idempotency_fk",
      });
    });
  });

  it("enforces the target rules per decision type", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-targets-${suffix}`;
      const caseId = await insertCase(orgId);
      const customerId = await insertCustomer(orgId);

      const sameKey = await insertReservation(orgId, "confirm_same");
      await finalizeReservation(orgId, sameKey, "succeeded");
      await expectFailureInSavepoint(
        () =>
          insertDecision({
            orgId,
            caseId,
            type: "confirm_same",
            keyDigest: sameKey,
          }),
        { code: "23514", constraint: "review_decisions_target_check" },
      );

      const distinctKey = await insertReservation(orgId, "confirm_distinct");
      await finalizeReservation(orgId, distinctKey, "succeeded");
      await expectFailureInSavepoint(
        () =>
          insertDecision({
            orgId,
            caseId,
            type: "confirm_distinct",
            keyDigest: distinctKey,
            targetCustomerId: customerId,
          }),
        { code: "23514", constraint: "review_decisions_target_check" },
      );

      const correctionKey = await insertReservation(
        orgId,
        "correct_assignments",
      );
      await finalizeReservation(orgId, correctionKey, "succeeded");
      await expectFailureInSavepoint(
        () =>
          insertDecision({
            orgId,
            caseId,
            type: "correct_assignments",
            keyDigest: correctionKey,
          }),
        {
          code: "23514",
          constraint: "review_decisions_correction_supersedes_check",
        },
      );
    });
  });

  it("records correction targets and explicit NULL detaches", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-correction-${suffix}`;
      const caseId = await insertCase(orgId);
      const customerId = await insertCustomer(orgId);
      const lineOne = -Math.floor(Date.now() * 1_000) - 1;
      const lineTwo = lineOne - 1;
      await insertStagingLine(orgId, lineOne);
      await insertStagingLine(orgId, lineTwo);
      const sourceOne = await insertCustomerSource(orgId, lineOne);
      const sourceTwo = await insertCustomerSource(orgId, lineTwo);

      const firstKey = await insertReservation(orgId, "confirm_same");
      const first = await insertDecision({
        orgId,
        caseId,
        type: "confirm_same",
        keyDigest: firstKey,
        targetCustomerId: customerId,
      });
      await insertDecisionSource({
        orgId,
        decisionId: first,
        type: "confirm_same",
        sourceId: sourceOne,
        targetCustomerId: customerId,
      });
      await insertDecisionSource({
        orgId,
        decisionId: first,
        type: "confirm_same",
        sourceId: sourceTwo,
        targetCustomerId: customerId,
      });
      await insertDecisionCase(orgId, first, caseId);
      await finalizeReservation(orgId, firstKey, "succeeded");

      const correctionKey = await insertReservation(
        orgId,
        "correct_assignments",
      );
      const correction = await insertDecision({
        orgId,
        caseId,
        type: "correct_assignments",
        keyDigest: correctionKey,
        supersedes: first,
      });
      await insertDecisionSource({
        orgId,
        decisionId: correction,
        type: "correct_assignments",
        sourceId: sourceOne,
      });
      await insertDecisionSource({
        orgId,
        decisionId: correction,
        type: "correct_assignments",
        sourceId: sourceTwo,
        targetCustomerId: customerId,
      });
      await insertDecisionCase(orgId, correction, caseId);
      await finalizeReservation(orgId, correctionKey, "succeeded");

      const result = await client.query(
        `SELECT source_id::text AS source_id, target_customer_id::text AS target
         FROM identity.review_decision_sources
         WHERE org_id = $1 AND decision_id = $2
         ORDER BY source_id`,
        [orgId, correction],
      );
      expect(result.rows).toEqual([
        { source_id: sourceOne, target: null },
        { source_id: sourceTwo, target: customerId },
      ]);
    });
  });

  it("rejects cross-tenant decision sources and cases", async () => {
    await withRollback(async () => {
      const orgA = `review-0006-tenant-a-${suffix}`;
      const orgB = `review-0006-tenant-b-${suffix}`;
      const lineB = -Math.floor(Date.now() * 1_000) - 10;
      await insertStagingLine(orgB, lineB);
      const sourceB = await insertCustomerSource(orgB, lineB);
      const caseA = await insertCase(orgA);
      const caseB = await insertCase(orgB);
      const key = await insertReservation(orgA, "no_merge");
      const decision = await insertDecision({
        orgId: orgA,
        caseId: caseA,
        type: "no_merge",
        keyDigest: key,
      });

      await expectFailureInSavepoint(
        () =>
          insertDecisionSource({
            orgId: orgA,
            decisionId: decision,
            type: "no_merge",
            sourceId: sourceB,
          }),
        { code: "23503", constraint: "review_decision_sources_customer_source_fk" },
      );

      await expectFailureInSavepoint(
        () => insertDecisionCase(orgA, decision, caseB),
        { code: "23503", constraint: "review_decision_cases_case_fk" },
      );
      await finalizeReservation(orgA, key, "succeeded");
    });
  });

  it("rejects updates and deletes of decision history", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-history-${suffix}`;
      const caseId = await insertCase(orgId);
      const key = await insertReservation(orgId, "no_merge");
      await finalizeReservation(orgId, key, "succeeded");
      const decision = await insertDecision({
        orgId,
        caseId,
        type: "no_merge",
        keyDigest: key,
      });

      await expectFailureInSavepoint(
        () =>
          client.query(
            `UPDATE identity.review_decisions SET reason = 'changed'
             WHERE org_id = $1 AND decision_id = $2`,
            [orgId, decision],
          ),
        { code: "23514" },
      );

      await expectFailureInSavepoint(
        () =>
          client.query(
            `DELETE FROM identity.review_decisions
             WHERE org_id = $1 AND decision_id = $2`,
            [orgId, decision],
          ),
        { code: "23514" },
      );
    });
  });

  it("rejects inserting a reservation already in a final state", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-direct-final-${suffix}`;

      // Both shapes satisfy the state CHECK, so only the trigger can reject them.
      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.idempotency_keys
               (org_id, key_digest, request_hash, operation, status, completed_at)
             VALUES ($1, $2, $3, 'confirm_same', 'succeeded', now())`,
            [orgId, nextDigest(), nextDigest()],
          ),
        { code: "23514" },
      );

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.idempotency_keys
               (org_id, key_digest, request_hash, operation, status,
                reason_code, completed_at)
             VALUES ($1, $2, $3, 'confirm_same', 'rejected', 'TEST', now())`,
            [orgId, nextDigest(), nextDigest()],
          ),
        { code: "23514" },
      );
    });
  });

  it("rejects updates and deletes of decision source rows", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-source-history-${suffix}`;
      const caseId = await insertCase(orgId);
      const customerA = await insertCustomer(orgId);
      const customerB = await insertCustomer(orgId);
      const lineId = -Math.floor(Date.now() * 1_000) - 20;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const key = await insertReservation(orgId, "confirm_same");
      const decision = await insertDecision({
        orgId,
        caseId,
        type: "confirm_same",
        keyDigest: key,
        targetCustomerId: customerA,
      });
      await insertDecisionSource({
        orgId,
        decisionId: decision,
        type: "confirm_same",
        sourceId: source,
        targetCustomerId: customerA,
      });
      await finalizeReservation(orgId, key, "succeeded");

      // Changing to another valid customer passes every payload rule, so only
      // the append-only trigger can reject it.
      await expectFailureInSavepoint(
        () =>
          client.query(
            `UPDATE identity.review_decision_sources
             SET target_customer_id = $3
             WHERE org_id = $1 AND decision_id = $2`,
            [orgId, decision, customerB],
          ),
        { code: "23514" },
      );

      await expectFailureInSavepoint(
        () =>
          client.query(
            `DELETE FROM identity.review_decision_sources
             WHERE org_id = $1 AND decision_id = $2`,
            [orgId, decision],
          ),
        { code: "23514" },
      );
    });
  });

  it("rejects updates and deletes of decision case rows", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-case-history-${suffix}`;
      const caseOne = await insertCase(orgId);
      const caseTwo = await insertCase(orgId);
      const key = await insertReservation(orgId, "no_merge");
      const decision = await insertDecision({
        orgId,
        caseId: caseOne,
        type: "no_merge",
        keyDigest: key,
      });
      await insertDecisionCase(orgId, decision, caseOne);
      await finalizeReservation(orgId, key, "succeeded");

      await expectFailureInSavepoint(
        () =>
          client.query(
            `UPDATE identity.review_decision_cases SET case_id = $3
             WHERE org_id = $1 AND decision_id = $2`,
            [orgId, decision, caseTwo],
          ),
        { code: "23514" },
      );

      await expectFailureInSavepoint(
        () =>
          client.query(
            `DELETE FROM identity.review_decision_cases
             WHERE org_id = $1 AND decision_id = $2`,
            [orgId, decision],
          ),
        { code: "23514" },
      );
    });
  });

  it("accepts a customer source on a decision source", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-customer-source-${suffix}`;
      const caseId = await insertCase(orgId);
      const customerId = await insertCustomer(orgId);
      const lineId = -Math.floor(Date.now() * 1_000) - 30;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const key = await insertReservation(orgId, "confirm_same");
      const decision = await insertDecision({
        orgId,
        caseId,
        type: "confirm_same",
        keyDigest: key,
        targetCustomerId: customerId,
      });

      await insertDecisionSource({
        orgId,
        decisionId: decision,
        type: "confirm_same",
        sourceId: source,
        targetCustomerId: customerId,
      });
      await finalizeReservation(orgId, key, "succeeded");

      const result = await client.query(
        `SELECT entity_type, target_customer_id::text AS target
         FROM identity.review_decision_sources
         WHERE org_id = $1 AND decision_id = $2 AND source_id = $3`,
        [orgId, decision, source],
      );
      expect(result.rows[0]).toEqual({
        entity_type: "customer",
        target: customerId,
      });
    });
  });

  it("rejects a product source on a decision source", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-product-source-${suffix}`;
      const caseId = await insertCase(orgId);
      const customerId = await insertCustomer(orgId);
      const lineId = -Math.floor(Date.now() * 1_000) - 31;
      await insertStagingLine(orgId, lineId);
      await client.query(
        `INSERT INTO staging.sales_line_products
           (org_id, line_id, product_index, product_name, product_category)
         VALUES ($1, $2, 1, 'Review Product', 'Review Category')`,
        [orgId, lineId],
      );
      const productSource = await insertProductSource(orgId, lineId, 1);
      const key = await insertReservation(orgId, "confirm_same");
      const decision = await insertDecision({
        orgId,
        caseId,
        type: "confirm_same",
        keyDigest: key,
        targetCustomerId: customerId,
      });

      await expectFailureInSavepoint(
        () =>
          insertDecisionSource({
            orgId,
            decisionId: decision,
            type: "confirm_same",
            sourceId: productSource,
            targetCustomerId: customerId,
          }),
        { code: "23503", constraint: "review_decision_sources_customer_source_fk" },
      );
      await finalizeReservation(orgId, key, "succeeded");
    });
  });

  it("rejects a missing source on a decision source", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-missing-source-${suffix}`;
      const caseId = await insertCase(orgId);
      const customerId = await insertCustomer(orgId);
      const key = await insertReservation(orgId, "confirm_same");
      const decision = await insertDecision({
        orgId,
        caseId,
        type: "confirm_same",
        keyDigest: key,
        targetCustomerId: customerId,
      });

      await expectFailureInSavepoint(
        () =>
          insertDecisionSource({
            orgId,
            decisionId: decision,
            type: "confirm_same",
            sourceId: "-1",
            targetCustomerId: customerId,
          }),
        { code: "23503", constraint: "review_decision_sources_customer_source_fk" },
      );
      await finalizeReservation(orgId, key, "succeeded");
    });
  });

  it("rejects a NULL or invalid decision source entity type", async () => {
    await withRollback(async () => {
      const orgId = `review-0006-entity-type-${suffix}`;
      const caseId = await insertCase(orgId);
      const customerId = await insertCustomer(orgId);
      const lineId = -Math.floor(Date.now() * 1_000) - 32;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      const key = await insertReservation(orgId, "confirm_same");
      const decision = await insertDecision({
        orgId,
        caseId,
        type: "confirm_same",
        keyDigest: key,
        targetCustomerId: customerId,
      });

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.review_decision_sources
               (org_id, decision_id, decision_type, source_id,
                entity_type, target_customer_id)
             VALUES ($1, $2, 'confirm_same', $3, NULL, $4)`,
            [orgId, decision, source, customerId],
          ),
        { code: "23502" },
      );

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.review_decision_sources
               (org_id, decision_id, decision_type, source_id,
                entity_type, target_customer_id)
             VALUES ($1, $2, 'confirm_same', $3, 'product', $4)`,
            [orgId, decision, source, customerId],
          ),
        {
          code: "23514",
          constraint: "review_decision_sources_entity_type_check",
        },
      );
      await finalizeReservation(orgId, key, "succeeded");
    });
  });

  it("has the parent and decision-source customer keys with exact columns", async () => {
    const parent = await client.query(
      `SELECT
         c.conrelid::regclass::text AS table_name,
         c.contype,
         (SELECT array_agg(a.attname::text ORDER BY k.ord)
            FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a
              ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS columns
       FROM pg_constraint c
       WHERE c.conrelid = 'identity.identity_sources'::regclass
         AND c.conname = 'identity_sources_org_source_entity_key'`,
    );
    expect(parent.rows).toEqual([
      {
        table_name: "identity.identity_sources",
        contype: "u",
        columns: ["org_id", "source_id", "entity_type"],
      },
    ]);

    const child = await client.query(
      `SELECT
         c.confrelid::regclass::text AS referenced_table,
         (SELECT array_agg(a.attname::text ORDER BY k.ord)
            FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a
              ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS child_columns,
         (SELECT array_agg(a.attname::text ORDER BY k.ord)
            FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a
              ON a.attrelid = c.confrelid AND a.attnum = k.attnum) AS parent_columns
       FROM pg_constraint c
       WHERE c.conrelid = 'identity.review_decision_sources'::regclass
         AND c.conname = 'review_decision_sources_customer_source_fk'`,
    );
    expect(child.rows[0]).toEqual({
      referenced_table: "identity.identity_sources",
      child_columns: ["org_id", "source_id", "entity_type"],
      parent_columns: ["org_id", "source_id", "entity_type"],
    });
  });

  it("removed the old decision source foreign key", async () => {
    const result = await client.query(
      `SELECT count(*)::int AS n FROM pg_constraint
       WHERE conrelid = 'identity.review_decision_sources'::regclass
         AND conname = 'review_decision_sources_source_fk'`,
    );
    expect(result.rows[0].n).toBe(0);
  });
});
