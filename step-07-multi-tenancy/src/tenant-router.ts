/**
 * Static tenant router.
 *
 * Chooses the database connection for one trusted tenant. The registry value
 * is never used as an environment property name: an exhaustive switch maps an
 * allowlisted name to a literal binding.
 *
 * Phase 5C implements the shared tier only. Enterprise tenants are refused,
 * never silently sent to the shared database.
 */
import type { TenantContext } from "./tenant.ts";
import {
  isActiveTenant,
  TENANT_TIERS,
  type TenantRecord,
} from "./tenant-registry.ts";

/** A routing refusal. The message is fixed and holds no identifiers. */
export class TenantRoutingError extends Error {
  constructor() {
    super("This company cannot be routed right now.");
    this.name = "TenantRoutingError";
  }
}

/** Only the bindings the router may name, all optional so absence is testable. */
export type HyperdriveBindings = {
  HYPERDRIVE?: { connectionString?: string };
  HYPERDRIVE_ENT_1?: { connectionString?: string };
  HYPERDRIVE_ENT_2?: { connectionString?: string };
  HYPERDRIVE_ENT_3?: { connectionString?: string };
};

export type TenantRoute = {
  connectionString: string;
  /** The tier actually served. Phase 5C can only return "shared". */
  tier: "shared";
};

const SAFE_ORG_ID = /^[A-Za-z0-9_-]{1,128}$/;

function isSupportedTier(value: unknown): value is TenantRecord["tier"] {
  return typeof value === "string" && (TENANT_TIERS as readonly string[]).includes(value);
}

/**
 * Maps one allowlisted binding name to its literal binding.
 *
 * There is deliberately no `env[name]` and no default connection: an unknown
 * name, an unconfigured enterprise slot or an empty value all refuse.
 */
function selectBinding(
  env: HyperdriveBindings,
  binding: TenantRecord["databaseBinding"],
): string {
  switch (binding) {
    case "HYPERDRIVE": {
      const value = env.HYPERDRIVE?.connectionString;
      if (typeof value !== "string" || value.trim().length === 0) {
        throw new TenantRoutingError();
      }
      return value;
    }
    // Enterprise routing belongs to a later phase: refuse, never fall back.
    case "HYPERDRIVE_ENT_1":
    case "HYPERDRIVE_ENT_2":
    case "HYPERDRIVE_ENT_3":
      throw new TenantRoutingError();
    default:
      throw new TenantRoutingError();
  }
}

/**
 * Returns the connection for a trusted context, or throws TenantRoutingError.
 *
 * Every check refuses rather than substitutes: no other organization, tier or
 * binding is ever chosen.
 */
export function selectTenantConnection(input: {
  context: TenantContext | null | undefined;
  record: TenantRecord | null | undefined;
  env: HyperdriveBindings;
}): TenantRoute {
  const { context, record, env } = input;

  if (!context || typeof context.orgId !== "string" || !SAFE_ORG_ID.test(context.orgId)) {
    throw new TenantRoutingError();
  }
  if (!record) throw new TenantRoutingError();
  if (record.orgId !== context.orgId) throw new TenantRoutingError();
  if (!isActiveTenant(record)) throw new TenantRoutingError();
  if (!isSupportedTier(record.tier)) throw new TenantRoutingError();
  if (record.tier === "enterprise") throw new TenantRoutingError();
  if (record.databaseBinding !== "HYPERDRIVE") throw new TenantRoutingError();

  return {
    connectionString: selectBinding(env, record.databaseBinding),
    tier: "shared",
  };
}
