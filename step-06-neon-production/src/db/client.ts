import { Client } from "pg";
import { safeDatabaseLogFields, toDatabaseError } from "./errors.ts";

const CONNECTION_TIMEOUT_MS = 5_000;
const QUERY_TIMEOUT_MS = 10_000;

/** Transaction-local tenant setting. Never a session-level SET. */
const SET_TENANT_SQL = "SELECT set_config('app.tenant_id', $1, true)";

/** The smallest client shape the tenant transaction and the stores need. */
export type TenantQueryClient = {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

/** A connected client that can also be closed. */
export type TenantClientHandle = TenantQueryClient & {
  // pg's connect() resolves to the client, not void; the caller ignores it.
  connect: () => Promise<unknown>;
  end: () => Promise<void>;
  on: (event: "error", listener: (error: Error) => void) => void;
};

export type TenantContext = { orgId: string };

export type ForTenantOptions = {
  /** Read-only tools use BEGIN READ ONLY. */
  readOnly?: boolean;
  /** Test injection point. The default opens one real pg Client. */
  createClient?: (connectionString: string) => TenantClientHandle;
};

function defaultClient(connectionString: string): TenantClientHandle {
  return new Client({
    connectionString,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    statement_timeout: QUERY_TIMEOUT_MS,
    application_name: "learn-mcp-step-06",
  });
}

function assertTenantContext(ctx: TenantContext): void {
  if (typeof ctx.orgId !== "string" || ctx.orgId.trim().length === 0) {
    throw toDatabaseError(undefined, "configuration");
  }
}

/**
 * Runs one operation inside one short-lived Postgres client.
 *
 * The caller supplies the connection string, so this module never reads a
 * secret itself. A Worker request must not keep a client or pool in module
 * memory: the client is created here, closed in `finally`, and never reused.
 */
export async function withPgClient<T>(
  connectionString: string,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  if (typeof connectionString !== "string" || connectionString.length === 0) {
    throw toDatabaseError(undefined, "configuration");
  }

  const client = new Client({
    connectionString,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    statement_timeout: QUERY_TIMEOUT_MS,
    application_name: "learn-mcp-step-06",
  });

  // Attach this before connect(): an idle or dropped connection can emit an
  // error event later, and pg treats an unhandled one as a process-level crash.
  client.on("error", (error) => {
    console.error("[db] pg client error", safeDatabaseLogFields(error));
  });

  let connected = false;

  try {
    await client.connect();
    connected = true;
    return await work(client);
  } catch (error) {
    throw toDatabaseError(error, connected ? "query" : "connection");
  } finally {
    try {
      await client.end();
    } catch (error) {
      // A close failure must not hide the original success or failure. If the
      // connection was never established, there is usually nothing to report.
      if (connected) {
        console.error("[db] failed to close pg client", safeDatabaseLogFields(error));
      }
    }
  }
}

/**
 * Runs `work` in one transaction on an already connected client, with the
 * company set for this transaction only.
 *
 * The setting is parameterized and local (`set_config(..., true)`), so it
 * clears on COMMIT or ROLLBACK and can never leak to the next request on a
 * pooled connection. The callback gets the same client for every query; it
 * must not try to change the tenant context itself.
 */
export async function runTenantTransaction<T>(
  client: TenantQueryClient,
  ctx: TenantContext,
  work: (client: TenantQueryClient) => Promise<T>,
  options: { readOnly?: boolean } = {},
): Promise<T> {
  assertTenantContext(ctx);

  try {
    await client.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
  } catch (error) {
    throw toDatabaseError(error, "query");
  }

  try {
    await client.query(SET_TENANT_SQL, [ctx.orgId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Keep the original error: a rollback failure must not mask it.
    }
    throw error;
  }
}

/**
 * The Worker entry point for tenant data: one Hyperdrive connection, one
 * transaction, the company from verified authentication, and the client closed
 * exactly once.
 */
export async function forTenant<T>(
  connectionString: string,
  ctx: TenantContext,
  work: (client: TenantQueryClient) => Promise<T>,
  options: ForTenantOptions = {},
): Promise<T> {
  assertTenantContext(ctx);

  if (typeof connectionString !== "string" || connectionString.length === 0) {
    throw toDatabaseError(undefined, "configuration");
  }

  const createClient = options.createClient ?? defaultClient;
  const client = createClient(connectionString);

  client.on("error", (error) => {
    console.error("[db] pg client error", safeDatabaseLogFields(error));
  });

  let connected = false;

  try {
    try {
      await client.connect();
    } catch (error) {
      throw toDatabaseError(error, "connection");
    }
    connected = true;

    return await runTenantTransaction(client, ctx, work, {
      readOnly: options.readOnly,
    });
  } finally {
    try {
      await client.end();
    } catch (error) {
      if (connected) {
        console.error("[db] failed to close pg client", safeDatabaseLogFields(error));
      }
    }
  }
}
