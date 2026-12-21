/**
 * The one connection migration integration tests may use locally.
 *
 * It reads only DATABASE_URL_LOCAL_TEST and validates it with the same
 * loopback guard the Worker's local-test migration target uses. There is no
 * fallback: DATABASE_URL_TEST, development and production are never read, so a
 * stray remote value cannot make a local test touch a shared database.
 *
 * This module never opens a connection. It returns a string (or undefined, so
 * a suite can skip), and the test that uses it decides when to connect.
 */
import { parseLocalTestConnection } from "../../src/db/local-test-connection.ts";

/** The dedicated local test database. The name is the committed identity. */
export const LOCAL_TEST_DATABASE = "learn_mcp_step07_test";

/** A refused local-test value. Messages never repeat the value or its parts. */
export class LocalTestDatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalTestDatabaseError";
  }
}

/**
 * Reads DATABASE_URL_LOCAL_TEST, or returns undefined when it is absent so the
 * suite can skip.
 *
 * A present value must be a PostgreSQL URL on a loopback host and must name
 * exactly LOCAL_TEST_DATABASE; otherwise this throws before any connection.
 */
export function localTestConnectionString(
  environment: Record<string, string | undefined> = process.env,
): string | undefined {
  const value = environment.DATABASE_URL_LOCAL_TEST;
  if (typeof value !== "string" || value.trim().length === 0) return undefined;

  let url: URL;
  try {
    url = parseLocalTestConnection(value);
  } catch {
    // Fixed message: never the URL, host, user or password.
    throw new LocalTestDatabaseError(
      "DATABASE_URL_LOCAL_TEST is not a valid loopback PostgreSQL URL.",
    );
  }

  const database = url.pathname.replace(/^\//, "");
  if (database !== LOCAL_TEST_DATABASE) {
    throw new LocalTestDatabaseError(
      `DATABASE_URL_LOCAL_TEST must name the ${LOCAL_TEST_DATABASE} database.`,
    );
  }

  // Trimmed for the client, but never otherwise rewritten.
  return value.trim();
}
