export {};

declare global {
  interface Env {
    /** Canonical public origin for Better Auth, configured per environment. */
    BETTER_AUTH_URL: string;
    /** Better Auth signing secret, supplied as a Worker secret binding. */
    BETTER_AUTH_SECRET: string;
    /** Hyperdrive binding: the Worker only ever sees this connection string. */
    HYPERDRIVE: { connectionString: string };
  }

  namespace Cloudflare {
    interface Env {
      /** Canonical public origin for Better Auth, configured per environment. */
      BETTER_AUTH_URL: string;
      /** Better Auth signing secret, supplied as a Worker secret binding. */
      BETTER_AUTH_SECRET: string;
      /** Hyperdrive binding: the Worker only ever sees this connection string. */
      HYPERDRIVE: { connectionString: string };
    }
  }
}
