/**
 * The only connection the behavioral RLS suite may use: step07_rls_test.
 *
 * Every test in that suite runs inside one transaction that is always rolled
 * back, with the tenant set transaction-locally. This module is infrastructure
 * only: it creates no fixtures and makes no behavioral assertions.
 *
 * It reads exactly one URL variable, DATABASE_URL_LOCAL_TEST_RLS, and only
 * when RUN_LOCAL_RLS_TESTS is "true". There is deliberately no fallback to the
 * owner, test, development or production URLs.
 *
 * Concurrency: use one dedicated client per test file. Never share a client
 * between it.concurrent tests, because BEGIN/ROLLBACK from overlapping tests
 * would interleave on the one connection; a PostgreSQL connection runs one
 * transaction at a time.
 */
import { Client } from "pg";

export const RLS_TEST_DATABASE = "learn_mcp_step07_test";
export const RLS_TEST_ROLE = "step07_rls_test";
export const RLS_TEST_HOST = "127.0.0.1";
export const RLS_TEST_PORT = 55432;
export const RLS_TEST_URL_VARIABLE = "DATABASE_URL_LOCAL_TEST_RLS";
export const RLS_OPT_IN_VARIABLE = "RUN_LOCAL_RLS_TESTS";

/** Read-only identity probe. It never selects a password or a setting. */
export const RLS_IDENTITY_SQL =
  "SELECT current_database() AS database_name, current_user AS current_user, session_user AS session_user";

/** Transaction-local tenant setting. Never a session-level SET. */
const SET_TENANT_SQL = "SELECT set_config('app.tenant_id', $1, true)";

const CONNECTION_TIMEOUT_MS = 5_000;
const QUERY_TIMEOUT_MS = 10_000;
const APPLICATION_NAME = "learn-mcp-step-07-rls-test";
const SAVEPOINT_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** A refused configuration. Messages never repeat the URL or its parts. */
export class RlsTestConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RlsTestConfigError";
  }
}

export type RlsQueryResult = { rows: Array<Record<string, unknown>> };

/** The smallest client shape the transaction and savepoint helpers need. */
export type RlsQuery = {
  query: (text: string, values?: unknown[]) => Promise<RlsQueryResult>;
};

/** A client the harness can open, verify and close. */
export type RlsTestClient = RlsQuery & {
  connect: () => Promise<unknown>;
  end: () => Promise<void>;
};

export type CreateRlsTestClient = (config: {
  connectionString: string;
  applicationName: string;
}) => RlsTestClient;

export type RlsTestDecision =
  | { run: true; connectionString: string }
  | { run: false; reason: string };

function createDefaultClient(config: {
  connectionString: string;
  applicationName: string;
}): RlsTestClient {
  const client = new Client({
    connectionString: config.connectionString,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    statement_timeout: QUERY_TIMEOUT_MS,
    application_name: config.applicationName,
  });

  // Attach before connect(): an idle or dropped connection can emit an error
  // later, and pg treats an unhandled one as a process-level crash. Only the
  // error name and SQLSTATE are logged, never the message.
  client.on("error", (error) => {
    const code = (error as { code?: unknown }).code;
    console.error(
      "[rls-test] pg client error",
      error.name,
      typeof code === "string" ? code : "",
    );
  });

  return client;
}

/** True only for an explicit opt-in; the suite is skipped otherwise. */
export function isRlsTestEnabled(
  environment: Record<string, string | undefined> = process.env,
): boolean {
  return environment[RLS_OPT_IN_VARIABLE] === "true";
}

/**
 * True only when the suite should run: the opt-in is checked first and the
 * single RLS URL is read (and must be non-empty) only then. No other URL
 * variable is consulted. The URL is not validated here; a malformed one fails
 * in `resolveRlsTestConnection` instead of being skipped silently.
 */
export function shouldRunRlsSuite(
  environment: Record<string, string | undefined> = process.env,
): boolean {
  if (!isRlsTestEnabled(environment)) return false;

  const value = environment[RLS_TEST_URL_VARIABLE];
  return typeof value === "string" && value.trim().length > 0;
}

function assertLoopbackRlsUrl(connectionString: string): void {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    // Never forward the parser error: it can contain the URL.
    throw new RlsTestConfigError(`${RLS_TEST_URL_VARIABLE} is not a valid URL.`);
  }

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new RlsTestConfigError(`${RLS_TEST_URL_VARIABLE} must be a PostgreSQL URL.`);
  }

  // pg-connection-string copies every query parameter into the client config,
  // and a host or port parameter overrides the URL authority. Never discard
  // them silently: refuse the URL.
  if (url.search.length > 0) {
    throw new RlsTestConfigError(
      `Refusing the query string: ${RLS_TEST_URL_VARIABLE} must not carry parameters.`,
    );
  }

  if (url.hash.length > 0) {
    throw new RlsTestConfigError(
      `Refusing the fragment: ${RLS_TEST_URL_VARIABLE} must not carry a fragment.`,
    );
  }

  // Exact values, not a "contains" check: localhost, ::1 and any other host
  // are refused even though they are loopback names.
  if (url.hostname !== RLS_TEST_HOST) {
    throw new RlsTestConfigError(
      `Refusing a non-loopback host: ${RLS_TEST_URL_VARIABLE} must target ${RLS_TEST_HOST}.`,
    );
  }

  if (url.port !== String(RLS_TEST_PORT)) {
    throw new RlsTestConfigError(
      `Refusing the port: ${RLS_TEST_URL_VARIABLE} must target ${RLS_TEST_PORT}.`,
    );
  }

  const database = url.pathname.replace(/^\//, "");
  if (database !== RLS_TEST_DATABASE) {
    throw new RlsTestConfigError(
      `Refusing the database: ${RLS_TEST_URL_VARIABLE} must name ${RLS_TEST_DATABASE}.`,
    );
  }
}

/**
 * Decides whether the suite runs. Without the opt-in it reports a skip and
 * never looks at the URL. With it, the one RLS variable must be present and
 * must pass the loopback, port and database guard before any connection.
 */
export function resolveRlsTestConnection(
  environment: Record<string, string | undefined> = process.env,
): RlsTestDecision {
  if (!isRlsTestEnabled(environment)) {
    return { run: false, reason: `${RLS_OPT_IN_VARIABLE} is not "true".` };
  }

  const value = environment[RLS_TEST_URL_VARIABLE];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RlsTestConfigError(`${RLS_TEST_URL_VARIABLE} is missing.`);
  }

  assertLoopbackRlsUrl(value);
  return { run: true, connectionString: value };
}

/**
 * Proves the live session is the RLS test role on the Step 07 test database,
 * as both the current and the session user. A connection as the owner, a
 * superuser or the connector is refused here.
 */
export function assertRlsIdentity(row: Record<string, unknown> | undefined): void {
  const database = typeof row?.database_name === "string" ? row.database_name : "";
  const currentUser = typeof row?.current_user === "string" ? row.current_user : "";
  const sessionUser = typeof row?.session_user === "string" ? row.session_user : "";

  if (
    database !== RLS_TEST_DATABASE ||
    currentUser !== RLS_TEST_ROLE ||
    sessionUser !== RLS_TEST_ROLE
  ) {
    throw new RlsTestConfigError(
      `Refusing to run RLS tests: the connection must be ${RLS_TEST_ROLE} on ${RLS_TEST_DATABASE} as both current and session user.`,
    );
  }
}

/**
 * Opens and verifies the RLS test client, or returns null when the suite is
 * not opted in. Any failure closes the client before it is reported.
 */
export async function openRlsTestClient(
  options: {
    environment?: Record<string, string | undefined>;
    createClient?: CreateRlsTestClient;
  } = {},
): Promise<RlsTestClient | null> {
  const decision = resolveRlsTestConnection(options.environment ?? process.env);
  if (!decision.run) return null;

  const createClient = options.createClient ?? createDefaultClient;
  const client = createClient({
    connectionString: decision.connectionString,
    applicationName: APPLICATION_NAME,
  });

  try {
    await client.connect();
    const result = await client.query(RLS_IDENTITY_SQL);
    assertRlsIdentity(result.rows[0]);
    return client;
  } catch (error) {
    await client.end().catch(() => {});
    if (error instanceof RlsTestConfigError) throw error;
    // Keep only the SQLSTATE or system error code: a pg message can repeat
    // the host, user and database.
    const code = (error as { code?: unknown }).code;
    throw new RlsTestConfigError(
      `Could not open the local RLS test connection${typeof code === "string" ? ` (${code})` : ""}.`,
    );
  }
}

/**
 * Opens the verified client, runs `work`, and always closes the client.
 * Returns null when the suite is not opted in. If the work and the close both
 * fail, both errors are kept in an AggregateError.
 */
export async function withRlsTestClient<T>(
  options: {
    environment?: Record<string, string | undefined>;
    createClient?: CreateRlsTestClient;
  },
  work: (client: RlsTestClient) => Promise<T>,
): Promise<T | null> {
  const client = await openRlsTestClient(options);
  if (client === null) return null;

  let result: T | undefined;
  let failure: unknown;
  let failed = false;

  try {
    result = await work(client);
  } catch (error) {
    failed = true;
    failure = error;
  }

  try {
    await client.end();
  } catch (cleanupError) {
    if (failed) {
      throw new AggregateError(
        [failure, cleanupError],
        "The test failed and closing the client also failed.",
      );
    }
    throw cleanupError;
  }

  if (failed) throw failure;
  return result as T;
}

/** Sets one non-empty tenant id for this transaction only. */
export async function setTenantContext(tx: RlsQuery, orgId: string): Promise<void> {
  if (typeof orgId !== "string" || orgId.trim().length === 0) {
    throw new RlsTestConfigError("A non-empty tenant id is required.");
  }

  await tx.query(SET_TENANT_SQL, [orgId]);
}

/**
 * Runs one test in its own transaction and always rolls it back, on success
 * and on failure. Nothing a test writes survives it.
 */
export async function withRlsTransaction<T>(
  client: RlsQuery,
  work: (tx: RlsQuery) => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");

  let result: T | undefined;
  let failure: unknown;
  let failed = false;

  try {
    result = await work(client);
  } catch (error) {
    failed = true;
    failure = error;
  }

  try {
    await client.query("ROLLBACK");
  } catch (rollbackError) {
    if (failed) {
      throw new AggregateError(
        [failure, rollbackError],
        "The test failed and the rollback also failed.",
      );
    }
    throw rollbackError;
  }

  if (failed) throw failure;
  return result as T;
}

/**
 * Runs `work` under a savepoint. An expected SQL error rolls back to the
 * savepoint, so the surrounding transaction stays usable and can continue
 * with its next assertion. The original error is rethrown.
 */
export async function withSavepoint<T>(
  tx: RlsQuery,
  name: string,
  work: () => Promise<T>,
): Promise<T> {
  if (!SAVEPOINT_NAME.test(name)) {
    throw new RlsTestConfigError("Invalid savepoint name.");
  }

  await tx.query(`SAVEPOINT ${name}`);

  try {
    const result = await work();
    await tx.query(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (error) {
    try {
      await tx.query(`ROLLBACK TO SAVEPOINT ${name}`);
      await tx.query(`RELEASE SAVEPOINT ${name}`);
    } catch (cleanupError) {
      // Keep the original test error: a broken connection must not hide it.
      throw new AggregateError(
        [error, cleanupError],
        "The savepoint cleanup failed after the original error.",
      );
    }
    throw error;
  }
}
