import { Client } from "pg";
import { safeDatabaseLogFields, toDatabaseError } from "./errors.ts";

const CONNECTION_TIMEOUT_MS = 5_000;
const QUERY_TIMEOUT_MS = 10_000;

/**
 * Runs one operation with one short-lived Postgres client.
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
    application_name: "learn-mcp-step-05",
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
