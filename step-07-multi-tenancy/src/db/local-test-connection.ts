/**
 * A strict guard for the disposable local PostgreSQL used by migration
 * integration tests. It never opens a connection; it only validates the URL.
 *
 * Only an explicit loopback host is accepted, so a Neon branch, a Hyperdrive
 * endpoint or any other remote database is rejected even if its name contains
 * "test". A Hyperdrive connection string points at its origin host in
 * deployment (Neon), so the loopback allowlist rejects it too.
 */

export class LocalTestConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalTestConnectionError";
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Parses DATABASE_URL_LOCAL_TEST and proves it can only reach loopback.
 * Errors never repeat the URL or its parts.
 */
export function parseLocalTestConnection(connectionString: string | undefined): URL {
  if (typeof connectionString !== "string" || connectionString.trim().length === 0) {
    throw new LocalTestConnectionError("DATABASE_URL_LOCAL_TEST is missing.");
  }

  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new LocalTestConnectionError(
      "DATABASE_URL_LOCAL_TEST is not a valid URL.",
    );
  }

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new LocalTestConnectionError(
      "DATABASE_URL_LOCAL_TEST must be a PostgreSQL URL.",
    );
  }

  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new LocalTestConnectionError(
      "Refusing a non-local database host; use 127.0.0.1, localhost or ::1.",
    );
  }

  if (url.pathname.replace(/^\//, "").length === 0) {
    throw new LocalTestConnectionError(
      "DATABASE_URL_LOCAL_TEST has no database name.",
    );
  }

  return url;
}
