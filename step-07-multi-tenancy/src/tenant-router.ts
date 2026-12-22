/**
 * Static tenant router.
 *
 * Chooses the database connection for one trusted tenant. The registry value
 * is never used as an environment property name: an exhaustive switch maps an
 * allowlisted name to a literal binding.
 *
 * Shared tenants use HYPERDRIVE. Enterprise tenants use their own
 * HYPERDRIVE_ENT_<n> slot, declared at deploy time. There are exactly three
 * enterprise slots, and no dynamic `env[name]` lookup exists.
 */
import type { TenantContext } from "./tenant.ts";
import {
  isActiveTenant,
  TENANT_TIERS,
  type TenantRecord,
  type TenantTier,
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
  /** The tier actually served, from the validated registry record. */
  tier: TenantTier;
};

const SAFE_ORG_ID = /^[A-Za-z0-9_-]{1,128}$/;

function isSupportedTier(value: unknown): value is TenantRecord["tier"] {
  return typeof value === "string" && (TENANT_TIERS as readonly string[]).includes(value);
}

/** A declared binding's non-empty connection string, or a refusal. */
function bindingConnection(
  binding: { connectionString?: string } | undefined,
): string {
  const value = binding?.connectionString;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TenantRoutingError();
  }
  return value;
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
    case "HYPERDRIVE":
      return bindingConnection(env.HYPERDRIVE);
    case "HYPERDRIVE_ENT_1":
      return bindingConnection(env.HYPERDRIVE_ENT_1);
    case "HYPERDRIVE_ENT_2":
      return bindingConnection(env.HYPERDRIVE_ENT_2);
    case "HYPERDRIVE_ENT_3":
      return bindingConnection(env.HYPERDRIVE_ENT_3);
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

  // The context's tier was read from the registry earlier in this request. If
  // the registry changed since, refuse rather than silently serve another tier.
  if (context.tier !== record.tier) throw new TenantRoutingError();

  // Defense in depth: the registry parser enforces this too, but routing never
  // trusts a tier and a destination to be consistent on its own.
  if (record.tier === "shared" && record.databaseBinding !== "HYPERDRIVE") {
    throw new TenantRoutingError();
  }
  if (record.tier === "enterprise" && record.databaseBinding === "HYPERDRIVE") {
    throw new TenantRoutingError();
  }

  return {
    connectionString: selectBinding(env, record.databaseBinding),
    tier: record.tier,
  };
}
