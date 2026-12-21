/**
 * The tenant registry: one row per organization with its isolation tier, its
 * allowlisted database destination and its lifecycle status.
 *
 * It stores no credentials: connection strings live only in Hyperdrive. The
 * registry is read-only during request resolution; records are changed only by
 * an operator-authorized process, never by a tool.
 *
 * Callers must pass an organization ID that came from a verified token
 * (see tenant.ts). This module validates the shape, not the authentication.
 */

export const TENANT_TIERS = ["shared", "enterprise"] as const;
export type TenantTier = (typeof TENANT_TIERS)[number];

export const TENANT_STATUSES = [
  "provisioning",
  "active",
  "suspended",
  "closing",
  "closed",
] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

/**
 * The only binding names the registry may return. The router will switch over
 * exactly these, so a registry value can never become an arbitrary
 * environment property name.
 */
export const APPROVED_DATABASE_BINDINGS = [
  "HYPERDRIVE",
  "HYPERDRIVE_ENT_1",
  "HYPERDRIVE_ENT_2",
  "HYPERDRIVE_ENT_3",
] as const;
export type DatabaseBinding = (typeof APPROVED_DATABASE_BINDINGS)[number];

/** Only this status may serve traffic. */
export const ACTIVE_TENANT_STATUS: TenantStatus = "active";

export type TenantRecord = {
  orgId: string;
  tier: TenantTier;
  databaseBinding: DatabaseBinding;
  status: TenantStatus;
  createdAt: number;
  updatedAt: number;
};

/** A registry problem. Messages never repeat stored or supplied values. */
export class TenantRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantRegistryError";
  }
}

/** Organization IDs are opaque tokens; anything else is refused. */
const SAFE_ORG_ID = /^[A-Za-z0-9_-]{1,128}$/;

const SELECT_TENANT = `
  SELECT "org_id", "tier", "database_binding", "status", "created_at", "updated_at"
  FROM "tenants"
  WHERE "org_id" = ?
`;

function isOneOf<T extends readonly string[]>(values: T, value: unknown): value is T[number] {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

/**
 * Turns one stored row into a validated record, or throws.
 *
 * The D1 CHECK constraints already restrict these values; this second check
 * means a row written around them (or a future schema change) still cannot
 * smuggle an unsupported tier, status or destination into routing.
 */
export function parseTenantRecord(row: Record<string, unknown>): TenantRecord {
  const orgId = row.org_id;
  if (typeof orgId !== "string" || !SAFE_ORG_ID.test(orgId)) {
    throw new TenantRegistryError("The tenant registry holds an invalid organization identifier.");
  }

  if (!isOneOf(TENANT_TIERS, row.tier)) {
    throw new TenantRegistryError("The tenant registry holds an unsupported tier.");
  }
  if (!isOneOf(TENANT_STATUSES, row.status)) {
    throw new TenantRegistryError("The tenant registry holds an unsupported status.");
  }
  if (!isOneOf(APPROVED_DATABASE_BINDINGS, row.database_binding)) {
    throw new TenantRegistryError("The tenant registry holds an unapproved database binding.");
  }

  if (row.tier === "shared" && row.database_binding !== "HYPERDRIVE") {
    throw new TenantRegistryError("A shared-tier tenant must use the shared binding.");
  }
  if (row.tier === "enterprise" && row.database_binding === "HYPERDRIVE") {
    throw new TenantRegistryError("An enterprise tenant must use its own binding.");
  }

  const createdAt = row.created_at;
  const updatedAt = row.updated_at;
  if (
    !Number.isSafeInteger(createdAt) ||
    !Number.isSafeInteger(updatedAt) ||
    (createdAt as number) < 0 ||
    (updatedAt as number) < (createdAt as number)
  ) {
    throw new TenantRegistryError("The tenant registry holds invalid timestamps.");
  }

  return {
    orgId,
    tier: row.tier,
    databaseBinding: row.database_binding,
    status: row.status,
    createdAt: createdAt as number,
    updatedAt: updatedAt as number,
  };
}

/** True only for a fully active tenant. */
export function isActiveTenant(record: TenantRecord): boolean {
  return record.status === ACTIVE_TENANT_STATUS;
}

/**
 * Reads one tenant by an already verified organization ID.
 *
 * Returns undefined for a missing organization (the caller must then refuse;
 * it must never fall back to the shared tier), and throws for a malformed or
 * unsupported record.
 */
export async function getTenantRecord(
  db: D1Database,
  orgId: string,
): Promise<TenantRecord | undefined> {
  if (typeof orgId !== "string" || !SAFE_ORG_ID.test(orgId)) {
    throw new TenantRegistryError("Invalid organization identifier.");
  }

  const row = await db
    .prepare(SELECT_TENANT)
    .bind(orgId)
    .first<Record<string, unknown>>();

  return row ? parseTenantRecord(row) : undefined;
}
