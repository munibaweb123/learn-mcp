export type OAuthOrgSelectionDatabase = {
  prepare(query: string): {
    bind(...values: unknown[]): {
      run(): Promise<{ meta: { changes: number } }>;
      first<T = Record<string, unknown>>(): Promise<T | null>;
    };
  };
};

export type CreatePendingOAuthOrgSelectionInput = {
  flowHash: string;
  userId: string;
  sessionId: string;
  organizationId: string;
  clientId: string;
  createdAt: number;
  expiresAt: number;
};

export type CreatePendingOAuthOrgSelectionResult =
  | { ok: true; id: string }
  | { ok: false; reason: "not-created" };

export type ConsumeOAuthOrgSelectionInput = {
  flowHash: string;
  userId: string;
  sessionId: string;
  organizationId: string;
  clientId: string;
  now: number;
};

export type FindPendingOAuthOrgSelectionInput = {
  flowHash: string;
  userId: string;
  sessionId: string;
  clientId: string;
  now: number;
};

export type FindPendingOAuthOrgSelectionResult =
  | { ok: true; organizationId: string }
  | { ok: false; reason: "not-pending-or-mismatch" };

export type ConsumeOAuthOrgSelectionResult =
  | { ok: true; id: string }
  | { ok: false; reason: "not-pending-or-mismatch" };

const INSERT_SELECTION = `
  INSERT INTO "oauth_org_selection" (
    "id",
    "flow_hash",
    "user_id",
    "session_id",
    "organization_id",
    "client_id",
    "created_at",
    "expires_at"
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`;

const CONSUME_SELECTION = `
  UPDATE "oauth_org_selection"
  SET "consumed_at" = ?
  WHERE "flow_hash" = ?
    AND "user_id" = ?
    AND "session_id" = ?
    AND "organization_id" = ?
    AND "client_id" = ?
    AND "expires_at" > ?
    AND "created_at" <= ?
    AND "consumed_at" IS NULL
  RETURNING "id"
`;

const FIND_PENDING_SELECTION = `
  SELECT "organization_id"
  FROM "oauth_org_selection"
  WHERE "flow_hash" = ?
    AND "user_id" = ?
    AND "session_id" = ?
    AND "client_id" = ?
    AND "expires_at" > ?
    AND "created_at" <= ?
    AND "consumed_at" IS NULL
`;

/** Insert a pending selection. Unique-flow conflicts are surfaced to the caller. */
export async function createPendingOAuthOrgSelection(
  database: OAuthOrgSelectionDatabase,
  input: CreatePendingOAuthOrgSelectionInput,
): Promise<CreatePendingOAuthOrgSelectionResult> {
  if (
    !Number.isSafeInteger(input.createdAt) ||
    !Number.isSafeInteger(input.expiresAt) ||
    input.expiresAt <= input.createdAt
  ) {
    throw new RangeError("Selection timestamps must be Unix seconds with expiry after creation.");
  }

  const id = crypto.randomUUID();
  const result = await database
    .prepare(INSERT_SELECTION)
    .bind(
      id,
      input.flowHash,
      input.userId,
      input.sessionId,
      input.organizationId,
      input.clientId,
      input.createdAt,
      input.expiresAt,
    )
    .run();

  return result.meta.changes === 1
    ? { ok: true, id }
    : { ok: false, reason: "not-created" };
}

/** Read the selected organization for an exact pending flow without consuming it. */
export async function findPendingOAuthOrgSelection(
  database: OAuthOrgSelectionDatabase,
  input: FindPendingOAuthOrgSelectionInput,
): Promise<FindPendingOAuthOrgSelectionResult> {
  if (!Number.isSafeInteger(input.now)) {
    throw new RangeError("Selection time must be Unix seconds.");
  }

  const row = await database
    .prepare(FIND_PENDING_SELECTION)
    .bind(input.flowHash, input.userId, input.sessionId, input.clientId, input.now, input.now)
    .first<{ organization_id: string }>();

  return row
    ? { ok: true, organizationId: row.organization_id }
    : { ok: false, reason: "not-pending-or-mismatch" };
}

/**
 * Consume a pending selection in one conditional UPDATE. No matching row means
 * it is absent, expired, mismatched, or was already consumed.
 */
export async function consumePendingOAuthOrgSelection(
  database: OAuthOrgSelectionDatabase,
  input: ConsumeOAuthOrgSelectionInput,
): Promise<ConsumeOAuthOrgSelectionResult> {
  if (!Number.isSafeInteger(input.now)) {
    throw new RangeError("Selection time must be Unix seconds.");
  }

  const row = await database
    .prepare(CONSUME_SELECTION)
    .bind(
      input.now,
      input.flowHash,
      input.userId,
      input.sessionId,
      input.organizationId,
      input.clientId,
      input.now,
      input.now,
    )
    .first<{ id: string }>();

  return row
    ? { ok: true, id: row.id }
    : { ok: false, reason: "not-pending-or-mismatch" };
}
