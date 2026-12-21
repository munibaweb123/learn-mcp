export {};

/** A Hyperdrive binding exposes only its pooled connection string. */
export type HyperdriveBinding = { connectionString: string };

declare global {
  // Required bindings (AUTH_DB, TENANT_CACHE, HYPERDRIVE, BETTER_AUTH_URL and
  // BETTER_AUTH_SECRET) also come from `cf workers types` in .cloudflare/types;
  // these declarations keep source typechecking independent of that output and
  // must stay identical to it.
  interface Env {
    /** Canonical public origin for Better Auth, configured per environment. */
    BETTER_AUTH_URL: string;
    /** Better Auth signing secret, supplied as a Worker secret binding. */
    BETTER_AUTH_SECRET: string;
    /** D1: Better Auth data plus the tenant registry (Step 07 database). */
    AUTH_DB: D1Database;
    /** KV: tenant-prefixed company settings cache. */
    TENANT_CACHE: KVNamespace;
    /** Shared-tier database. */
    HYPERDRIVE: HyperdriveBinding;
    // Declared only when the slot is provisioned, so they may be absent.
    // Check before use; never use a non-null assertion.
    HYPERDRIVE_ENT_1?: HyperdriveBinding;
    HYPERDRIVE_ENT_2?: HyperdriveBinding;
    HYPERDRIVE_ENT_3?: HyperdriveBinding;
  }

  namespace Cloudflare {
    interface Env {
      BETTER_AUTH_URL: string;
      BETTER_AUTH_SECRET: string;
      AUTH_DB: D1Database;
      TENANT_CACHE: KVNamespace;
      HYPERDRIVE: HyperdriveBinding;
      HYPERDRIVE_ENT_1?: HyperdriveBinding;
      HYPERDRIVE_ENT_2?: HyperdriveBinding;
      HYPERDRIVE_ENT_3?: HyperdriveBinding;
    }
  }
}
