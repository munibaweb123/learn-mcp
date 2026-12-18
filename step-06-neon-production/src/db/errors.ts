/**
 * Safe database errors.
 *
 * Raw `pg` errors can contain SQL, parameter values, host names or connection
 * details. They stay inside this module: callers get a fixed message, and logs
 * get only a small, non-sensitive summary.
 */

export type DatabaseErrorKind = "configuration" | "connection" | "query";

const MESSAGES: Record<DatabaseErrorKind, string> = {
  configuration:
    "The business database is not configured correctly. Contact the server administrator.",
  connection: "Could not connect to the business database. Try again in a moment.",
  query:
    "The business database could not complete that request. Nothing was changed. Try again in a moment.",
};

export class DatabaseError extends Error {
  readonly kind: DatabaseErrorKind;
  /** PostgreSQL's short error code, if one was present. Never a message or SQL. */
  readonly code: string | undefined;

  constructor(kind: DatabaseErrorKind, code?: string) {
    super(MESSAGES[kind]);
    this.name = "DatabaseError";
    this.kind = kind;
    this.code = code;
  }
}

function safeErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }

  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** Converts any thrown value into a message that is safe to show to a user. */
export function toDatabaseError(
  error: unknown,
  kind: DatabaseErrorKind = "query",
): DatabaseError {
  if (error instanceof DatabaseError) return error;
  return new DatabaseError(kind, safeErrorCode(error));
}

/** The only database error details that may be written to a log. */
export function safeDatabaseLogFields(error: unknown): {
  name: string;
  code?: string;
} {
  const name = error instanceof Error ? error.name : "UnknownError";
  const code = safeErrorCode(error);

  return code === undefined ? { name } : { name, code };
}
