/**
 * Parameterized fixture builders for the identity-core tables of the pending
 * review graph:
 *
 *   staging.sales_lines -> identity.identity_sources -> identity.review_case_sources
 *   identity.customers, identity.review_cases -> identity.review_case_state
 *   -> identity.review_open_case_sources, identity.review_case_events
 *
 * Like the sales builders, they run on an RLS harness client inside the
 * caller's transaction: they never BEGIN, COMMIT or ROLLBACK and never set the
 * tenant context. The caller runs them inside `withRlsTransaction` after
 * `setTenantContext`.
 *
 * Deferred-trigger assumptions (checked by PostgreSQL only at COMMIT or
 * SET CONSTRAINTS, so not provable by the mocked tests):
 * - one pending state row per case (assert_case_state_coverage);
 * - one open-case guard row per case source of an open case, and no guard
 *   without it (assert_open_case_guard);
 * - case sources may only be added while the case is open
 *   (assert_case_sources_case_open);
 * - no partial state or residual rows exist (assert_partial_confirmation);
 * - the tenant setting equals every row's org_id (assert_tenant_context).
 *
 * No decision or idempotency reservation is created here.
 */
import { RlsTestConfigError } from "./rls-test-database";
import type { RlsQuery } from "./rls-test-database";

/** pg returns int8 as a string; keep that shape end to end. */
export type GeneratedId = string;

export type IdentityCoreFixture = {
  orgId: string;
  stagingLineId: number;
  sourceId: GeneratedId;
  customerId: GeneratedId;
  caseId: GeneratedId;
  eventId: GeneratedId;
};

export type IdentityFixtureInput = {
  orgId: string;
  /** Tenant marker used in every natural key. Lowercase, no spaces. */
  suffix: string;
  /** Explicit staging line id; unique per org. */
  lineId: number;
};

const ORG_ID = /^[a-z0-9][a-z0-9-]*$/;
const SUFFIX = /^[a-z0-9][a-z0-9-]*$/;
const ORDER_DATE = "2026-01-15";

function assertInput(input: IdentityFixtureInput): void {
  if (!ORG_ID.test(input.orgId)) {
    throw new RlsTestConfigError("The fixture org id must be a lowercase tenant key.");
  }
  if (!SUFFIX.test(input.suffix)) {
    throw new RlsTestConfigError("The fixture suffix must be lowercase without spaces.");
  }
  if (!Number.isSafeInteger(input.lineId) || input.lineId <= 0) {
    throw new RlsTestConfigError("The fixture line id must be a positive integer.");
  }
}

/** Reads one generated id from RETURNING; the column name is static. */
async function insertReturning(
  tx: RlsQuery,
  sql: string,
  values: unknown[],
  column: string,
): Promise<GeneratedId> {
  const result = await tx.query(sql, values);
  const value = result.rows[0]?.[column];
  if (typeof value !== "string" && typeof value !== "number") {
    throw new RlsTestConfigError(`The fixture insert returned no ${column}.`);
  }
  return String(value);
}

// Every statement is static SQL with $n parameters. org_id is always $1.
const INSERT_STAGING_LINE = `
  INSERT INTO staging.sales_lines (
    org_id, line_id, order_id, order_date, customer_name, customer_email, customer_city,
    unit_price, quantity
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
`;

const INSERT_IDENTITY_SOURCE = `
  INSERT INTO identity.identity_sources (
    org_id, entity_type, source_table, source_line_id,
    candidate_key, candidate_key_version, display_values, provenance
  ) VALUES ($1, 'customer', 'staging.sales_lines', $2, $3, $4, '{}'::jsonb, '{}'::jsonb)
  RETURNING source_id
`;

const INSERT_IDENTITY_CUSTOMER = `
  INSERT INTO identity.customers (org_id) VALUES ($1)
  RETURNING customer_id
`;

const INSERT_REVIEW_CASE = `
  INSERT INTO identity.review_cases (org_id, candidate_key, candidate_key_version)
  VALUES ($1, $2, $3)
  RETURNING case_id
`;

const INSERT_CASE_STATE = `
  INSERT INTO identity.review_case_state (org_id, case_id) VALUES ($1, $2)
`;

const INSERT_CASE_SOURCE = `
  INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
  VALUES ($1, $2, $3)
`;

const INSERT_OPEN_CASE_SOURCE = `
  INSERT INTO identity.review_open_case_sources (org_id, source_id, case_id)
  VALUES ($1, $2, $3)
`;

const INSERT_CASE_EVENT = `
  INSERT INTO identity.review_case_events (
    org_id, case_id, event_type, actor_user_id, note
  ) VALUES ($1, $2, 'noted', $3, $4)
  RETURNING event_id
`;

const INSERT_DECISION_RESERVATION = `
  INSERT INTO identity.idempotency_keys (org_id, key_digest, request_hash, operation)
  VALUES ($1, $2, $3, 'no_merge')
`;

const INSERT_NO_MERGE_DECISION = `
  INSERT INTO identity.review_decisions (
    org_id, case_id, decision_type, idempotency_key_digest, expected_version,
    reason, decided_by, role_snapshot, auth_checked_at
  ) VALUES ($1, $2, 'no_merge', $3, 0, $4, $5, $6, now())
  RETURNING decision_id
`;

const INSERT_DECISION_CASE = `
  INSERT INTO identity.review_decision_cases (org_id, decision_id, case_id)
  VALUES ($1, $2, $3)
`;

const INSERT_DECISION_SOURCE = `
  INSERT INTO identity.review_decision_sources (
    org_id, decision_id, decision_type, source_id
  ) VALUES ($1, $2, 'no_merge', $3)
`;

const FINALIZE_DECISION_RESERVATION = `
  UPDATE identity.idempotency_keys
  SET status = 'succeeded', completed_at = now()
  WHERE org_id = $1 AND key_digest = $2
`;

const INSERT_CHILD_CASE = `
  INSERT INTO identity.review_cases (org_id, candidate_key, candidate_key_version, parent_case_id)
  VALUES ($1, $2, $3, $4)
  RETURNING case_id
`;

const INSERT_CONFIRM_SAME_RESERVATION = `
  INSERT INTO identity.idempotency_keys (org_id, key_digest, request_hash, operation)
  VALUES ($1, $2, $3, 'confirm_same')
`;

const INSERT_CONFIRM_SAME_DECISION = `
  INSERT INTO identity.review_decisions (
    org_id, case_id, decision_type, target_customer_id, idempotency_key_digest,
    expected_version, reason, decided_by, role_snapshot, auth_checked_at
  ) VALUES ($1, $2, 'confirm_same', $3, $4, 0, $5, $6, $7, now())
  RETURNING decision_id
`;

const INSERT_CONFIRMED_DECISION_SOURCE = `
  INSERT INTO identity.review_decision_sources (
    org_id, decision_id, decision_type, source_id, target_customer_id
  ) VALUES ($1, $2, 'confirm_same', $3, $4)
`;

const INSERT_DECISION_RESIDUAL = `
  INSERT INTO identity.review_decision_residuals (
    org_id, decision_id, source_id, child_case_id
  ) VALUES ($1, $2, $3, $4)
`;

const CLOSE_PARENT_CASE_STATE = `
  UPDATE identity.review_case_state
  SET status = 'partially_resolved', effective_decision_id = $3,
      version = version + 1, updated_at = now()
  WHERE org_id = $1 AND case_id = $2
`;

const INSERT_CUSTOMER_RESOLUTION = `
  INSERT INTO identity.customer_resolutions (org_id, source_id, customer_id, decision_id)
  VALUES ($1, $2, $3, $4)
`;

/**
 * Builds the minimal valid pending identity graph for one tenant: a staging
 * line, a customer identity source, a customer, an open review case with one
 * pending state row, the case source, its open-case guard row and one event.
 */
export async function buildIdentityCore(
  tx: RlsQuery,
  input: IdentityFixtureInput,
): Promise<IdentityCoreFixture> {
  assertInput(input);

  const email = `identity-${input.suffix}@example.test`;
  const candidateKey = `candidate ${input.suffix}`;

  await tx.query(INSERT_STAGING_LINE, [
    input.orgId,
    input.lineId,
    `ORD-${input.suffix.toUpperCase()}-IDENTITY`,
    ORDER_DATE,
    `Identity ${input.suffix}`,
    email,
    "Lahore",
    10,
    1,
  ]);

  const sourceId = await insertReturning(
    tx,
    INSERT_IDENTITY_SOURCE,
    [input.orgId, input.lineId, candidateKey, "v1"],
    "source_id",
  );

  const customerId = await insertReturning(
    tx,
    INSERT_IDENTITY_CUSTOMER,
    [input.orgId],
    "customer_id",
  );

  const caseId = await insertReturning(
    tx,
    INSERT_REVIEW_CASE,
    [input.orgId, candidateKey, "v1"],
    "case_id",
  );

  // The state comes before the case source: the case must be open when the
  // sources are added, and the guard check reads the state.
  await tx.query(INSERT_CASE_STATE, [input.orgId, caseId]);

  await tx.query(INSERT_CASE_SOURCE, [input.orgId, caseId, sourceId]);

  // One guard row per source while the case is pending.
  await tx.query(INSERT_OPEN_CASE_SOURCE, [input.orgId, sourceId, caseId]);

  const eventId = await insertReturning(
    tx,
    INSERT_CASE_EVENT,
    [input.orgId, caseId, `fixture-${input.suffix}`, "fixture event"],
    "event_id",
  );

  return {
    orgId: input.orgId,
    stagingLineId: input.lineId,
    sourceId,
    customerId,
    caseId,
    eventId,
  };
}

export type NoMergeDecisionInput = {
  /** The pending case and source returned by buildIdentityCore. */
  core: IdentityCoreFixture;
  /** 64 lowercase hex characters, unique per reservation. */
  keyDigest: string;
  /** 64 lowercase hex characters. */
  requestHash: string;
  reason?: string;
  decidedBy?: string;
  roleSnapshot?: string;
};

export type NoMergeDecisionFixture = {
  orgId: string;
  keyDigest: string;
  requestHash: string;
  decisionId: GeneratedId;
};

const HEX_64 = /^[0-9a-f]{64}$/;

/**
 * Builds the smallest valid no-merge decision on an existing pending case.
 *
 * The order is forced by the triggers:
 * 1. reservation INSERT (`in_progress` is the only legal start),
 * 2. decision INSERT,
 * 3. decision case and decision source (both require the reservation to still
 *    be `in_progress`),
 * 4. reservation UPDATE to `succeeded` (a completed record can never change,
 *    so it must come last; the deferred checks require it to be final).
 *
 * The target customer is SQL NULL for a no-merge decision.
 */
export async function buildNoMergeDecision(
  tx: RlsQuery,
  input: NoMergeDecisionInput,
): Promise<NoMergeDecisionFixture> {
  if (!ORG_ID.test(input.core.orgId)) {
    throw new RlsTestConfigError("The fixture org id must be a lowercase tenant key.");
  }
  if (!HEX_64.test(input.keyDigest) || !HEX_64.test(input.requestHash)) {
    throw new RlsTestConfigError("Idempotency digests must be 64 lowercase hex characters.");
  }

  const reason = input.reason ?? "fixture no-merge";
  const decidedBy = input.decidedBy ?? "fixture-user";
  const roleSnapshot = input.roleSnapshot ?? "admin";

  await tx.query(INSERT_DECISION_RESERVATION, [
    input.core.orgId,
    input.keyDigest,
    input.requestHash,
  ]);

  const decisionId = await insertReturning(
    tx,
    INSERT_NO_MERGE_DECISION,
    [input.core.orgId, input.core.caseId, input.keyDigest, reason, decidedBy, roleSnapshot],
    "decision_id",
  );

  await tx.query(INSERT_DECISION_CASE, [input.core.orgId, decisionId, input.core.caseId]);

  await tx.query(INSERT_DECISION_SOURCE, [input.core.orgId, decisionId, input.core.sourceId]);

  await tx.query(FINALIZE_DECISION_RESERVATION, [input.core.orgId, input.keyDigest]);

  return {
    orgId: input.core.orgId,
    keyDigest: input.keyDigest,
    requestHash: input.requestHash,
    decisionId,
  };
}

export type PartialConfirmationInput = {
  orgId: string;
  /** Tenant marker used in every natural key. Lowercase, no spaces. */
  suffix: string;
  /** Explicit staging line id; unique per org. */
  lineId: number;
  /** 64 lowercase hex characters, unique per reservation. */
  keyDigest: string;
  /** 64 lowercase hex characters. */
  requestHash: string;
};

export type PartialConfirmationFixture = {
  orgId: string;
  parentCaseId: GeneratedId;
  childCaseId: GeneratedId;
  confirmedSourceId: GeneratedId;
  residualSourceId: GeneratedId;
  targetCustomerId: GeneratedId;
  decisionId: GeneratedId;
  keyDigest: string;
};

/**
 * Builds the smallest valid partial-confirmation graph:
 *
 * - parent case P with two customer sources S1 (confirmed) and S2 (residual);
 * - child case C with parent_case_id = P and the single source S2;
 * - one `confirm_same` decision D, primary case P, touching exactly P and C,
 *   with target customer CU;
 * - decision sources {S1 -> CU}, residuals {S2 -> C};
 * - parent state closed as `partially_resolved` with effective decision D;
 * - child state `pending` with its matching open-case guard row.
 *
 * The parent deliberately has no open-case guard rows: its state ends closed,
 * and a guard row must match an open case source by the time the deferred
 * check runs. The child stays open, so it gets exactly one guard per source.
 *
 * Ordering note (unresolved from source alone): `review_case_sources_open` is
 * deferred and reads the parent state at firing time. In one transaction the
 * parent ends `partially_resolved`, so a run that fires that constraint after
 * the state update would reject the parent's source inserts. Rollback-only
 * RLS tests never fire deferred triggers; a guard test that does must consume
 * that event while the parent is still pending (SET CONSTRAINTS), which this
 * builder deliberately does not do.
 */
export async function buildPartialConfirmation(
  tx: RlsQuery,
  input: PartialConfirmationInput,
): Promise<PartialConfirmationFixture> {
  if (!ORG_ID.test(input.orgId) || !SUFFIX.test(input.suffix)) {
    throw new RlsTestConfigError("The fixture org and suffix must be lowercase tenant keys.");
  }
  if (!Number.isSafeInteger(input.lineId) || input.lineId <= 0) {
    throw new RlsTestConfigError("The fixture line id must be a positive integer.");
  }
  if (!HEX_64.test(input.keyDigest) || !HEX_64.test(input.requestHash)) {
    throw new RlsTestConfigError("Idempotency digests must be 64 lowercase hex characters.");
  }

  const email = `partial-${input.suffix}@example.test`;

  // 1. Source records, parent-first.
  await tx.query(INSERT_STAGING_LINE, [
    input.orgId,
    input.lineId,
    `ORD-${input.suffix.toUpperCase()}-PARTIAL`,
    ORDER_DATE,
    `Partial ${input.suffix}`,
    email,
    "Lahore",
    10,
    1,
  ]);

  const confirmedSourceId = await insertReturning(
    tx,
    INSERT_IDENTITY_SOURCE,
    [input.orgId, input.lineId, `candidate confirmed ${input.suffix}`, "v1"],
    "source_id",
  );

  const residualSourceId = await insertReturning(
    tx,
    INSERT_IDENTITY_SOURCE,
    [input.orgId, input.lineId, `candidate residual ${input.suffix}`, "v1"],
    "source_id",
  );

  const targetCustomerId = await insertReturning(
    tx,
    INSERT_IDENTITY_CUSTOMER,
    [input.orgId],
    "customer_id",
  );

  // 2. Parent case, its pending state and both sources (no parent guard rows:
  // the parent closes before any deferred guard check runs).
  const parentCaseId = await insertReturning(
    tx,
    INSERT_REVIEW_CASE,
    [input.orgId, `parent ${input.suffix}`, "v1"],
    "case_id",
  );

  await tx.query(INSERT_CASE_STATE, [input.orgId, parentCaseId]);

  await tx.query(INSERT_CASE_SOURCE, [input.orgId, parentCaseId, confirmedSourceId]);
  await tx.query(INSERT_CASE_SOURCE, [input.orgId, parentCaseId, residualSourceId]);

  // 3. Child case with one source, a pending state and its matching guard.
  const childCaseId = await insertReturning(
    tx,
    INSERT_CHILD_CASE,
    [input.orgId, `child ${input.suffix}`, "v1", parentCaseId],
    "case_id",
  );

  await tx.query(INSERT_CASE_STATE, [input.orgId, childCaseId]);
  await tx.query(INSERT_CASE_SOURCE, [input.orgId, childCaseId, residualSourceId]);
  await tx.query(INSERT_OPEN_CASE_SOURCE, [input.orgId, residualSourceId, childCaseId]);

  // 4. Reservation in_progress, then the decision and its children.
  await tx.query(INSERT_CONFIRM_SAME_RESERVATION, [
    input.orgId,
    input.keyDigest,
    input.requestHash,
  ]);

  const decisionId = await insertReturning(
    tx,
    INSERT_CONFIRM_SAME_DECISION,
    [
      input.orgId,
      parentCaseId,
      targetCustomerId,
      input.keyDigest,
      "fixture partial confirmation",
      "fixture-user",
      "admin",
    ],
    "decision_id",
  );

  await tx.query(INSERT_DECISION_CASE, [input.orgId, decisionId, parentCaseId]);
  await tx.query(INSERT_DECISION_CASE, [input.orgId, decisionId, childCaseId]);

  await tx.query(INSERT_CONFIRMED_DECISION_SOURCE, [
    input.orgId,
    decisionId,
    confirmedSourceId,
    targetCustomerId,
  ]);

  // 5. Residual rows, then close the parent state on that decision.
  await tx.query(INSERT_DECISION_RESIDUAL, [
    input.orgId,
    decisionId,
    residualSourceId,
    childCaseId,
  ]);

  await tx.query(CLOSE_PARENT_CASE_STATE, [input.orgId, parentCaseId, decisionId]);

  // 6. Finalize only after every child, residual and state row exists.
  await tx.query(FINALIZE_DECISION_RESERVATION, [input.orgId, input.keyDigest]);

  return {
    orgId: input.orgId,
    parentCaseId,
    childCaseId,
    confirmedSourceId,
    residualSourceId,
    targetCustomerId,
    decisionId,
    keyDigest: input.keyDigest,
  };
}

export type CustomerResolutionInput = {
  /** The pending case, source and active customer returned by buildIdentityCore. */
  core: IdentityCoreFixture;
  /** 64 lowercase hex characters, unique per reservation. */
  keyDigest: string;
  /** 64 lowercase hex characters. */
  requestHash: string;
};

export type CustomerResolutionFixture = {
  orgId: string;
  sourceId: GeneratedId;
  customerId: GeneratedId;
  decisionId: GeneratedId;
  keyDigest: string;
};

/**
 * Builds the smallest valid customer-resolution graph on top of an existing
 * pending identity core:
 *
 * 1. reservation `in_progress` (`confirm_same`),
 * 2. `confirm_same` decision with the core case and the active core customer,
 * 3. decision case (the primary case) and decision source (target = customer),
 * 4. customer resolution (source, customer, decision),
 * 5. reservation -> succeeded.
 *
 * The resolution's evidence FK requires the decision source to carry exactly
 * the resolution's decision, source and target customer. No decision is
 * superseded, so assert_resolution_not_superseded holds. The customer is the
 * core fixture's active customer (status defaults to 'active'); this builder
 * creates no customer row of its own.
 */
export async function buildCustomerResolution(
  tx: RlsQuery,
  input: CustomerResolutionInput,
): Promise<CustomerResolutionFixture> {
  if (!ORG_ID.test(input.core.orgId)) {
    throw new RlsTestConfigError("The fixture org id must be a lowercase tenant key.");
  }
  if (!HEX_64.test(input.keyDigest) || !HEX_64.test(input.requestHash)) {
    throw new RlsTestConfigError("Idempotency digests must be 64 lowercase hex characters.");
  }

  await tx.query(INSERT_CONFIRM_SAME_RESERVATION, [
    input.core.orgId,
    input.keyDigest,
    input.requestHash,
  ]);

  const decisionId = await insertReturning(
    tx,
    INSERT_CONFIRM_SAME_DECISION,
    [
      input.core.orgId,
      input.core.caseId,
      input.core.customerId,
      input.keyDigest,
      "fixture customer resolution",
      "fixture-user",
      "admin",
    ],
    "decision_id",
  );

  await tx.query(INSERT_DECISION_CASE, [input.core.orgId, decisionId, input.core.caseId]);

  await tx.query(INSERT_CONFIRMED_DECISION_SOURCE, [
    input.core.orgId,
    decisionId,
    input.core.sourceId,
    input.core.customerId,
  ]);

  await tx.query(INSERT_CUSTOMER_RESOLUTION, [
    input.core.orgId,
    input.core.sourceId,
    input.core.customerId,
    decisionId,
  ]);

  await tx.query(FINALIZE_DECISION_RESERVATION, [input.core.orgId, input.keyDigest]);

  return {
    orgId: input.core.orgId,
    sourceId: input.core.sourceId,
    customerId: input.core.customerId,
    decisionId,
    keyDigest: input.keyDigest,
  };
}
