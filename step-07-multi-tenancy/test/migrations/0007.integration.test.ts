import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTestConnectionString } from "../helpers/local-test-database";

// Integration tests for migration 0007.
//
// Migration 0007 is prepared locally and is NOT applied. The suite stays
// skipped until 0007 (and the migrations before it) are approved and applied
// to the confirmed Neon test branch.
const connectionString = localTestConnectionString();

describe.skip("0007 identity review projections against the Neon test branch", () => {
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
      application_name: "learn-mcp-step-07-0007-test",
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
      [orgId, lineId, `REVIEW-0007-${lineId}`],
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

  async function insertReservation(orgId: string, operation: string): Promise<string> {
    const keyDigest = nextDigest();
    await client.query(
      `INSERT INTO identity.idempotency_keys
         (org_id, key_digest, request_hash, operation)
       VALUES ($1, $2, $3, $4)`,
      [orgId, keyDigest, nextDigest(), operation],
    );
    return keyDigest;
  }

  async function finalizeReservation(orgId: string, keyDigest: string): Promise<void> {
    await client.query(
      `UPDATE identity.idempotency_keys
       SET status = 'succeeded', completed_at = now()
       WHERE org_id = $1 AND key_digest = $2`,
      [orgId, keyDigest],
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
    effectiveDecisionId?: string | null;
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
        input.effectiveDecisionId ?? null,
        input.version ?? 0,
      ],
    );
  }

  /** A valid customer source with a matching decision-source assignment. */
  async function setupResolvedSource(orgId: string): Promise<{
    caseId: string;
    customerId: string;
    sourceId: string;
    decisionId: string;
  }> {
    const caseId = await insertCase(orgId);
    const customerId = await insertCustomer(orgId);
    const lineId = -Math.floor(Date.now() * 1_000) - Math.floor(Math.random() * 1_000);
    await insertStagingLine(orgId, lineId);
    const sourceId = await insertCustomerSource(orgId, lineId);
    const key = await insertReservation(orgId, "confirm_same");
    const decisionId = await insertDecision({
      orgId,
      caseId,
      type: "confirm_same",
      keyDigest: key,
      targetCustomerId: customerId,
    });
    await insertDecisionSource({
      orgId,
      decisionId,
      type: "confirm_same",
      sourceId,
      targetCustomerId: customerId,
    });
    await finalizeReservation(orgId, key);
    return { caseId, customerId, sourceId, decisionId };
  }

  it("creates the five projection tables", async () => {
    const result = await client.query(
      `SELECT
         to_regclass('identity.review_case_state') AS case_state,
         to_regclass('identity.review_case_events') AS case_events,
         to_regclass('identity.customer_resolutions') AS resolutions,
         to_regclass('identity.review_open_case_sources') AS open_case_sources,
         to_regclass('identity.review_decision_residuals') AS residuals`,
    );
    expect(result.rows[0]).toEqual({
      case_state: "identity.review_case_state",
      case_events: "identity.review_case_events",
      resolutions: "identity.customer_resolutions",
      open_case_sources: "identity.review_open_case_sources",
      residuals: "identity.review_decision_residuals",
    });
  });

  it("has composite primary keys on all five tables", async () => {
    const result = await client.query(
      `SELECT conrelid::regclass::text AS table_name, conname
       FROM pg_constraint
       WHERE conrelid IN (
         'identity.review_case_state'::regclass,
         'identity.review_case_events'::regclass,
         'identity.customer_resolutions'::regclass,
         'identity.review_open_case_sources'::regclass,
         'identity.review_decision_residuals'::regclass
       ) AND contype = 'p'
       ORDER BY table_name`,
    );
    expect(result.rows).toEqual([
      { table_name: "identity.customer_resolutions", conname: "customer_resolutions_pkey" },
      { table_name: "identity.review_case_events", conname: "review_case_events_pkey" },
      { table_name: "identity.review_case_state", conname: "review_case_state_pkey" },
      { table_name: "identity.review_decision_residuals", conname: "review_decision_residuals_pkey" },
      { table_name: "identity.review_open_case_sources", conname: "review_open_case_sources_pkey" },
    ]);
  });

  it("rejects NULL in required columns", async () => {
    await expectRejectedInRollback(
      () =>
        client.query(
          `INSERT INTO identity.review_case_state (org_id, case_id) VALUES (NULL, 1)`,
        ),
      { code: "23502" },
    );
    await expectRejectedInRollback(
      () =>
        client.query(
          `INSERT INTO identity.review_case_events (org_id, case_id, event_type, actor_user_id)
           VALUES ('review-null-org', 1, 'noted', NULL)`,
        ),
      { code: "23502" },
    );
    await expectRejectedInRollback(
      () =>
        client.query(
          `INSERT INTO identity.customer_resolutions
             (org_id, source_id, customer_id, decision_id)
           VALUES ('review-null-org', NULL, 1, 1)`,
        ),
      { code: "23502" },
    );
  });

  it("rejects an invalid case status and a negative version", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-state-${suffix}`;
      const caseId = await insertCase(orgId);

      await expectFailureInSavepoint(
        () => insertCaseState({ orgId, caseId, status: "superseded" }),
        // An unknown status with a NULL effective decision violates both the
        // status and the effective CHECK constraints, and PostgreSQL does not
        // guarantee which violated CHECK is reported. Assert only the SQLSTATE.
        { code: "23514" },
      );
      await expectFailureInSavepoint(
        () => insertCaseState({ orgId, caseId, version: -1 }),
        { code: "23514", constraint: "review_case_state_version_check" },
      );
    });
  });

  it("accepts a pending initial state and rejects invalid effective combinations", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-initial-${suffix}`;
      const caseId = await insertCase(orgId);
      await insertCaseState({ orgId, caseId });

      const result = await client.query(
        `SELECT status, effective_decision_id, version
         FROM identity.review_case_state WHERE org_id = $1 AND case_id = $2`,
        [orgId, caseId],
      );
      expect(result.rows[0]).toEqual({
        status: "pending",
        effective_decision_id: null,
        version: 0,
      });

      await expectFailureInSavepoint(
        () =>
          client.query(
            `UPDATE identity.review_case_state
             SET effective_decision_id = 1 WHERE org_id = $1 AND case_id = $2`,
            [orgId, caseId],
          ),
        { code: "23514", constraint: "review_case_state_effective_check" },
      );
      await expectFailureInSavepoint(
        () =>
          client.query(
            `UPDATE identity.review_case_state
             SET status = 'confirmed' WHERE org_id = $1 AND case_id = $2`,
            [orgId, caseId],
          ),
        { code: "23514", constraint: "review_case_state_effective_check" },
      );
    });
  });

  it("requires the effective decision to belong to the same case", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-effective-${suffix}`;
      const caseA = await insertCase(orgId);
      const caseB = await insertCase(orgId);
      const key = await insertReservation(orgId, "no_merge");
      const decision = await insertDecision({
        orgId,
        caseId: caseA,
        type: "no_merge",
        keyDigest: key,
      });
      await client.query(
        `INSERT INTO identity.review_decision_cases (org_id, decision_id, case_id)
         VALUES ($1, $2, $3)`,
        [orgId, decision, caseA],
      );
      await finalizeReservation(orgId, key);

      await expectFailureInSavepoint(
        () =>
          insertCaseState({
            orgId,
            caseId: caseB,
            status: "no_merge",
            effectiveDecisionId: decision,
          }),
        { code: "23503", constraint: "review_case_state_effective_fk" },
      );
    });
  });

  it("accepts a valid customer resolution", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-resolution-ok-${suffix}`;
      const { customerId, sourceId, decisionId } = await setupResolvedSource(orgId);

      await client.query(
        `INSERT INTO identity.customer_resolutions
           (org_id, source_id, customer_id, decision_id)
         VALUES ($1, $2, $3, $4)`,
        [orgId, sourceId, customerId, decisionId],
      );

      const result = await client.query(
        `SELECT entity_type, customer_status, customer_id::text AS customer_id
         FROM identity.customer_resolutions
         WHERE org_id = $1 AND source_id = $2`,
        [orgId, sourceId],
      );
      expect(result.rows[0]).toEqual({
        entity_type: "customer",
        customer_status: "active",
        customer_id: customerId,
      });

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.customer_resolutions
               (org_id, source_id, customer_id, decision_id)
             VALUES ($1, $2, $3, $4)`,
            [orgId, sourceId, customerId, decisionId],
          ),
        { code: "23505" },
      );
    });
  });

  it("rejects a product source resolution", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-resolution-product-${suffix}`;
      const { customerId, decisionId } = await setupResolvedSource(orgId);
      const lineId = -Math.floor(Date.now() * 1_000) - 10;
      await insertStagingLine(orgId, lineId);
      await client.query(
        `INSERT INTO staging.sales_line_products
           (org_id, line_id, product_index, product_name, product_category)
         VALUES ($1, $2, 1, 'Review Product', 'Review Category')`,
        [orgId, lineId],
      );
      const productSource = await insertProductSource(orgId, lineId, 1);

      await expect(
        client.query(
          `INSERT INTO identity.customer_resolutions
             (org_id, source_id, customer_id, decision_id)
           VALUES ($1, $2, $3, $4)`,
          [orgId, productSource, customerId, decisionId],
        ),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "customer_resolutions_source_fk",
      });
    });
  });

  it("rejects missing and cross-tenant resolution sources", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-resolution-source-${suffix}`;
      const otherOrg = `review-0007-resolution-other-${suffix}`;
      const { customerId, decisionId } = await setupResolvedSource(orgId);
      const otherLine = -Math.floor(Date.now() * 1_000) - 20;
      await insertStagingLine(otherOrg, otherLine);
      const otherSource = await insertCustomerSource(otherOrg, otherLine);

      for (const sourceId of ["-1", otherSource]) {
        await expectFailureInSavepoint(
          () =>
            client.query(
              `INSERT INTO identity.customer_resolutions
                 (org_id, source_id, customer_id, decision_id)
               VALUES ($1, $2, $3, $4)`,
              [orgId, sourceId, customerId, decisionId],
            ),
          { code: "23503" },
        );
      }
    });
  });

  it("rejects NULL and invalid resolution entity types", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-resolution-type-${suffix}`;
      const { customerId, sourceId, decisionId } = await setupResolvedSource(orgId);

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.customer_resolutions
               (org_id, source_id, customer_id, entity_type, decision_id)
             VALUES ($1, $2, $3, NULL, $4)`,
            [orgId, sourceId, customerId, decisionId],
          ),
        { code: "23502" },
      );
      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.customer_resolutions
               (org_id, source_id, customer_id, entity_type, decision_id)
             VALUES ($1, $2, $3, 'product', $4)`,
            [orgId, sourceId, customerId, decisionId],
          ),
        { code: "23514", constraint: "customer_resolutions_entity_type_check" },
      );
    });
  });

  it("rejects a resolution for a retired customer", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-retired-${suffix}`;
      const caseId = await insertCase(orgId);
      const customerId = await insertCustomer(orgId);
      await client.query(
        `UPDATE identity.customers SET status = 'retired'
         WHERE org_id = $1 AND customer_id = $2`,
        [orgId, customerId],
      );
      const lineId = -Math.floor(Date.now() * 1_000) - 30;
      await insertStagingLine(orgId, lineId);
      const sourceId = await insertCustomerSource(orgId, lineId);
      const key = await insertReservation(orgId, "confirm_same");
      const decisionId = await insertDecision({
        orgId,
        caseId,
        type: "confirm_same",
        keyDigest: key,
        targetCustomerId: customerId,
      });
      await insertDecisionSource({
        orgId,
        decisionId,
        type: "confirm_same",
        sourceId,
        targetCustomerId: customerId,
      });
      await finalizeReservation(orgId, key);

      await client.query(
        "SET CONSTRAINTS identity.customer_resolutions_active_customer_fk IMMEDIATE",
      );
      await expect(
        client.query(
          `INSERT INTO identity.customer_resolutions
             (org_id, source_id, customer_id, decision_id)
           VALUES ($1, $2, $3, $4)`,
          [orgId, sourceId, customerId, decisionId],
        ),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "customer_resolutions_active_customer_fk",
      });
    });
  });

  it("rejects a resolution whose provenance target differs", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-provenance-${suffix}`;
      const { sourceId, decisionId } = await setupResolvedSource(orgId);
      const otherCustomer = await insertCustomer(orgId);

      await expect(
        client.query(
          `INSERT INTO identity.customer_resolutions
             (org_id, source_id, customer_id, decision_id)
           VALUES ($1, $2, $3, $4)`,
          [orgId, sourceId, otherCustomer, decisionId],
        ),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "customer_resolutions_evidence_fk",
      });
    });
  });

  it("represents detachment as deletion, never a NULL customer", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-detach-${suffix}`;
      const { customerId, sourceId, decisionId } = await setupResolvedSource(orgId);
      await client.query(
        `INSERT INTO identity.customer_resolutions
           (org_id, source_id, customer_id, decision_id)
         VALUES ($1, $2, $3, $4)`,
        [orgId, sourceId, customerId, decisionId],
      );
      await client.query(
        `DELETE FROM identity.customer_resolutions
         WHERE org_id = $1 AND source_id = $2`,
        [orgId, sourceId],
      );
      const result = await client.query(
        `SELECT count(*)::int AS n FROM identity.customer_resolutions
         WHERE org_id = $1 AND source_id = $2`,
        [orgId, sourceId],
      );
      expect(result.rows[0].n).toBe(0);

      const customer = await client.query(
        `SELECT status FROM identity.customers
         WHERE org_id = $1 AND customer_id = $2`,
        [orgId, customerId],
      );
      expect(customer.rows[0].status).toBe("active");

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.customer_resolutions
               (org_id, source_id, customer_id, decision_id)
             VALUES ($1, $2, NULL, $3)`,
            [orgId, sourceId, decisionId],
          ),
        { code: "23502" },
      );
    });
  });

  it("open-case guard rejects the same source in two cases", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-guard-${suffix}`;
      const caseWithSource = await insertCase(orgId);
      const caseWithoutSource = await insertCase(orgId);
      const lineId = -Math.floor(Date.now() * 1_000) - 40;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      await insertCaseSource(orgId, caseWithSource, source);

      await insertOpenCaseSource(orgId, source, caseWithSource);

      await expectFailureInSavepoint(
        () => insertOpenCaseSource(orgId, source, caseWithoutSource),
        { code: "23505" },
      );
    });
  });

  it("open-case guard rejects a case that does not contain the source", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-guard-missing-${suffix}`;
      const caseId = await insertCase(orgId);
      const lineId = -Math.floor(Date.now() * 1_000) - 41;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);

      await expect(
        insertOpenCaseSource(orgId, source, caseId),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "review_open_case_sources_case_source_fk",
      });
    });
  });

  it("open-case guard rejects cross-tenant references", async () => {
    await withRollback(async () => {
      const orgA = `review-0007-guard-a-${suffix}`;
      const orgB = `review-0007-guard-b-${suffix}`;
      const lineA = -Math.floor(Date.now() * 1_000) - 42;
      const lineB = lineA - 1;
      await insertStagingLine(orgA, lineA);
      await insertStagingLine(orgB, lineB);
      const sourceA = await insertCustomerSource(orgA, lineA);
      const caseB = await insertCase(orgB);

      await expect(
        insertOpenCaseSource(orgA, sourceA, caseB),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "review_open_case_sources_case_source_fk",
      });
    });
  });

  it("residuals require an existing decision and matching child source", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-residual-${suffix}`;
      const parent = await insertCase(orgId);
      const child = await insertCase(orgId, parent);
      const lineId = -Math.floor(Date.now() * 1_000) - 50;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      await insertCaseSource(orgId, child, source);
      const key = await insertReservation(orgId, "confirm_same");
      await finalizeReservation(orgId, key);
      const decision = await insertDecision({
        orgId,
        caseId: parent,
        type: "confirm_same",
        keyDigest: key,
        targetCustomerId: await insertCustomer(orgId),
      });

      await client.query(
        `INSERT INTO identity.review_decision_residuals
           (org_id, decision_id, source_id, child_case_id)
         VALUES ($1, $2, $3, $4)`,
        [orgId, decision, source, child],
      );

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.review_decision_residuals
               (org_id, decision_id, source_id, child_case_id)
             VALUES ($1, -1, $2, $3)`,
            [orgId, source, child],
          ),
        { code: "23503", constraint: "review_decision_residuals_decision_fk" },
      );

      const emptyChild = await insertCase(orgId, parent);
      // A fresh source keeps (org_id, decision_id, source_id) unique, so the
      // primary key cannot mask the child-source foreign key under test. The
      // empty child case does not contain this source.
      const freshLineId = -Math.floor(Date.now() * 1_000) - 52;
      await insertStagingLine(orgId, freshLineId);
      const freshSource = await insertCustomerSource(orgId, freshLineId);
      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.review_decision_residuals
               (org_id, decision_id, source_id, child_case_id)
             VALUES ($1, $2, $3, $4)`,
            [orgId, decision, freshSource, emptyChild],
          ),
        {
          code: "23503",
          constraint: "review_decision_residuals_child_source_fk",
        },
      );

      const orgB = `review-0007-residual-b-${suffix}`;
      const lineB = -Math.floor(Date.now() * 1_000) - 51;
      await insertStagingLine(orgB, lineB);
      const sourceB = await insertCustomerSource(orgB, lineB);
      const childB = await insertCase(orgB);
      await insertCaseSource(orgB, childB, sourceB);
      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.review_decision_residuals
               (org_id, decision_id, source_id, child_case_id)
             VALUES ($1, $2, $3, $4)`,
            [orgId, decision, sourceB, childB],
          ),
        {
          code: "23503",
          constraint: "review_decision_residuals_child_source_fk",
        },
      );
    });
  });

  it("accepts the allowed event types and rejects an invalid one", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-events-${suffix}`;
      const caseId = await insertCase(orgId);

      for (const eventType of ["claimed", "released", "deferred", "reopened", "noted"]) {
        await client.query(
          `INSERT INTO identity.review_case_events
             (org_id, case_id, event_type, actor_user_id)
           VALUES ($1, $2, $3, 'user-test')`,
          [orgId, caseId, eventType],
        );
      }

      await expectFailureInSavepoint(
        () =>
          client.query(
            `INSERT INTO identity.review_case_events
               (org_id, case_id, event_type, actor_user_id)
             VALUES ($1, $2, 'unknown', 'user-test')`,
            [orgId, caseId],
          ),
        { code: "23514", constraint: "review_case_events_type_check" },
      );
    });
  });

  it("rejects updates and deletes of events and residuals", async () => {
    await withRollback(async () => {
      const orgId = `review-0007-append-only-${suffix}`;
      const parent = await insertCase(orgId);
      const child = await insertCase(orgId, parent);
      const lineId = -Math.floor(Date.now() * 1_000) - 60;
      await insertStagingLine(orgId, lineId);
      const source = await insertCustomerSource(orgId, lineId);
      await insertCaseSource(orgId, child, source);
      await client.query(
        `INSERT INTO identity.review_case_events
           (org_id, case_id, event_type, actor_user_id)
         VALUES ($1, $2, 'noted', 'user-test')`,
        [orgId, parent],
      );
      const key = await insertReservation(orgId, "confirm_same");
      await finalizeReservation(orgId, key);
      const decision = await insertDecision({
        orgId,
        caseId: parent,
        type: "confirm_same",
        keyDigest: key,
        targetCustomerId: await insertCustomer(orgId),
      });
      await client.query(
        `INSERT INTO identity.review_decision_residuals
           (org_id, decision_id, source_id, child_case_id)
         VALUES ($1, $2, $3, $4)`,
        [orgId, decision, source, child],
      );

      await expectFailureInSavepoint(
        () =>
          client.query(
            `UPDATE identity.review_case_events SET note = 'changed'
             WHERE org_id = $1`,
            [orgId],
          ),
        { code: "23514" },
      );
      await expectFailureInSavepoint(
        () =>
          client.query(
            `DELETE FROM identity.review_case_events WHERE org_id = $1`,
            [orgId],
          ),
        { code: "23514" },
      );
      await expectFailureInSavepoint(
        () =>
          client.query(
            `UPDATE identity.review_decision_residuals SET child_case_id = $2
             WHERE org_id = $1`,
            [orgId, parent],
          ),
        { code: "23514" },
      );
      await expectFailureInSavepoint(
        () =>
          client.query(
            `DELETE FROM identity.review_decision_residuals WHERE org_id = $1`,
            [orgId],
          ),
        { code: "23514" },
      );
    });
  });

  async function foreignKey(table: string, constraint: string) {
    const result = await client.query(
      `SELECT
         c.conrelid::regclass::text AS child_table,
         c.conname AS constraint_name,
         c.confrelid::regclass::text AS parent_table,
         (SELECT array_agg(a.attname::text ORDER BY k.ord)
            FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a
              ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS child_columns,
         (SELECT array_agg(a.attname::text ORDER BY k.ord)
            FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a
              ON a.attrelid = c.confrelid AND a.attnum = k.attnum) AS parent_columns
       FROM pg_constraint c
       WHERE c.conrelid = $1::regclass AND c.conname = $2`,
      [table, constraint],
    );
    expect(result.rowCount).toBe(1);
    return result.rows[0];
  }

  it("has exact ordered foreign-key columns on both sides", async () => {
    expect(
      await foreignKey(
        "identity.customer_resolutions",
        "customer_resolutions_source_fk",
      ),
    ).toEqual({
      child_table: "identity.customer_resolutions",
      constraint_name: "customer_resolutions_source_fk",
      parent_table: "identity.identity_sources",
      child_columns: ["org_id", "source_id", "entity_type"],
      parent_columns: ["org_id", "source_id", "entity_type"],
    });

    expect(
      await foreignKey(
        "identity.customer_resolutions",
        "customer_resolutions_active_customer_fk",
      ),
    ).toEqual({
      child_table: "identity.customer_resolutions",
      constraint_name: "customer_resolutions_active_customer_fk",
      parent_table: "identity.customers",
      child_columns: ["org_id", "customer_id", "customer_status"],
      parent_columns: ["org_id", "customer_id", "status"],
    });

    expect(
      await foreignKey(
        "identity.customer_resolutions",
        "customer_resolutions_evidence_fk",
      ),
    ).toEqual({
      child_table: "identity.customer_resolutions",
      constraint_name: "customer_resolutions_evidence_fk",
      parent_table: "identity.review_decision_sources",
      child_columns: ["org_id", "decision_id", "source_id", "customer_id"],
      parent_columns: [
        "org_id",
        "decision_id",
        "source_id",
        "target_customer_id",
      ],
    });

    expect(
      await foreignKey(
        "identity.review_open_case_sources",
        "review_open_case_sources_case_source_fk",
      ),
    ).toEqual({
      child_table: "identity.review_open_case_sources",
      constraint_name: "review_open_case_sources_case_source_fk",
      parent_table: "identity.review_case_sources",
      child_columns: ["org_id", "case_id", "source_id"],
      parent_columns: ["org_id", "case_id", "source_id"],
    });

    expect(
      await foreignKey(
        "identity.review_decision_residuals",
        "review_decision_residuals_child_source_fk",
      ),
    ).toEqual({
      child_table: "identity.review_decision_residuals",
      constraint_name: "review_decision_residuals_child_source_fk",
      parent_table: "identity.review_case_sources",
      child_columns: ["org_id", "child_case_id", "source_id"],
      parent_columns: ["org_id", "case_id", "source_id"],
    });
  });

  it("declares the active-customer foreign key deferrable and initially deferred", async () => {
    const result = await client.query(
      `SELECT condeferrable, condeferred
       FROM pg_constraint
       WHERE conrelid = 'identity.customer_resolutions'::regclass
         AND conname = 'customer_resolutions_active_customer_fk'`,
    );
    expect(result.rows[0]).toEqual({ condeferrable: true, condeferred: true });
  });
});
