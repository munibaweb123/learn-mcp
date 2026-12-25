/**
 * Trusted tenant context for one request.
 *
 * The organization and user always come from the verified authentication
 * token/claims, the role from the current Better Auth membership row, and the
 * tier from the server-side registry. Nothing here reads a request body, a
 * query parameter or a tool argument, so a client cannot choose its company,
 * role or tier.
 */
import {
  getTenantRecord,
  isActiveTenant,
  TENANT_TIERS,
  TenantRegistryError,
  type TenantRecord,
  type TenantTier,
} from "./tenant-registry.ts";

export type TenantContext = {
  orgId: string;
  userId: string;
  role: string;
  tier: TenantTier;
  /** The exact membership row the role was read from. */
  membershipId: string;
  /** That row's raw role value, unchanged, for a write-boundary comparison. */
  roleSnapshot: string;
};

/** Identity taken only from a verified token's claims. */
export type VerifiedIdentity = {
  userId: string;
  orgId: string;
};

/** The membership fields this module needs, from the server-side D1 store. */
export type MembershipRow = {
  id: string;
  organizationId: string;
  role: string;
};

/** Server-side membership lookup. Never a client-supplied list. */
export type MembershipLookup = {
  findMemberships(userId: string, organizationId: string): Promise<MembershipRow[]>;
};

export type RegistryLookup = (
  db: D1Database,
  orgId: string,
) => Promise<TenantRecord | undefined>;

export type TenantDenialReason =
  | "unauthenticated"
  | "invalid-identity"
  | "no-membership"
  | "ambiguous-membership"
  | "unsupported-role"
  | "tenant-missing"
  | "tenant-inactive"
  | "invalid-registry";

export type TenantResolution =
  // `record` is the validated registry row the context was built from. It is
  // returned so the caller can validate the route without a second D1 read.
  // It must never be placed in AuthInfo or any client-visible metadata.
  | { ok: true; context: TenantContext; record: TenantRecord }
  | { ok: false; reason: TenantDenialReason; message: string };

/** Generic messages: no email, company ID, role value or registry detail. */
const MESSAGES: Record<TenantDenialReason, string> = {
  unauthenticated: "Sign in again to continue.",
  "invalid-identity": "The signed-in identity is not usable. Sign in again.",
  "no-membership": "You are not a member of this company.",
  "ambiguous-membership":
    "Your membership in this company is ambiguous. Contact an administrator.",
  "unsupported-role": "Your role in this company is not supported. Contact an administrator.",
  "tenant-missing": "This company is not registered on this server.",
  "tenant-inactive": "This company is not active on this server. Contact an administrator.",
  "invalid-registry":
    "This company's configuration is invalid. Contact an administrator.",
};

/** Roles Better Auth's organization plugin can grant. */
const SUPPORTED_ROLES: ReadonlySet<string> = new Set(["owner", "admin", "member"]);

const SAFE_IDENTITY = /^[A-Za-z0-9_-]{1,128}$/;

function deny(reason: TenantDenialReason): TenantResolution {
  return { ok: false, reason, message: MESSAGES[reason] };
}

function safeIdentity(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_IDENTITY.test(value) ? value : undefined;
}

/**
 * Splits a Better Auth role string ("admin,member") into unique roles, sorted.
 * Mirrors the organization plugin's comma-separated format without importing it.
 *
 * Whitespace is trimmed but case is preserved, because the application compares
 * roles exactly ("admin"). "Admin" is therefore an unsupported role and is
 * rejected, never silently treated as "admin".
 */
export function parseMembershipRoles(value: unknown): string[] {
  if (typeof value !== "string") return [];
  const roles = new Set<string>();
  for (const part of value.split(",")) {
    const role = part.trim();
    if (role) roles.add(role);
  }
  return [...roles].sort();
}

/** The membership row identity captured when the request was authorized. */
export type MembershipSnapshot = {
  membershipId: string;
  roleSnapshot: string;
};

/** The actor snapshot always comes from the server, never the target reference. */
const SAFE_MEMBERSHIP_ID = /^[A-Za-z0-9._~-]{1,128}$/;

/**
 * Reads the captured membership snapshot from a trusted `AuthInfo.extra`.
 *
 * The raw role must parse to the same role set as the normalized role already
 * in the context, so the snapshot provably describes the row that was
 * authorized. It is never read from tool arguments, headers or metadata.
 */
export function readMembershipSnapshot(
  extra: Record<string, unknown> | null | undefined,
): MembershipSnapshot | undefined {
  const membershipId = extra?.membershipId;
  const roleSnapshot = extra?.roleSnapshot;

  if (
    typeof membershipId !== "string" ||
    !SAFE_MEMBERSHIP_ID.test(membershipId) ||
    typeof roleSnapshot !== "string" ||
    roleSnapshot.length === 0
  ) {
    return undefined;
  }

  const authorizedRoles = parseMembershipRoles(extra?.role);
  const snapshotRoles = parseMembershipRoles(roleSnapshot);
  if (
    authorizedRoles.length === 0 ||
    snapshotRoles.join(",") !== authorizedRoles.join(",")
  ) {
    return undefined;
  }

  return { membershipId, roleSnapshot };
}

/** A refused tenant-scoped name. The message never includes the bad value. */
export class TenantKeyError extends Error {
  constructor(message = "A tenant key segment is invalid.") {
    super(message);
    this.name = "TenantKeyError";
  }
}

/**
 * A tenant-scoped name such as `org:<orgId>:settings` (TENANCY.md, sections D
 * and H).
 *
 * Every segment is validated with the same rule as a verified identity: no
 * `:`, `/`, whitespace or control characters. `:` is the separator, so an
 * unvalidated segment could make one tenant's name collide with another's.
 * Reject rather than sanitize, and never fall back to an unprefixed name.
 *
 * `ctx.orgId` must come from the verified request context. This helper can
 * check its shape, not its provenance, so callers never pass a tool argument.
 */
export function tenantKey(
  ctx: { orgId: string } | null | undefined,
  ...parts: string[]
): string {
  const orgId = safeIdentity(ctx?.orgId);
  if (!orgId) throw new TenantKeyError();

  if (parts.length === 0) throw new TenantKeyError();
  const segments = parts.map((part) => safeIdentity(part));
  if (segments.some((segment) => segment === undefined)) throw new TenantKeyError();

  return ["org", orgId, ...segments].join(":");
}

/** Pass only a resolved context and a server-generated request ID. */
export type TenantEnvelope = Readonly<Pick<TenantContext, "orgId" | "userId"> & { requestId: string }>;

export function tenantEnvelope(ctx: TenantContext, requestId: string): TenantEnvelope {
  if (!safeIdentity(ctx.orgId) || !safeIdentity(ctx.userId) || !safeIdentity(requestId)) {
    throw new TenantKeyError();
  }
  return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}

export function tenantObjectName(ctx: TenantContext): string {
  return tenantKey(ctx, "user", ctx.userId);
}

/**
 * Reads the identity from authentication claims.
 *
 * SECURITY: this only reads and shape-checks. It verifies no signature, so it
 * is safe only when the claims come from a verified authentication step
 * (`requireMcpAuth` in mcp-auth.ts). Never pass a request body, query
 * parameters or tool arguments here. Any other claim (role, tier, company
 * list) is ignored by construction.
 */
export function readIdentityClaims(
  claims: Record<string, unknown> | null | undefined,
): VerifiedIdentity | undefined {
  const userId = safeIdentity(claims?.sub);
  const orgId = safeIdentity(claims?.org_id);
  return userId && orgId ? { userId, orgId } : undefined;
}

function isSupportedTier(value: unknown): value is TenantTier {
  return typeof value === "string" && (TENANT_TIERS as readonly string[]).includes(value);
}

/**
 * Read back the trusted TenantContext that `protectMcpRequest` put in
 * `AuthInfo.extra`.
 *
 * This validates server-produced values; it is not a second identity path.
 * Any missing, non-normalized or unsupported value rejects, and no default
 * organization or tier is supplied.
 */
export function readTenantContext(
  extra: Record<string, unknown> | null | undefined,
): TenantContext | undefined {
  if (!extra) return undefined;

  const userId = safeIdentity(extra.userId);
  const orgId = safeIdentity(extra.orgId);
  if (!userId || !orgId || !isSupportedTier(extra.tier)) return undefined;

  const roles = parseMembershipRoles(extra.role);
  if (roles.length === 0 || roles.some((role) => !SUPPORTED_ROLES.has(role))) {
    return undefined;
  }
  // resolveTenantContext stores the normalized form; anything else was altered.
  if (roles.join(",") !== extra.role) return undefined;

  // The membership snapshot must describe the same row that produced the role.
  const snapshot = readMembershipSnapshot(extra);
  if (!snapshot) return undefined;

  return {
    userId,
    orgId,
    role: roles.join(","),
    tier: extra.tier,
    membershipId: snapshot.membershipId,
    roleSnapshot: snapshot.roleSnapshot,
  };
}

/**
 * Resolves one trusted TenantContext, or refuses with a generic reason.
 *
 * Order: identity -> exactly one membership -> supported role -> registry
 * record -> active status. Every refusal stops; nothing selects another
 * organization, tier or database.
 */
export async function resolveTenantContext(input: {
  db: D1Database;
  identity: VerifiedIdentity | null | undefined;
  memberships: MembershipLookup;
  /** Injected in tests; defaults to the D1 registry. */
  registry?: RegistryLookup;
}): Promise<TenantResolution> {
  if (!input.identity) return deny("unauthenticated");

  const userId = safeIdentity(input.identity.userId);
  const orgId = safeIdentity(input.identity.orgId);
  if (!userId || !orgId) return deny("invalid-identity");

  const memberships = await input.memberships.findMemberships(userId, orgId);
  if (memberships.length === 0) return deny("no-membership");
  if (memberships.length > 1) return deny("ambiguous-membership");

  const membership = memberships[0];
  if (!membership) return deny("no-membership");

  const roles = parseMembershipRoles(membership.role);
  if (roles.length === 0 || roles.some((role) => !SUPPORTED_ROLES.has(role))) {
    return deny("unsupported-role");
  }

  let record: TenantRecord | undefined;
  try {
    record = await (input.registry ?? getTenantRecord)(input.db, orgId);
  } catch (error) {
    // A malformed registry row is a refusal. A database failure is not: it
    // propagates so the caller fails closed with a server error.
    if (error instanceof TenantRegistryError) return deny("invalid-registry");
    throw error;
  }

  if (!record) return deny("tenant-missing");
  if (!isActiveTenant(record)) return deny("tenant-inactive");

  return {
    ok: true,
    context: {
      orgId,
      userId,
      role: roles.join(","),
      tier: record.tier,
      membershipId: membership.id,
      roleSnapshot: membership.role,
    },
    record,
  };
}
