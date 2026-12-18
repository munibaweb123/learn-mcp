/**
 * Isolated two-session concurrency harness for the Migration 0012 case-source
 * lock.
 *
 * It reads its target from .env.concurrency.migrations only (never from the
 * process environment), verifies the database and the exact 0001-0012 ledger
 * read-only, then runs one deterministic two-session scenario:
 *
 *   A: BEGIN; insert a case source (holds FOR NO KEY UPDATE on the state row)
 *   B: BEGIN; start inserting another source (blocks in the before-insert guard)
 *   A: create a decision and close the case state (no upgrade wait), then roll back
 *   B: the blocked insert completes; update the state version; roll back
 *
 * The scenario proves serialization under 0012. It does not prove that the
 * old 0011 FOR SHARE implementation deadlocked.
 *
 * Run WITHOUT --env-file: the harness reads the environment file itself.
 *
 *   node scripts/harness/run-0012-concurrency.ts \
 *     --confirmed-project gentle-wave-30714092 \
 *     --confirmed-branch <neon-branch-id> \
 *     --confirmed-database review_0012_concurrency
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { checksumSql } from "../migrate.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const ENV_FILE = path.join(REPO_ROOT, ".env.concurrency.migrations");
const MIGRATIONS_DIRECTORY = path.join(REPO_ROOT, "db", "migrations");
export const EXPECTED_PROJECT = "gentle-wave-30714092";
export const EXPECTED_DATABASE = "review_0012_concurrency";
const MIGRATION_FILENAME = /^\d{4}_[a-z0-9_]+\.sql$/;
const OBSERVER_INTERVAL_MS = 100;
const OBSERVER_TIMEOUT_MS = 5_000;
const A_LOCK_TIMEOUT = "5s";
const A_STATEMENT_TIMEOUT = "10s";
const B_LOCK_TIMEOUT = "10s";
const B_STATEMENT_TIMEOUT = "15s";
const EXPECTED_INSERT_PREFIX = "INSERT INTO identity.review_case_sources";

export type Confirmations = {
  project: string;
  branch: string;
  database: string;
};

export type MigrationRecord = {
  filename: string;
  checksum: string;
};

/** A minimal, structural database client so unit tests can mock it. */
export type QueryClient = {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type GuardFunctionRow = {
  source: string;
  security_definer: boolean;
  proconfig: string[] | null;
  public_execute: boolean;
};

export type GuardTriggerRow = {
  table_name: string;
  tgtype: number;
  enabled: string;
  function_schema: string;
  function_name: string;
  function_args: number;
};

export class HarnessError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "HarnessError";
  }
}

// ---------------------------------------------------------------------------
// Sanitized diagnostics
// ---------------------------------------------------------------------------

export function safeMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/postgres(ql)?:\/\/\S+/gi, "[redacted connection string]")
    .slice(0, 300);
}

function safeErrorName(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  return /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(error.name) ? error.name : "Error";
}

function safeErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

export function databaseFailure(stage: string, error: unknown): HarnessError {
  const detail = [safeErrorName(error), safeErrorCode(error)]
    .filter((value): value is string => value !== undefined)
    .join(" ");
  return new HarnessError(
    "DATABASE_FAILURE",
    `database ${stage} failed${detail ? ` (${detail})` : ""}`,
  );
}

// ---------------------------------------------------------------------------
// Strict environment parsing
// ---------------------------------------------------------------------------

/**
 * Read exactly one DATABASE_URL assignment from the dedicated file. It rejects
 * duplicates, other DATABASE_URL* keys, export syntax, BOM, whitespace, quotes
 * and disallowed characters, and never includes a value in an error.
 */
export function parseDatabaseUrl(bytes: Buffer): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new HarnessError("ENV_BOM", "environment file starts with a BOM");
  }

  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const text = decoder.decode(bytes);
  const valuePattern = /^[A-Za-z0-9._~:/?@!$&()*+,;=%-]+$/;
  let found: string | null = null;

  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const lineNumber = i + 1;
    let line = lines[i] ?? "";
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.trim() === "" || line.startsWith("#")) continue;

    if (/^export\s/i.test(line)) {
      const withoutExport = line.replace(/^export\s+/i, "").trimStart();
      const exportedKey = withoutExport.split("=")[0] ?? "";
      if (/^DATABASE_URL/i.test(exportedKey)) {
        throw new HarnessError(
          "ENV_EXPORT",
          `line ${lineNumber} exports a database target`,
        );
      }
      continue;
    }

    if (line !== line.trim()) {
      throw new HarnessError(
        "ENV_WHITESPACE",
        `line ${lineNumber} has surrounding whitespace`,
      );
    }

    const equals = line.indexOf("=");
    if (equals < 0) {
      if (/^DATABASE_URL/i.test(line)) {
        throw new HarnessError("ENV_MALFORMED", `line ${lineNumber} is malformed`);
      }
      continue;
    }

    const key = line.slice(0, equals);
    const value = line.slice(equals + 1);
    if (!/^DATABASE_URL/i.test(key)) continue;

    if (key !== "DATABASE_URL") {
      throw new HarnessError(
        "ENV_UNEXPECTED_TARGET",
        `line ${lineNumber} declares an unexpected database target`,
      );
    }
    if (found !== null) {
      throw new HarnessError(
        "ENV_DUPLICATE",
        `line ${lineNumber} duplicates DATABASE_URL`,
      );
    }
    if (value.length === 0) {
      throw new HarnessError("ENV_EMPTY", `line ${lineNumber} has an empty value`);
    }
    if (!valuePattern.test(value)) {
      throw new HarnessError(
        "ENV_VALUE_CHARSET",
        `line ${lineNumber} has a disallowed value character`,
      );
    }
    found = value;
  }

  if (found === null) {
    throw new HarnessError("ENV_MISSING", "DATABASE_URL is missing");
  }
  return found;
}

/**
 * Refuse to run beside any DATABASE_URL* or PG* process variable: the target
 * must come from .env.concurrency.migrations alone. Only names are reported.
 */
export function assertCleanEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): void {
  const conflicting = Object.keys(environment)
    .filter((key) => /^(DATABASE_URL|PG)/i.test(key))
    .sort();
  if (conflicting.length > 0) {
    throw new HarnessError(
      "ENV_CONFLICT",
      `conflicting environment variables are set: ${conflicting.join(", ")}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Confirmed target
// ---------------------------------------------------------------------------

export function parseConfirmationArgs(args: string[]): Confirmations {
  const known = new Set([
    "--confirmed-project",
    "--confirmed-branch",
    "--confirmed-database",
  ]);
  const values = new Map<string, string>();

  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    if (!name || !known.has(name)) {
      throw new HarnessError(
        "ARG_UNKNOWN",
        "unknown flag or unexpected positional argument",
      );
    }
    if (values.has(name)) {
      throw new HarnessError("ARG_DUPLICATE", `duplicate ${name}`);
    }
    const value = args[i + 1];
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new HarnessError("ARG_VALUE", `missing value for ${name}`);
    }
    values.set(name, value);
  }

  const project = values.get("--confirmed-project");
  const branch = values.get("--confirmed-branch");
  const database = values.get("--confirmed-database");
  if (!project || !branch || !database) {
    throw new HarnessError(
      "ARG_MISSING",
      "confirm the project, branch and database in the Neon Console and pass all three flags",
    );
  }
  if (project !== EXPECTED_PROJECT) {
    throw new HarnessError(
      "ARG_MISMATCH",
      "confirmed project does not match the expected target",
    );
  }
  if (!/^br-[a-z0-9-]+$/.test(branch)) {
    throw new HarnessError(
      "ARG_BRANCH",
      "confirmed branch is not a valid Neon branch ID",
    );
  }
  if (database !== EXPECTED_DATABASE) {
    throw new HarnessError(
      "ARG_DATABASE",
      "confirmed database does not match the expected target",
    );
  }

  return { project, branch, database };
}

export function databaseNameFromUrl(databaseUrl: string): string {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new HarnessError("DATABASE_URL", "the database URL is not valid");
  }
  const encoded = url.pathname.startsWith("/")
    ? url.pathname.slice(1)
    : url.pathname;
  if (encoded.length === 0) {
    throw new HarnessError("DATABASE_NAME", "the database URL has no database name");
  }
  let name: string;
  try {
    name = decodeURIComponent(encoded);
  } catch {
    throw new HarnessError("DATABASE_NAME", "the database name is not valid");
  }
  if (name.length === 0 || name.includes("/") || name.includes("\0")) {
    throw new HarnessError("DATABASE_NAME", "the database name is not valid");
  }
  return name;
}

export function assertConfirmedDatabase(
  database: string,
  databaseUrl: string,
): void {
  if (databaseNameFromUrl(databaseUrl) !== database) {
    throw new HarnessError(
      "ARG_DATABASE_MISMATCH",
      "confirmed database does not match the connection URL",
    );
  }
}

export function assertDirectEndpoint(databaseUrl: string): void {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new HarnessError("DATABASE_URL", "the database URL is not valid");
  }
  if (url.hostname.includes("-pooler")) {
    throw new HarnessError(
      "DATABASE_POOLED",
      "the database URL uses a pooled endpoint; use the direct endpoint",
    );
  }
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export async function loadLocalMigrations(
  directory: string = MIGRATIONS_DIRECTORY,
): Promise<MigrationRecord[]> {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  const filenames = entries
    .filter((entry) => entry.isFile() && MIGRATION_FILENAME.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  return Promise.all(
    filenames.map(async (filename) => {
      const sql = await fs.promises.readFile(path.join(directory, filename), "utf8");
      return { filename, checksum: checksumSql(sql) };
    }),
  );
}

function assertMigrationShape(migration: MigrationRecord): void {
  if (!MIGRATION_FILENAME.test(migration.filename)) {
    throw new HarnessError("LEDGER_SHAPE", "unexpected migration filename");
  }
  if (!/^[0-9a-f]{64}$/.test(migration.checksum)) {
    throw new HarnessError("LEDGER_SHAPE", "unexpected migration checksum");
  }
}

/** The database must be at exactly 0001-0012 with matching checksums. */
export function assertLedgerAt0012(
  local: MigrationRecord[],
  applied: MigrationRecord[],
): void {
  for (const migration of local) assertMigrationShape(migration);
  for (const migration of applied) assertMigrationShape(migration);

  if (applied.some((migration) => migration.filename.slice(0, 4) > "0012")) {
    throw new HarnessError(
      "LEDGER_BEYOND_0012",
      "the database has a migration after 0012",
    );
  }

  const expected = local.filter(
    (migration) =>
      migration.filename.slice(0, 4) >= "0001" &&
      migration.filename.slice(0, 4) <= "0012",
  );
  if (expected.length !== 12) {
    throw new HarnessError(
      "LOCAL_RANGE",
      "local migrations do not contain exactly 0001-0012",
    );
  }
  if (applied.length !== 12) {
    throw new HarnessError(
      "LEDGER_COUNT",
      "the migration ledger does not contain exactly 0001-0012",
    );
  }

  const appliedByName = new Map(
    applied.map((migration) => [migration.filename, migration.checksum]),
  );
  for (const migration of expected) {
    const checksum = appliedByName.get(migration.filename);
    if (checksum === undefined) {
      throw new HarnessError(
        "LEDGER_MISSING",
        `migration ${migration.filename} is not recorded`,
      );
    }
    if (checksum !== migration.checksum) {
      throw new HarnessError(
        "LEDGER_CHECKSUM",
        `migration ${migration.filename} checksum does not match the local file`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Read-only inspection
// ---------------------------------------------------------------------------

export async function readOnlyInspection(
  client: QueryClient,
  work: () => Promise<void>,
): Promise<void> {
  try {
    await client.query("BEGIN READ ONLY");
  } catch (error) {
    throw databaseFailure("preflight", error);
  }

  let original: HarnessError | undefined;
  try {
    await work();
  } catch (error) {
    original = error instanceof HarnessError ? error : databaseFailure("preflight", error);
  }

  let rollbackFailure: HarnessError | null = null;
  try {
    await client.query("ROLLBACK");
  } catch (error) {
    rollbackFailure = databaseFailure("rollback", error);
  }

  if (original !== undefined) {
    if (rollbackFailure !== null) {
      console.error(`[concurrency] ${rollbackFailure.message}`);
    }
    throw original;
  }
  if (rollbackFailure !== null) throw rollbackFailure;
}

// ---------------------------------------------------------------------------
// Observer
// ---------------------------------------------------------------------------

/**
 * Poll pg_stat_activity until the target backend is active, waiting on a lock,
 * and running the expected statement. Bounded by a timeout; never relies on
 * elapsed time alone.
 */
export async function waitForLockWait(
  observer: QueryClient,
  pid: number,
  expectedPrefix: string,
  timeoutMs: number = OBSERVER_TIMEOUT_MS,
  intervalMs: number = OBSERVER_INTERVAL_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await observer.query(
      "SELECT state, wait_event_type, query FROM pg_stat_activity WHERE pid = $1",
      [pid],
    );
    const row = result.rows[0];
    const query = row?.query === undefined ? "" : String(row.query).trimStart();
    if (
      row?.state === "active" &&
      row?.wait_event_type === "Lock" &&
      query.startsWith(expectedPrefix)
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new HarnessError(
    "OBSERVER_TIMEOUT",
    "the second session was not observed waiting on the expected lock",
  );
}

/** Confirm the second session is still waiting (used after A's update). */
export async function assertStillWaiting(
  observer: QueryClient,
  pid: number,
  expectedPrefix: string,
): Promise<void> {
  const result = await observer.query(
    "SELECT state, wait_event_type, query FROM pg_stat_activity WHERE pid = $1",
    [pid],
  );
  const row = result.rows[0];
  const query = row?.query === undefined ? "" : String(row.query).trimStart();
  if (
    row?.state !== "active" ||
    row?.wait_event_type !== "Lock" ||
    !query.startsWith(expectedPrefix)
  ) {
    throw new HarnessError(
      "NOT_WAITING",
      "the second session was no longer waiting after the first session's update",
    );
  }
}

// ---------------------------------------------------------------------------
// Live 0012 schema integrity
// ---------------------------------------------------------------------------

/**
 * Remove SQL line comments, block comments (including nested ones) and
 * single-quoted string literals so a lock-clause search cannot match
 * commented-out or quoted text. The input is pg_proc.prosrc, the function body
 * without its outer dollar-quote delimiters. Inner dollar-quoted literals are
 * not stripped; the inspected function contains none.
 */
export function stripSqlCommentsAndStrings(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "-" && next === "-") {
      while (i < source.length && source[i] !== "\n") i += 1;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      // PostgreSQL block comments nest: track the depth until it returns to 0.
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          i += 2;
          continue;
        }
        if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          i += 2;
          continue;
        }
        i += 1;
      }
      out += " ";
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < source.length) {
        if (source[i] === "'" && source[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (source[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function evaluateGuardFunction(rows: readonly GuardFunctionRow[]): string[] {
  if (rows.length === 0) return ["missing function: identity.assert_case_sources_case_open()"];
  if (rows.length > 1) {
    return ["duplicate or ambiguous function: identity.assert_case_sources_case_open()"];
  }
  const row = rows[0];
  if (row === undefined) return [];
  const reasons: string[] = [];
  const executable = stripSqlCommentsAndStrings(row.source);

  if (!/\bFOR\s+NO\s+KEY\s+UPDATE\b/i.test(executable)) {
    reasons.push("the function has no FOR NO KEY UPDATE lock clause");
  }
  if (/\bFOR\s+SHARE\b/i.test(executable)) {
    reasons.push("the function still has an executable FOR SHARE lock clause");
  }
  if (row.security_definer) {
    reasons.push("the function is SECURITY DEFINER, expected SECURITY INVOKER");
  }
  if (!(row.proconfig ?? []).includes("search_path=pg_catalog")) {
    reasons.push("the function does not set search_path=pg_catalog");
  }
  if (row.public_execute) {
    reasons.push("PUBLIC can execute identity.assert_case_sources_case_open()");
  }
  return reasons;
}

export function evaluateGuardTrigger(rows: readonly GuardTriggerRow[]): string[] {
  if (rows.length === 0) return ["missing trigger: review_case_sources_open"];
  if (rows.length > 1) return ["duplicate or ambiguous trigger: review_case_sources_open"];
  const row = rows[0];
  if (row === undefined) return [];
  const reasons: string[] = [];

  if (row.table_name !== "review_case_sources") {
    reasons.push("the trigger is not on identity.review_case_sources");
  }
  const before = (row.tgtype & 2) !== 0;
  const insert = (row.tgtype & 4) !== 0;
  const update = (row.tgtype & 16) !== 0;
  const del = (row.tgtype & 8) !== 0;
  const instead = (row.tgtype & 64) !== 0;
  const rowLevel = (row.tgtype & 1) !== 0;
  if (!before || !rowLevel) reasons.push("the trigger is not BEFORE row-level");
  if (!insert || update || del) reasons.push("the trigger events are not exactly INSERT");
  if (instead) reasons.push("the trigger is INSTEAD OF");
  if (row.enabled !== "O") reasons.push(`the trigger is not enabled (tgenabled=${row.enabled})`);
  if (row.function_schema !== "identity" || row.function_name !== "assert_case_sources_case_open") {
    reasons.push(
      `the trigger invokes ${row.function_schema}.${row.function_name}, not identity.assert_case_sources_case_open`,
    );
  }
  if (row.function_args !== 0) {
    reasons.push("the trigger function is not zero-argument");
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function hexDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function main(): Promise<void> {
  const confirmations = parseConfirmationArgs(process.argv.slice(2));
  assertCleanEnvironment();

  if (!fs.existsSync(ENV_FILE)) {
    throw new HarnessError(
      "MISSING_PATH",
      `required path is missing: ${path.basename(ENV_FILE)}`,
    );
  }

  const databaseUrl = parseDatabaseUrl(fs.readFileSync(ENV_FILE));
  assertConfirmedDatabase(confirmations.database, databaseUrl);
  assertDirectEndpoint(databaseUrl);
  const localMigrations = await loadLocalMigrations();

  const clientA = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5_000,
    query_timeout: 30_000,
    statement_timeout: 30_000,
    application_name: "learn-mcp-0012-concurrency-a",
  });
  let clientB: Client | null = null;
  let aConnected = false;
  let bConnected = false;
  let aInTransaction = false;
  let bInTransaction = false;
  let pendingInsert: Promise<unknown> | null = null;
  let setupCommitted = false;

  try {
    await clientA.connect();
    aConnected = true;

    await readOnlyInspection(clientA as unknown as QueryClient, async () => {
      const identity = await clientA.query(
        "SELECT current_database() AS database",
      );
      const liveDatabase = identity.rows[0]?.database;
      if (typeof liveDatabase !== "string" || liveDatabase !== confirmations.database) {
        throw new HarnessError(
          "DATABASE_MISMATCH",
          "the confirmed database does not match the live database",
        );
      }
      const ledger = await clientA.query(
        'SELECT "filename", "checksum" FROM "schema_migrations" ORDER BY "filename"',
      );
      assertLedgerAt0012(
        localMigrations,
        ledger.rows.map((row) => ({
          filename: String(row.filename),
          checksum: String(row.checksum),
        })),
      );

      const guardFunctions = await clientA.query(
        `SELECT p.prosrc AS source,
                p.prosecdef AS security_definer,
                p.proconfig,
                EXISTS (
                  SELECT 1
                  FROM aclexplode(
                    COALESCE(p.proacl, acldefault('f', p.proowner))
                  ) AS acl
                  WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
                ) AS public_execute
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'identity'
           AND p.proname = 'assert_case_sources_case_open'
           AND p.pronargs = 0`,
      );
      const guardFunctionReasons = evaluateGuardFunction(
        guardFunctions.rows.map((row) => ({
          source: String(row.source),
          security_definer: row.security_definer === true,
          proconfig: Array.isArray(row.proconfig)
            ? row.proconfig.map(String)
            : null,
          public_execute: row.public_execute === true,
        })),
      );
      if (guardFunctionReasons.length > 0) {
        throw new HarnessError("CATALOG_GUARD_FUNCTION", guardFunctionReasons.join("; "));
      }

      const guardTriggers = await clientA.query(
        `SELECT c.relname AS table_name,
                t.tgtype,
                t.tgenabled AS enabled,
                pn.nspname AS function_schema,
                p.proname AS function_name,
                p.pronargs::int AS function_args
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_proc p ON p.oid = t.tgfoid
         JOIN pg_namespace pn ON pn.oid = p.pronamespace
         WHERE n.nspname = 'identity'
           AND c.relname = 'review_case_sources'
           AND t.tgname = 'review_case_sources_open'`,
      );
      const guardTriggerReasons = evaluateGuardTrigger(
        guardTriggers.rows.map((row) => ({
          table_name: String(row.table_name),
          tgtype: Number(row.tgtype),
          enabled: String(row.enabled),
          function_schema: String(row.function_schema),
          function_name: String(row.function_name),
          function_args: Number(row.function_args),
        })),
      );
      if (guardTriggerReasons.length > 0) {
        throw new HarnessError("CATALOG_GUARD_TRIGGER", guardTriggerReasons.join("; "));
      }
    });

    // Committed fixture: it must be visible to both sessions.
    await clientA.query("BEGIN");
    aInTransaction = true;
    const orgId = `review-concurrency-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
    const caseResult = await clientA.query(
      `INSERT INTO identity.review_cases (org_id, candidate_key, candidate_key_version)
       VALUES ($1, $2, 'customer-v1')
       RETURNING case_id::text AS case_id`,
      [orgId, `review:case:${orgId}`],
    );
    const caseId = String(caseResult.rows[0]?.case_id);
    await clientA.query(
      `INSERT INTO identity.review_case_state (org_id, case_id)
       VALUES ($1, $2)`,
      [orgId, caseId],
    );
    const lineA = -Math.floor(Date.now() * 1_000) - 1;
    const lineB = lineA - 1;
    await clientA.query(
      `INSERT INTO staging.sales_lines
         (org_id, line_id, order_id, order_date, customer_name, customer_email,
          customer_city, unit_price, quantity)
       VALUES ($1, $2, $3, DATE '2026-01-01', 'Review User',
               'review@example.invalid', 'Review City', 10.00, 1),
              ($1, $4, $5, DATE '2026-01-01', 'Review User',
               'review@example.invalid', 'Review City', 10.00, 1)`,
      [orgId, lineA, `CONCURRENCY-A-${orgId}`, lineB, `CONCURRENCY-B-${orgId}`],
    );
    const sourceAResult = await clientA.query(
      `INSERT INTO identity.identity_sources
         (org_id, entity_type, source_table, source_line_id, source_product_index,
          candidate_key, candidate_key_version, display_values, provenance)
       VALUES ($1, 'customer', 'staging.sales_lines', $2, NULL,
               'review:customer', 'customer-v1', '{}'::jsonb, '{}'::jsonb)
       RETURNING source_id::text AS source_id`,
      [orgId, lineA],
    );
    const sourceBResult = await clientA.query(
      `INSERT INTO identity.identity_sources
         (org_id, entity_type, source_table, source_line_id, source_product_index,
          candidate_key, candidate_key_version, display_values, provenance)
       VALUES ($1, 'customer', 'staging.sales_lines', $2, NULL,
               'review:customer', 'customer-v1', '{}'::jsonb, '{}'::jsonb)
       RETURNING source_id::text AS source_id`,
      [orgId, lineB],
    );
    const sourceA = String(sourceAResult.rows[0]?.source_id);
    const sourceB = String(sourceBResult.rows[0]?.source_id);
    await clientA.query("COMMIT");
    aInTransaction = false;
    setupCommitted = true;

    clientB = new Client({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 5_000,
      query_timeout: 30_000,
      statement_timeout: 30_000,
      application_name: "learn-mcp-0012-concurrency-b",
    });
    await clientB.connect();
    bConnected = true;
    const pidResult = await clientB.query("SELECT pg_backend_pid() AS pid");
    const pidB = Number(pidResult.rows[0]?.pid);

    // Transaction A: take the state-row lock through the real trigger.
    await clientA.query("BEGIN");
    aInTransaction = true;
    await clientA.query(`SET LOCAL lock_timeout = '${A_LOCK_TIMEOUT}'`);
    await clientA.query(`SET LOCAL statement_timeout = '${A_STATEMENT_TIMEOUT}'`);
    await clientA.query(
      `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
       VALUES ($1, $2, $3)`,
      [orgId, caseId, sourceA],
    );

    // Transaction B: start the insert and keep the original promise.
    await clientB.query("BEGIN");
    bInTransaction = true;
    await clientB.query(`SET LOCAL lock_timeout = '${B_LOCK_TIMEOUT}'`);
    await clientB.query(`SET LOCAL statement_timeout = '${B_STATEMENT_TIMEOUT}'`);
    pendingInsert = clientB.query(
      `INSERT INTO identity.review_case_sources (org_id, case_id, source_id)
       VALUES ($1, $2, $3)`,
      [orgId, caseId, sourceB],
    );
    // Mark the rejection handled without replacing the original promise.
    pendingInsert.catch(() => {});

    await waitForLockWait(clientA as unknown as QueryClient, pidB, EXPECTED_INSERT_PREFIX);

    // A creates a decision and closes the state while B is blocked.
    const key = hexDigest(`${orgId}:reservation`);
    const requestHash = hexDigest(`${orgId}:request`);
    await clientA.query(
      `INSERT INTO identity.idempotency_keys (org_id, key_digest, request_hash, operation)
       VALUES ($1, $2, $3, 'no_merge')`,
      [orgId, key, requestHash],
    );
    const decisionResult = await clientA.query(
      `INSERT INTO identity.review_decisions
         (org_id, case_id, decision_type, target_customer_id, idempotency_key_digest,
          expected_version, supersedes_decision_id, reason, decided_by, role_snapshot,
          auth_checked_at)
       VALUES ($1, $2, 'no_merge', NULL, $3, 0, NULL, 'concurrency test',
               'user-test', 'admin', now())
       RETURNING decision_id::text AS decision_id`,
      [orgId, caseId, key],
    );
    const decisionId = String(decisionResult.rows[0]?.decision_id);
    await clientA.query(
      `INSERT INTO identity.review_decision_cases (org_id, decision_id, case_id)
       VALUES ($1, $2, $3)`,
      [orgId, decisionId, caseId],
    );
    await clientA.query(
      `UPDATE identity.review_case_state
       SET status = 'no_merge', effective_decision_id = $3
       WHERE org_id = $1 AND case_id = $2`,
      [orgId, caseId, decisionId],
    );
    await assertStillWaiting(clientA as unknown as QueryClient, pidB, EXPECTED_INSERT_PREFIX);

    // Release the lock; B must now complete.
    await clientA.query("ROLLBACK");
    aInTransaction = false;

    const insert = pendingInsert;
    pendingInsert = null;
    try {
      await insert;
    } catch (error) {
      throw new HarnessError("B_INSERT_FAILED", safeMessage(error));
    }

    await clientB.query(
      `UPDATE identity.review_case_state
       SET version = version + 1
       WHERE org_id = $1 AND case_id = $2`,
      [orgId, caseId],
    );
    await clientB.query("ROLLBACK");
    bInTransaction = false;

    console.log("concurrency check passed: B waited, A updated, A released, B completed");
  } finally {
    // Release any lock before waiting for the pending insert.
    if (aInTransaction) {
      try {
        await clientA.query("ROLLBACK");
      } catch (error) {
        console.error(`[concurrency] ${databaseFailure("rollback", error).message}`);
      }
      aInTransaction = false;
    }
    if (pendingInsert) {
      await pendingInsert.catch(() => {});
      pendingInsert = null;
    }
    if (clientB) {
      if (bInTransaction) {
        try {
          await clientB.query("ROLLBACK");
        } catch (error) {
          console.error(`[concurrency] ${databaseFailure("rollback", error).message}`);
        }
        bInTransaction = false;
      }
      if (bConnected) {
        try {
          await clientB.end();
        } catch (error) {
          console.error(`[concurrency] ${databaseFailure("close", error).message}`);
        }
      }
    }
    if (aConnected) {
      try {
        await clientA.end();
      } catch (error) {
        console.error(`[concurrency] ${databaseFailure("close", error).message}`);
      }
    }
    if (setupCommitted) {
      console.error(
        "[concurrency] committed fixture rows remain; discard the disposable branch",
      );
    }
  }
}

async function runCli(): Promise<void> {
  try {
    await main();
  } catch (error) {
    console.error(`[concurrency] ${safeMessage(error)}`);
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) await runCli();
