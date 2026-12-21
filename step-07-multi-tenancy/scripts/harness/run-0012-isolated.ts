/**
 * Isolated harness for the migration 0012 integration suite.
 *
 * It never modifies the parent shell environment or the repository test file.
 * It parses .env.migrations with one strict parser, rejects conflicting PG*
 * variables, copies the 0012 suite into an owned temporary directory with
 * exactly one ".skip" removed, runs read-only preflight checks against the
 * confirmed database, and only then launches Vitest. It never applies
 * migrations.
 *
 * Usage (after confirming the target in the Neon Console):
 *   node scripts/harness/run-0012-isolated.ts \
 *     --confirmed-project gentle-wave-30714092 \
 *     --confirmed-branch <neon-branch-id> \
 *     --confirmed-database review_0012_validation
 */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { checksumSql } from "../migrate.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const ENV_FILE = path.join(REPO_ROOT, ".env.migrations");
const SOURCE_TEST = path.join(
  REPO_ROOT,
  "test",
  "migrations",
  "0012.integration.test.ts",
);
const MIGRATIONS_DIRECTORY = path.join(REPO_ROOT, "db", "migrations");
const VITEST = path.join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
const VITEST_CONFIG = path.join(REPO_ROOT, "vitest.migrations.config.ts");
const REPO_NODE_MODULES = path.join(REPO_ROOT, "node_modules");
const PACKAGE_JSON = '{ "type": "module" }';
export const EXPECTED_PROJECT = "gentle-wave-30714092";
export const EXPECTED_DATABASE = "review_0012_validation";
const TEMP_PREFIX = "learn-mcp-0012-";
const TEST_FILENAME = "0012.integration.test.ts";
const TEST_TIMEOUT = "30000";
const MIGRATION_FILENAME = /^\d{4}_[a-z0-9_]+\.sql$/;
const SKIP_MARKER = "describe.skip(";

/** pg_trigger tgtype bits. AFTER is the absence of BEFORE and INSTEAD. */
const TRIGGER_TYPE = {
  ROW: 1,
  BEFORE: 2,
  INSERT: 4,
  DELETE: 8,
  UPDATE: 16,
  TRUNCATE: 32,
  INSTEAD: 64,
} as const;

export type MigrationRecord = {
  filename: string;
  checksum: string;
};

/** A minimal, structural database client so unit tests can mock it. */
export type PreflightClient = {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type Confirmations = {
  project: string;
  branch: string;
  database: string;
};

export type TriggerTiming = "BEFORE" | "AFTER";
export type TriggerEvent = "INSERT" | "UPDATE" | "DELETE";

export type TriggerExpectation = {
  name: string;
  table: string;
  function_name: string;
  timing: TriggerTiming;
  events: TriggerEvent[];
  deferrable: boolean;
  initiallyDeferred: boolean;
};

export type TriggerRow = {
  tgname: string;
  table_name: string;
  tgtype: number;
  tgdeferrable: boolean;
  tginitdeferred: boolean;
};

export type TriggerIdentityRow = {
  tgname: string;
  function_schema: string;
  function_name: string;
  function_args: number;
  enabled: string;
};

export type TablePresenceRow = {
  name: string;
  present: boolean;
  relkind: string | null;
};

export type TableCount = {
  name: string;
  rows: number;
};

export type SequenceValue = {
  name: string;
  last_value: string | null;
};

export type Declarative0010State = {
  column_present: boolean;
  new_fk_present: boolean;
  old_fk_present: boolean;
  old_trigger_present: boolean;
  old_function_present: boolean;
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
// Required 0012 objects
// ---------------------------------------------------------------------------

export const REQUIRED_0012_FUNCTIONS = [
  "identity.assert_idempotency_final()",
  "identity.assert_decision_reservation_succeeded()",
  "identity.assert_case_state_coverage()",
  "identity.assert_case_state_consistency()",
  "identity.assert_supersession_projection()",
  "identity.assert_resolution_not_superseded()",
  "identity.assert_decision_integrity()",
  "identity.assert_distinct_partitions()",
  "identity.assert_partial_for_org(text)",
  "identity.assert_partial_confirmation()",
  "identity.assert_open_case_guard_for_org(text)",
  "identity.assert_open_case_guard()",
  "identity.assert_case_sources_case_open()",
  "identity.assert_decision_child_open_reservation()",
] as const;

/** Every table the 0012 integration suite reads or writes. */
export const REQUIRED_0012_TABLES = [
  "identity.customers",
  "identity.idempotency_keys",
  "identity.identity_sources",
  "identity.review_case_sources",
  "identity.review_case_state",
  "identity.review_cases",
  "identity.review_decision_cases",
  "identity.review_decision_residuals",
  "identity.review_decision_sources",
  "identity.review_decisions",
  "identity.review_open_case_sources",
  "staging.sales_lines",
] as const;

const deferred = (
  name: string,
  table: string,
  events: TriggerEvent[],
  functionName: string,
): TriggerExpectation => ({
  name,
  table,
  function_name: functionName,
  timing: "AFTER",
  events,
  deferrable: true,
  initiallyDeferred: true,
});

/** The 0008 deferred triggers that remain deferred at 0012. */
export const REQUIRED_0012_DEFERRED_TRIGGERS: readonly TriggerExpectation[] = [
  deferred("idempotency_keys_final_at_commit", "idempotency_keys", ["INSERT", "UPDATE"], "assert_idempotency_final"),
  deferred("review_decisions_reservation_succeeded", "review_decisions", ["INSERT"], "assert_decision_reservation_succeeded"),
  deferred("review_cases_have_state", "review_cases", ["INSERT"], "assert_case_state_coverage"),
  deferred("review_case_state_coverage", "review_case_state", ["UPDATE", "DELETE"], "assert_case_state_coverage"),
  deferred("review_case_state_consistency", "review_case_state", ["INSERT", "UPDATE"], "assert_case_state_consistency"),
  deferred("review_decision_supersession_projection", "review_decisions", ["INSERT"], "assert_supersession_projection"),
  deferred("customer_resolutions_not_superseded", "customer_resolutions", ["INSERT", "UPDATE"], "assert_resolution_not_superseded"),
  deferred("review_decision_integrity", "review_decisions", ["INSERT"], "assert_decision_integrity"),
  deferred("review_distinct_partitions", "review_decisions", ["INSERT"], "assert_distinct_partitions"),
  deferred("review_partial_from_decisions", "review_decisions", ["INSERT"], "assert_partial_confirmation"),
  deferred("review_partial_from_decision_cases", "review_decision_cases", ["INSERT"], "assert_partial_confirmation"),
  deferred("review_partial_from_residuals", "review_decision_residuals", ["INSERT", "DELETE"], "assert_partial_confirmation"),
  deferred("review_partial_from_case_state", "review_case_state", ["INSERT", "UPDATE", "DELETE"], "assert_partial_confirmation"),
  deferred("review_partial_from_guard", "review_open_case_sources", ["INSERT", "UPDATE", "DELETE"], "assert_partial_confirmation"),
  deferred("review_partial_from_case_sources", "review_case_sources", ["INSERT"], "assert_partial_confirmation"),
  deferred("review_guard_from_guard", "review_open_case_sources", ["INSERT", "UPDATE", "DELETE"], "assert_open_case_guard"),
  deferred("review_guard_from_case_state", "review_case_state", ["INSERT", "UPDATE", "DELETE"], "assert_open_case_guard"),
  deferred("review_guard_from_case_sources", "review_case_sources", ["INSERT"], "assert_open_case_guard"),
];

/** Immediate triggers: the case-open guard (0011) and the two reservation guards. */
export const REQUIRED_0012_BEFORE_INSERT_TRIGGERS: readonly TriggerExpectation[] = [
  {
    name: "review_case_sources_open",
    table: "review_case_sources",
    function_name: "assert_case_sources_case_open",
    timing: "BEFORE",
    events: ["INSERT"],
    deferrable: false,
    initiallyDeferred: false,
  },
  {
    name: "review_decision_sources_open_reservation",
    table: "review_decision_sources",
    function_name: "assert_decision_child_open_reservation",
    timing: "BEFORE",
    events: ["INSERT"],
    deferrable: false,
    initiallyDeferred: false,
  },
  {
    name: "review_decision_cases_open_reservation",
    table: "review_decision_cases",
    function_name: "assert_decision_child_open_reservation",
    timing: "BEFORE",
    events: ["INSERT"],
    deferrable: false,
    initiallyDeferred: false,
  },
];

export const REQUIRED_0012_APPEND_ONLY_TRIGGERS: readonly TriggerExpectation[] = [
  {
    name: "review_cases_append_only",
    table: "review_cases",
    function_name: "review_history_append_only",
    timing: "BEFORE",
    events: ["UPDATE", "DELETE"],
    deferrable: false,
    initiallyDeferred: false,
  },
  {
    name: "review_case_sources_append_only",
    table: "review_case_sources",
    function_name: "review_history_append_only",
    timing: "BEFORE",
    events: ["UPDATE", "DELETE"],
    deferrable: false,
    initiallyDeferred: false,
  },
];

export const REQUIRED_0012_TRIGGERS: readonly TriggerExpectation[] = [
  ...REQUIRED_0012_DEFERRED_TRIGGERS,
  ...REQUIRED_0012_BEFORE_INSERT_TRIGGERS,
  ...REQUIRED_0012_APPEND_ONLY_TRIGGERS,
];

// ---------------------------------------------------------------------------
// Failure collection
// ---------------------------------------------------------------------------

const failures: Failure[] = [];
let vitestLaunched = false;
let vitestExitCode: number | null = null;

let tempDir: string | null = null;
let markerPath: string | null = null;
let markerContent: string | null = null;
let junctionPath: string | null = null;
let junctionCreated = false;
let tempTestPath: string | null = null;
let expectedCopy: string | null = null;
let sourceHash: string | null = null;
let parentState:
  | "PENDING"
  | "DELETED"
  | "ABSENT"
  | "PRESERVED"
  | "CLEANUP_FAILED"
  | "ABSENCE_UNVERIFIED" = "PENDING";

type Failure = {
  operation: string;
  category: string;
  message: string;
  vitestLaunched: boolean;
  vitestExitCode: number | null;
};

function recordFailure(
  operation: string,
  category: string,
  error: unknown,
): void {
  try {
    failures.push({
      operation,
      category,
      message: safeMessage(error),
      vitestLaunched,
      vitestExitCode,
    });
  } catch {
    console.error(`[HARNESS] could not record failure for ${operation}`);
  }
}

function runIsolated(
  operation: string,
  category: string,
  action: () => void,
): void {
  try {
    action();
  } catch (error) {
    recordFailure(operation, category, error);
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

export type DatabaseFailureStage =
  | "connection"
  | "preflight"
  | "rollback"
  | "close";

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

/** A fixed, connection-detail-free description of a database failure. */
export function databaseFailure(
  stage: DatabaseFailureStage,
  error: unknown,
): HarnessError {
  const detail = [safeErrorName(error), safeErrorCode(error)]
    .filter((value): value is string => value !== undefined)
    .join(" ");

  return new HarnessError(
    "DATABASE_FAILURE",
    `database ${stage} failed${detail ? ` (${detail})` : ""}`,
  );
}

// ---------------------------------------------------------------------------
// Strict .env.migrations parsing
// ---------------------------------------------------------------------------

/**
 * One authoritative parser for .env.migrations. It accepts only the narrow
 * grammar the harness documents and never includes a line value in an error.
 */
export function parseDatabaseUrlTest(bytes: Buffer): string {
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

    if (key !== "DATABASE_URL_TEST") {
      throw new HarnessError(
        "ENV_UNEXPECTED_TARGET",
        `line ${lineNumber} declares an unexpected database target`,
      );
    }
    if (found !== null) {
      throw new HarnessError(
        "ENV_DUPLICATE",
        `line ${lineNumber} duplicates DATABASE_URL_TEST`,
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
    throw new HarnessError("ENV_MISSING", "DATABASE_URL_TEST is missing");
  }
  return found;
}

/**
 * Refuse to run beside libpq environment variables that could redirect the
 * connection. Only variable names are reported, never values.
 */
export function assertNoPgEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): void {
  const conflicting = Object.keys(environment)
    .filter((key) => /^PG/i.test(key))
    .sort();
  if (conflicting.length > 0) {
    throw new HarnessError(
      "PG_ENVIRONMENT",
      `conflicting PG* environment variables are set: ${conflicting.join(", ")}`,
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

/**
 * The database component of the connection URL, percent-decoded. Error
 * messages are fixed and never include the URL or the parsed name.
 */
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

/** Reject a pooled Neon endpoint; migrations use the direct endpoint. */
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
// Local migrations and ledger
// ---------------------------------------------------------------------------

/** Load the local migration files and their runner-compatible checksums. */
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
    throw new HarnessError(
      "LEDGER_SHAPE",
      "the migration ledger contains an unexpected filename",
    );
  }
  if (!/^[0-9a-f]{64}$/.test(migration.checksum)) {
    throw new HarnessError(
      "LEDGER_SHAPE",
      "the migration ledger contains an unexpected checksum",
    );
  }
}

/**
 * The database must be at exactly 0001-0012: every recorded migration is in
 * that range with an unchanged checksum, and nothing later is recorded.
 */
export function assertLedgerAt0012(
  local: MigrationRecord[],
  applied: MigrationRecord[],
): void {
  for (const migration of local) assertMigrationShape(migration);
  for (const migration of applied) assertMigrationShape(migration);

  const beyond = applied.filter(
    (migration) => migration.filename.slice(0, 4) > "0012",
  );
  if (beyond.length > 0) {
    throw new HarnessError(
      "LEDGER_BEYOND_0012",
      "the database has a migration after 0012; use a database at exactly 0001-0012",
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
// Object evaluation
// ---------------------------------------------------------------------------

export function decodeTriggerType(tgtype: number): {
  timing: TriggerTiming | "INSTEAD";
  events: TriggerEvent[];
  row: boolean;
} {
  const events: TriggerEvent[] = [];
  if ((tgtype & TRIGGER_TYPE.INSERT) !== 0) events.push("INSERT");
  if ((tgtype & TRIGGER_TYPE.UPDATE) !== 0) events.push("UPDATE");
  if ((tgtype & TRIGGER_TYPE.DELETE) !== 0) events.push("DELETE");

  // AFTER is not a bit: it is the absence of BEFORE and INSTEAD.
  const timing: TriggerTiming | "INSTEAD" =
    (tgtype & TRIGGER_TYPE.BEFORE) !== 0
      ? "BEFORE"
      : (tgtype & TRIGGER_TYPE.INSTEAD) !== 0
        ? "INSTEAD"
        : "AFTER";

  return { timing, events, row: (tgtype & TRIGGER_TYPE.ROW) !== 0 };
}

function sameEvents(actual: readonly TriggerEvent[], expected: readonly TriggerEvent[]): boolean {
  const a = [...actual].sort().join(",");
  const b = [...expected].sort().join(",");
  return a === b;
}

export function evaluateTriggerConfiguration(
  expected: readonly TriggerExpectation[],
  rows: readonly TriggerRow[],
): string[] {
  const reasons: string[] = [];
  const byName = new Map<string, TriggerRow[]>();
  for (const row of rows) {
    const existing = byName.get(row.tgname) ?? [];
    existing.push(row);
    byName.set(row.tgname, existing);
  }

  for (const want of expected) {
    const matches = byName.get(want.name) ?? [];
    if (matches.length === 0) {
      reasons.push(`missing trigger: ${want.name}`);
      continue;
    }
    if (matches.length > 1) {
      reasons.push(`duplicate or ambiguous trigger: ${want.name}`);
      continue;
    }
    const got = matches[0];
    if (got === undefined) continue;
    if (got.table_name !== want.table) {
      reasons.push(`wrong table for trigger ${want.name}`);
    }
    const decoded = decodeTriggerType(got.tgtype);
    if (decoded.timing !== want.timing) {
      reasons.push(`wrong timing for trigger ${want.name}`);
    }
    if (!decoded.row) {
      reasons.push(`trigger ${want.name} is not row-level`);
    }
    if (!sameEvents(decoded.events, want.events)) {
      reasons.push(`wrong events for trigger ${want.name}`);
    }
    if (got.tgdeferrable !== want.deferrable) {
      reasons.push(`wrong deferrability for trigger ${want.name}`);
    }
    if (got.tginitdeferred !== want.initiallyDeferred) {
      reasons.push(`wrong initially-deferred state for trigger ${want.name}`);
    }
  }

  return reasons;
}

export function evaluateTriggerIdentity(
  expected: readonly TriggerExpectation[],
  rows: readonly TriggerIdentityRow[],
): string[] {
  const reasons: string[] = [];
  const byName = new Map<string, TriggerIdentityRow[]>();
  for (const row of rows) {
    const existing = byName.get(row.tgname) ?? [];
    existing.push(row);
    byName.set(row.tgname, existing);
  }

  for (const want of expected) {
    const matches = byName.get(want.name) ?? [];
    if (matches.length === 0) {
      reasons.push(`missing trigger identity: ${want.name}`);
      continue;
    }
    if (matches.length > 1) {
      reasons.push(`duplicate or ambiguous trigger identity: ${want.name}`);
      continue;
    }
    const got = matches[0];
    if (got === undefined) continue;
    if (got.function_schema !== "identity") {
      reasons.push(
        `wrong function schema for trigger ${want.name}: expected identity, found ${got.function_schema}`,
      );
    } else if (got.function_name !== want.function_name) {
      reasons.push(
        `wrong function for trigger ${want.name}: expected ${want.function_name}, found ${got.function_name}`,
      );
    } else if (got.function_args !== 0) {
      reasons.push(
        `wrong function signature for trigger ${want.name}: expected identity.${want.function_name}(), found ${got.function_args} argument(s)`,
      );
    }
    if (got.enabled !== "O") {
      reasons.push(
        `trigger ${want.name} is not enabled normally (tgenabled=${got.enabled})`,
      );
    }
  }

  return reasons;
}

export function evaluateTablePresence(
  names: readonly string[],
  rows: readonly TablePresenceRow[],
): string[] {
  const reasons: string[] = [];
  const expected = new Set(names);

  for (const name of names) {
    const matches = rows.filter((row) => row.name === name);
    if (matches.length === 0) {
      reasons.push(`table was not checked: ${name}`);
      continue;
    }
    if (matches.length > 1) {
      reasons.push(`duplicate table result: ${name}`);
      continue;
    }
    const got = matches[0];
    if (got === undefined) continue;
    if (!got.present) {
      reasons.push(`missing table: ${name}`);
      continue;
    }
    if (got.relkind !== "r" && got.relkind !== "p") {
      reasons.push(
        `relation ${name} is not an ordinary or partitioned table (relkind=${got.relkind ?? "none"})`,
      );
    }
  }

  for (const row of rows) {
    if (!expected.has(row.name)) {
      reasons.push(`unexpected table result: ${row.name}`);
    }
  }

  return reasons;
}

export function evaluateFunctionPresence(
  names: readonly string[],
  rows: readonly { name: string; present: boolean }[],
): string[] {
  const reasons: string[] = [];
  for (const name of names) {
    const matches = rows.filter((row) => row.name === name);
    if (matches.length === 0) {
      reasons.push(`function was not checked: ${name}`);
    } else if (matches.length > 1) {
      reasons.push(`duplicate function result: ${name}`);
    } else if (matches[0]?.present !== true) {
      reasons.push(`missing function: ${name}`);
    }
  }
  return reasons;
}

export function evaluatePublicExecute(
  names: readonly string[],
  rows: readonly { name: string; public_execute: boolean }[],
): string[] {
  const reasons: string[] = [];
  for (const name of names) {
    const matches = rows.filter((row) => row.name === name);
    if (matches.length === 0) {
      reasons.push(`EXECUTE privilege was not checked: ${name}`);
      continue;
    }
    for (const row of matches) {
      if (row.public_execute) {
        reasons.push(`PUBLIC can execute ${name}`);
      }
    }
  }
  return reasons;
}

/** The declarative customer-source objects Migration 0010 establishes. */
export function evaluateDeclarative0010(state: Declarative0010State): string[] {
  const reasons: string[] = [];
  if (!state.column_present) {
    reasons.push("missing column: identity.review_case_sources.entity_type");
  }
  if (!state.new_fk_present) {
    reasons.push("missing constraint: review_case_sources_customer_source_fk");
  }
  if (state.old_fk_present) {
    reasons.push("obsolete constraint still present: review_case_sources_source_fk");
  }
  if (state.old_trigger_present) {
    reasons.push("obsolete trigger still present: review_case_sources_customer_only");
  }
  if (state.old_function_present) {
    reasons.push(
      "obsolete function still present: identity.review_case_sources_customer_only()",
    );
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// Test-source transformation
// ---------------------------------------------------------------------------

function decodeUtf8(bytes: Buffer): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new HarnessError("SOURCE_BOM", "source starts with a BOM");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const source = decoder.decode(bytes);
  const roundTrip = Buffer.from(source, "utf8");
  if (!bytes.equals(roundTrip)) {
    throw new HarnessError("SOURCE_ENCODING", "source is not canonical UTF-8");
  }
  return source;
}

export function countSkipMarkers(bytes: Buffer): number {
  const source = decodeUtf8(bytes);
  return source.split(SKIP_MARKER).length - 1;
}

/**
 * Prove the temporary copy differs from the original only by removing ".skip"
 * from the single activation marker.
 */
export function transformSource(bytes: Buffer): string {
  const source = decodeUtf8(bytes);
  const index = source.indexOf(SKIP_MARKER);
  if (index < 0 || source.indexOf(SKIP_MARKER, index + 1) >= 0) {
    throw new HarnessError("SOURCE_MARKER", "expected exactly one describe.skip(");
  }

  const copy =
    source.slice(0, index) + "describe(" + source.slice(index + SKIP_MARKER.length);
  const rebuilt =
    copy.slice(0, index) + SKIP_MARKER + copy.slice(index + "describe(".length);
  if (rebuilt !== source) {
    throw new HarnessError(
      "SOURCE_TRANSFORM",
      "transformation changed more than the marker",
    );
  }

  const copyBytes = Buffer.from(copy, "utf8");
  if (copyBytes.length !== bytes.length - 5) {
    throw new HarnessError("SOURCE_LENGTH", "unexpected byte length change");
  }

  let firstDiff = -1;
  for (let i = 0; i < copyBytes.length; i += 1) {
    if (copyBytes[i] !== bytes[i]) {
      firstDiff = i;
      break;
    }
  }
  const markerOffset = Buffer.byteLength(source.slice(0, index), "utf8");
  const expectedDiff = markerOffset + Buffer.byteLength("describe", "utf8");
  if (firstDiff !== expectedDiff) {
    throw new HarnessError("SOURCE_OFFSET", "first differing byte is not at .skip");
  }
  if (!bytes.subarray(firstDiff, firstDiff + 5).equals(Buffer.from(".skip", "ascii"))) {
    throw new HarnessError("SOURCE_REMOVED", "removed bytes are not .skip");
  }
  for (let i = firstDiff; i < copyBytes.length; i += 1) {
    if (copyBytes[i] !== bytes[i + 5]) {
      throw new HarnessError("SOURCE_DIFF", "bytes differ beyond the marker");
    }
  }

  return copy;
}

// ---------------------------------------------------------------------------
// Temporary tree
// ---------------------------------------------------------------------------

export function expectedTreeNames(expectJunction: boolean): string[] {
  return expectJunction
    ? [".harness-owner", "package.json", "test", "node_modules"]
    : [".harness-owner", "package.json", "test"];
}

export function assertExactNames(actual: string[], expected: string[]): void {
  const normalizedActual = actual.map((name) => name.toLowerCase()).sort();
  const normalizedExpected = expected.map((name) => name.toLowerCase()).sort();
  if (normalizedActual.join("\u0000") !== normalizedExpected.join("\u0000")) {
    throw new HarnessError("TREE_NAMES", "unexpected entries in a temporary directory");
  }
}

export type CleanupPlan = {
  action: "DELETE" | "PRESERVE" | "ALREADY_ABSENT";
  reason: string;
};

export function planTempCleanup(input: {
  treeExists: boolean;
  ownershipVerified: boolean;
  hasUnsafeFailure: boolean;
}): CleanupPlan {
  if (!input.treeExists) {
    return {
      action: "ALREADY_ABSENT",
      reason: "temporary directory is already absent",
    };
  }
  if (input.hasUnsafeFailure) {
    return {
      action: "PRESERVE",
      reason: "temporary directory state is uncertain",
    };
  }
  if (!input.ownershipVerified) {
    return {
      action: "PRESERVE",
      reason: "temporary directory ownership is not verified",
    };
  }
  return { action: "DELETE", reason: "temporary directory is owned and verified" };
}

export function ownsTempDirectory(marker: string | null, expected: string): boolean {
  return marker !== null && marker === expected;
}

function exists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function assertAbsent(target: string): void {
  try {
    fs.lstatSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    throw new HarnessError(
      "ABSENCE_CHECK_FAILED",
      `could not prove absence (${code ?? "unknown"})`,
    );
  }
  throw new HarnessError("PATH_PRESENT", "path still exists");
}

function assertNormalDirectory(target: string): void {
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new HarnessError("NOT_A_DIRECTORY", "expected a normal directory");
  }
}

function assertNormalFile(target: string): void {
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new HarnessError("NOT_A_FILE", "expected a normal file");
  }
}

function normalizeWindowsPath(value: string): string {
  let result = value.trim();
  if (result.startsWith("\\\\?\\")) result = result.slice(4);
  if (result.startsWith("\\??\\")) result = result.slice(4);
  return path.win32.resolve(result).replace(/\\+$/, "").toLowerCase();
}

function verifyJunction(): void {
  if (!junctionPath) throw new HarnessError("JUNCTION_STATE", "no junction path");
  const stat = fs.lstatSync(junctionPath);
  if (!stat.isSymbolicLink()) {
    throw new HarnessError("JUNCTION_TYPE", "junction is not a reparse link");
  }
  const target = fs.readlinkSync(junctionPath);
  if (normalizeWindowsPath(target) !== normalizeWindowsPath(REPO_NODE_MODULES)) {
    throw new HarnessError(
      "JUNCTION_TARGET",
      "junction target is not the repository node_modules",
    );
  }
}

function verifyTreeInventory(expectJunction: boolean): void {
  if (!tempDir || !markerPath || !markerContent || !tempTestPath || !expectedCopy) {
    throw new HarnessError("TREE_STATE", "temporary state is incomplete");
  }
  assertNormalDirectory(tempDir);
  assertExactNames(fs.readdirSync(tempDir), expectedTreeNames(expectJunction));

  if (expectJunction) {
    verifyJunction();
  } else if (junctionPath) {
    assertAbsent(junctionPath);
  }

  assertNormalFile(markerPath);
  assertNormalFile(path.join(tempDir, "package.json"));
  assertNormalDirectory(path.join(tempDir, "test"));
  assertExactNames(fs.readdirSync(path.join(tempDir, "test")), ["migrations"]);
  assertNormalDirectory(path.join(tempDir, "test", "migrations"));
  assertExactNames(fs.readdirSync(path.join(tempDir, "test", "migrations")), [
    TEST_FILENAME,
  ]);
  assertNormalFile(tempTestPath);

  if (fs.readFileSync(markerPath, "utf8") !== markerContent) {
    throw new HarnessError("CONTENT_MISMATCH", "ownership marker changed");
  }
  if (fs.readFileSync(path.join(tempDir, "package.json"), "utf8") !== PACKAGE_JSON) {
    throw new HarnessError("CONTENT_MISMATCH", "package.json changed");
  }
  if (fs.readFileSync(tempTestPath, "utf8") !== expectedCopy) {
    throw new HarnessError("CONTENT_MISMATCH", "temporary test changed");
  }
}

// ---------------------------------------------------------------------------
// Child environment
// ---------------------------------------------------------------------------

/**
 * Build an explicit child environment: strip every DATABASE_URL* and PG*
 * variable, then set only the permitted test target. The parent object is not
 * mutated.
 */
export function buildChildEnvironment(
  databaseUrl: string,
  parent: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...parent };
  for (const key of Object.keys(environment)) {
    if (/^(DATABASE_URL|PG)/i.test(key)) delete environment[key];
  }
  environment.DATABASE_URL_TEST = databaseUrl;
  return environment;
}

// ---------------------------------------------------------------------------
// Read-only database inspection
// ---------------------------------------------------------------------------

/**
 * Run work inside one READ ONLY transaction and always roll it back. Errors are
 * reduced to safe metadata; the original failure wins over a rollback failure.
 */
export async function readOnlyInspection(
  client: PreflightClient,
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
      console.error(`[harness] ${rollbackFailure.message}`);
    }
    throw original;
  }
  if (rollbackFailure !== null) throw rollbackFailure;
}

function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export async function readTableCounts(
  client: PreflightClient,
): Promise<TableCount[]> {
  const tables = await client.query(
    `SELECT n.nspname AS schema, c.relname AS name
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('identity', 'staging', 'public') AND c.relkind = 'r'
     ORDER BY 1, 2`,
  );
  const counts: TableCount[] = [];
  for (const row of tables.rows) {
    const schema = String(row.schema);
    const name = String(row.name);
    const result = await client.query(
      `SELECT count(*)::int AS n FROM ${quoteIdentifier(schema)}.${quoteIdentifier(name)}`,
    );
    counts.push({ name: `${schema}.${name}`, rows: Number(result.rows[0]?.n ?? 0) });
  }
  return counts;
}

export function compareTableCounts(
  before: readonly TableCount[],
  after: readonly TableCount[],
): string[] {
  const reasons: string[] = [];
  const beforeByName = new Map(before.map((row) => [row.name, row.rows]));
  const afterByName = new Map(after.map((row) => [row.name, row.rows]));

  for (const [name, rows] of beforeByName) {
    const now = afterByName.get(name);
    if (now === undefined) {
      reasons.push(`table disappeared during the run: ${name}`);
    } else if (now !== rows) {
      reasons.push(`table changed during the run: ${name} (${rows} -> ${now})`);
    }
  }
  for (const name of afterByName.keys()) {
    if (!beforeByName.has(name)) reasons.push(`table appeared during the run: ${name}`);
  }
  return reasons;
}

export async function readSequenceValues(
  client: PreflightClient,
): Promise<SequenceValue[]> {
  const result = await client.query(
    `SELECT sequencename, last_value
     FROM pg_sequences
     WHERE schemaname = 'identity'
     ORDER BY sequencename`,
  );
  return result.rows.map((row) => ({
    name: String(row.sequencename),
    last_value: row.last_value === null ? null : String(row.last_value),
  }));
}

export function formatSequenceChanges(
  before: readonly SequenceValue[],
  after: readonly SequenceValue[],
): string[] {
  const beforeByName = new Map(before.map((row) => [row.name, row.last_value]));
  const lines: string[] = [];
  for (const row of after) {
    const old = beforeByName.get(row.name) ?? null;
    if (old !== row.last_value) {
      lines.push(`${row.name}: ${old ?? "none"} -> ${row.last_value ?? "none"}`);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Exit code
// ---------------------------------------------------------------------------

export function exitCodeFor(input: {
  failures: number;
  vitestExitCode: number | null;
}): number {
  if (input.failures > 0) return 1;
  return input.vitestExitCode === null ? 1 : input.vitestExitCode;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const confirmations = parseConfirmationArgs(process.argv.slice(2));

  for (const required of [SOURCE_TEST, ENV_FILE, VITEST, VITEST_CONFIG]) {
    if (!exists(required)) {
      throw new HarnessError(
        "MISSING_PATH",
        `required path is missing: ${path.basename(required)}`,
      );
    }
  }
  if (!fs.statSync(REPO_NODE_MODULES).isDirectory()) {
    throw new HarnessError("MISSING_MODULES", "repository node_modules is missing");
  }

  assertNormalFile(SOURCE_TEST);
  assertNormalFile(ENV_FILE);

  const before = createHash("sha256").update(fs.readFileSync(SOURCE_TEST)).digest("hex");
  const sourceBytes = fs.readFileSync(SOURCE_TEST);
  const after = createHash("sha256").update(fs.readFileSync(SOURCE_TEST)).digest("hex");
  if (before !== after) {
    throw new HarnessError("SOURCE_RACE", "source changed while it was read");
  }
  sourceHash = before;
  expectedCopy = transformSource(sourceBytes);

  const databaseUrl = parseDatabaseUrlTest(fs.readFileSync(ENV_FILE));
  assertConfirmedDatabase(confirmations.database, databaseUrl);
  assertDirectEndpoint(databaseUrl);
  assertNoPgEnvironment();

  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
  assertNormalDirectory(tempDir);

  markerPath = path.join(tempDir, ".harness-owner");
  markerContent = `${randomUUID()} ${process.pid} ${new Date().toISOString()}`;
  fs.writeFileSync(markerPath, markerContent, { flag: "wx", encoding: "utf8" });
  assertNormalFile(markerPath);

  const testDir = path.join(tempDir, "test", "migrations");
  fs.mkdirSync(testDir, { recursive: true });
  fs.writeFileSync(path.join(tempDir, "package.json"), PACKAGE_JSON, "utf8");
  tempTestPath = path.join(testDir, TEST_FILENAME);
  fs.writeFileSync(tempTestPath, expectedCopy, "utf8");

  junctionPath = path.join(tempDir, "node_modules");
  fs.symlinkSync(REPO_NODE_MODULES, junctionPath, "junction");
  junctionCreated = true;
  verifyJunction();
  verifyTreeInventory(true);

  const childEnvironment = buildChildEnvironment(databaseUrl);
  const localMigrations = await loadLocalMigrations();

  const client = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
    statement_timeout: 10_000,
    application_name: "learn-mcp-step-0012-harness",
  });
  client.on("error", (error) => {
    console.error(`[harness] ${databaseFailure("connection", error).message}`);
  });

  let tableCountsBefore: TableCount[] = [];
  let sequenceValuesBefore: SequenceValue[] = [];

  try {
    await client.connect();
  } catch (error) {
    throw databaseFailure("connection", error);
  }

  try {
    await readOnlyInspection(client as unknown as PreflightClient, async () => {
      const identity = await client.query("SELECT current_database() AS database");
      const liveDatabase = identity.rows[0]?.database;
      if (typeof liveDatabase !== "string" || liveDatabase !== confirmations.database) {
        throw new HarnessError(
          "DATABASE_MISMATCH",
          "the confirmed database does not match the live database",
        );
      }

      const ledger = await client.query(
        'SELECT "filename", "checksum" FROM "schema_migrations" ORDER BY "filename"',
      );
      assertLedgerAt0012(
        localMigrations,
        ledger.rows.map((row) => ({
          filename: String(row.filename),
          checksum: String(row.checksum),
        })),
      );

      const tables = await client.query(
        `SELECT name, c.oid IS NOT NULL AS present, c.relkind
         FROM unnest($1::text[]) AS name
         LEFT JOIN pg_class c ON c.oid = to_regclass(name)`,
        [[...REQUIRED_0012_TABLES]],
      );
      const tableReasons = evaluateTablePresence(
        REQUIRED_0012_TABLES,
        tables.rows.map((row) => ({
          name: String(row.name),
          present: row.present === true,
          relkind: row.relkind === null ? null : String(row.relkind),
        })),
      );
      if (tableReasons.length > 0) {
        throw new HarnessError("CATALOG_TABLE", tableReasons.join("; "));
      }

      const functions = await client.query(
        "SELECT name, to_regprocedure(name) IS NOT NULL AS present FROM unnest($1::text[]) AS name",
        [[...REQUIRED_0012_FUNCTIONS]],
      );
      const functionReasons = evaluateFunctionPresence(
        REQUIRED_0012_FUNCTIONS,
        functions.rows.map((row) => ({
          name: String(row.name),
          present: row.present === true,
        })),
      );
      if (functionReasons.length > 0) {
        throw new HarnessError("CATALOG_FUNCTION", functionReasons.join("; "));
      }

      const triggerNames = REQUIRED_0012_TRIGGERS.map((trigger) => trigger.name);
      const triggers = await client.query(
        `SELECT t.tgname, c.relname AS table_name, t.tgtype,
                t.tgdeferrable, t.tginitdeferred,
                pn.nspname AS function_schema,
                p.proname AS function_name,
                p.pronargs::int AS function_args,
                t.tgenabled
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_proc p ON p.oid = t.tgfoid
         JOIN pg_namespace pn ON pn.oid = p.pronamespace
         WHERE n.nspname = 'identity'
           AND NOT t.tgisinternal
           AND t.tgname = ANY($1::text[])
         ORDER BY t.tgname`,
        [triggerNames],
      );
      const triggerReasons = evaluateTriggerConfiguration(
        REQUIRED_0012_TRIGGERS,
        triggers.rows.map((row) => ({
          tgname: String(row.tgname),
          table_name: String(row.table_name),
          tgtype: Number(row.tgtype),
          tgdeferrable: row.tgdeferrable === true,
          tginitdeferred: row.tginitdeferred === true,
        })),
      );
      if (triggerReasons.length > 0) {
        throw new HarnessError("CATALOG_TRIGGER", triggerReasons.join("; "));
      }

      const identityReasons = evaluateTriggerIdentity(
        REQUIRED_0012_TRIGGERS,
        triggers.rows.map((row) => ({
          tgname: String(row.tgname),
          function_schema: String(row.function_schema),
          function_name: String(row.function_name),
          function_args: Number(row.function_args),
          enabled: String(row.tgenabled),
        })),
      );
      if (identityReasons.length > 0) {
        throw new HarnessError("CATALOG_TRIGGER_IDENTITY", identityReasons.join("; "));
      }

      const privileges = await client.query(
        `SELECT name,
                EXISTS (
                  SELECT 1
                  FROM pg_proc p
                  CROSS JOIN LATERAL aclexplode(
                    COALESCE(p.proacl, acldefault('f', p.proowner))
                  ) AS acl
                  WHERE p.oid = to_regprocedure(name)
                    AND acl.grantee = 0
                    AND acl.privilege_type = 'EXECUTE'
                ) AS public_execute
         FROM unnest($1::text[]) AS name`,
        [[...REQUIRED_0012_FUNCTIONS]],
      );
      const privilegeReasons = evaluatePublicExecute(
        REQUIRED_0012_FUNCTIONS,
        privileges.rows.map((row) => ({
          name: String(row.name),
          public_execute: row.public_execute === true,
        })),
      );
      if (privilegeReasons.length > 0) {
        throw new HarnessError("CATALOG_PRIVILEGE", privilegeReasons.join("; "));
      }

      const declarative = await client.query(
        `SELECT
           EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'identity'
               AND table_name = 'review_case_sources'
               AND column_name = 'entity_type'
           ) AS column_present,
           EXISTS (
             SELECT 1
             FROM pg_constraint c
             JOIN pg_class t ON t.oid = c.conrelid
             JOIN pg_namespace n ON n.oid = t.relnamespace
             WHERE n.nspname = 'identity'
               AND t.relname = 'review_case_sources'
               AND c.conname = 'review_case_sources_customer_source_fk'
           ) AS new_fk_present,
           EXISTS (
             SELECT 1
             FROM pg_constraint c
             JOIN pg_class t ON t.oid = c.conrelid
             JOIN pg_namespace n ON n.oid = t.relnamespace
             WHERE n.nspname = 'identity'
               AND t.relname = 'review_case_sources'
               AND c.conname = 'review_case_sources_source_fk'
           ) AS old_fk_present,
           EXISTS (
             SELECT 1
             FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'identity'
               AND c.relname = 'review_case_sources'
               AND t.tgname = 'review_case_sources_customer_only'
           ) AS old_trigger_present,
           to_regprocedure('identity.review_case_sources_customer_only()') IS NOT NULL
             AS old_function_present`,
      );
      const declarativeRow: Record<string, unknown> = declarative.rows[0] ?? {};
      const declarativeReasons = evaluateDeclarative0010({
        column_present: declarativeRow.column_present === true,
        new_fk_present: declarativeRow.new_fk_present === true,
        old_fk_present: declarativeRow.old_fk_present === true,
        old_trigger_present: declarativeRow.old_trigger_present === true,
        old_function_present: declarativeRow.old_function_present === true,
      });
      if (declarativeReasons.length > 0) {
        throw new HarnessError("CATALOG_DECLARATIVE", declarativeReasons.join("; "));
      }

      tableCountsBefore = await readTableCounts(client as unknown as PreflightClient);
      sequenceValuesBefore = await readSequenceValues(client as unknown as PreflightClient);
    });
  } finally {
    try {
      await client.end();
    } catch (error) {
      console.error(`[harness] ${databaseFailure("close", error).message}`);
    }
  }

  if (
    sourceHash === null ||
    createHash("sha256").update(fs.readFileSync(SOURCE_TEST)).digest("hex") !== sourceHash
  ) {
    throw new HarnessError("SOURCE_CHANGED", "source changed before Vitest");
  }
  if (countSkipMarkers(fs.readFileSync(SOURCE_TEST)) !== 1) {
    throw new HarnessError(
      "SOURCE_MARKER",
      "the original test must keep exactly one describe.skip(",
    );
  }

  vitestLaunched = true;
  const result = spawnSync(
    process.execPath,
    [
      VITEST,
      "run",
      "--config",
      VITEST_CONFIG,
      "--root",
      tempDir,
      `--testTimeout=${TEST_TIMEOUT}`,
      `test/migrations/${TEST_FILENAME}`,
    ],
    { cwd: REPO_ROOT, env: childEnvironment, stdio: "inherit" },
  );

  if (result.error) {
    recordFailure("vitest_launch", "RUN", new HarnessError("VITEST_LAUNCH", result.error.message));
  }
  if (result.signal) {
    recordFailure("vitest_signal", "RUN", new HarnessError("VITEST_SIGNAL", `Vitest terminated by signal ${result.signal}`));
  }
  if (typeof result.status === "number") {
    vitestExitCode = result.status;
  } else if (!result.signal && !result.error) {
    recordFailure("vitest_status", "RUN", new HarnessError("VITEST_STATUS", "Vitest returned no exit code"));
  }

  const postClient = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
    statement_timeout: 10_000,
    application_name: "learn-mcp-step-0012-post-run",
  });
  postClient.on("error", (error) => {
    console.error(`[harness] ${databaseFailure("connection", error).message}`);
  });

  try {
    await postClient.connect();
  } catch (error) {
    throw databaseFailure("connection", error);
  }

  try {
    await readOnlyInspection(postClient as unknown as PreflightClient, async () => {
      const ledger = await postClient.query(
        'SELECT "filename", "checksum" FROM "schema_migrations" ORDER BY "filename"',
      );
      assertLedgerAt0012(
        localMigrations,
        ledger.rows.map((row) => ({
          filename: String(row.filename),
          checksum: String(row.checksum),
        })),
      );

      const tableCountsAfter = await readTableCounts(postClient as unknown as PreflightClient);
      const countReasons = compareTableCounts(tableCountsBefore, tableCountsAfter);
      if (countReasons.length > 0) {
        throw new HarnessError("TABLE_COUNTS", countReasons.join("; "));
      }

      const sequenceValuesAfter = await readSequenceValues(postClient as unknown as PreflightClient);
      const changes = formatSequenceChanges(sequenceValuesBefore, sequenceValuesAfter);
      if (changes.length > 0) {
        console.error("[harness] identity sequences advanced (expected, non-transactional):");
        for (const line of changes) console.error(`[harness]   ${line}`);
      }
    });
  } finally {
    try {
      await postClient.end();
    } catch (error) {
      console.error(`[harness] ${databaseFailure("close", error).message}`);
    }
  }
}

async function runCli(): Promise<void> {
  try {
    await main();
  } catch (error) {
    recordFailure("main", "RUN", error);
  } finally {
    runIsolated("junction_cleanup", "JUNCTION", () => {
      if (junctionCreated && junctionPath && exists(junctionPath)) {
        verifyJunction();
        fs.rmdirSync(junctionPath);
      }
    });

    runIsolated("junction_absence", "JUNCTION", () => {
      if (junctionPath) assertAbsent(junctionPath);
    });

    runIsolated("tree_inventory", "TREE", () => {
      if (tempDir && exists(tempDir)) verifyTreeInventory(false);
    });

    let ownershipVerified = false;
    runIsolated("temp_ownership", "TREE", () => {
      if (!tempDir) return;
      if (!markerPath || !markerContent) {
        throw new HarnessError("TREE_STATE", "temporary state is incomplete");
      }
      if (!exists(tempDir)) return;
      const marker = fs.readFileSync(markerPath, "utf8");
      if (!ownsTempDirectory(marker, markerContent)) {
        throw new HarnessError(
          "OWNERSHIP_UNVERIFIED",
          "temporary directory ownership could not be verified",
        );
      }
      ownershipVerified = true;
    });

    const cleanup = planTempCleanup({
      treeExists: tempDir !== null && exists(tempDir),
      ownershipVerified,
      hasUnsafeFailure: failures.some(
        (failure) => failure.category === "JUNCTION" || failure.category === "TREE",
      ),
    });

    if (cleanup.action === "PRESERVE") {
      parentState = "PRESERVED";
      recordFailure(
        "parent_cleanup",
        "PARENT",
        new HarnessError(
          "PARENT_PRESERVED",
          `temporary directory preserved at ${tempDir ?? "(unknown)"}: ${cleanup.reason}`,
        ),
      );
    } else if (cleanup.action === "ALREADY_ABSENT") {
      parentState = "ABSENT";
    } else {
      runIsolated("parent_cleanup", "PARENT", () => {
        if (tempDir && exists(tempDir)) {
          try {
            fs.rmSync(tempDir, { recursive: true, force: false });
          } catch (error) {
            parentState = "CLEANUP_FAILED";
            throw error;
          }
        }
        parentState = "DELETED";
      });

      runIsolated("parent_absence", "PARENT", () => {
        if (!tempDir || parentState !== "DELETED") return;
        try {
          assertAbsent(tempDir);
        } catch (error) {
          parentState =
            error instanceof HarnessError && error.code === "PATH_PRESENT"
              ? "CLEANUP_FAILED"
              : "ABSENCE_UNVERIFIED";
          throw error;
        }
      });
    }
  }

  for (const failure of failures) {
    console.error(
      `[${failure.category}] ${failure.operation}: ${failure.message}` +
        ` (vitest launched: ${failure.vitestLaunched}, code: ${failure.vitestExitCode ?? "none"})`,
    );
  }
  if (vitestExitCode !== null) {
    console.error(`Vitest exit code: ${vitestExitCode}`);
  }
  console.error(
    `Temporary directory: ${parentState}` +
      (parentState === "PRESERVED" ? ` at ${tempDir ?? "(unknown)"}` : ""),
  );

  process.exitCode = exitCodeFor({
    failures: failures.length,
    vitestExitCode,
  });
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) await runCli();
