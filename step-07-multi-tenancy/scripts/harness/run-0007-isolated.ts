/**
 * Isolated harness for the migration 0007 integration suite.
 *
 * It never modifies the parent shell environment or the repository test file.
 * It parses .env.migrations with one strict parser, copies the 0007 suite into
 * an owned temporary directory with exactly one ".skip" removed, runs a
 * read-only preflight against the confirmed database, and only then launches
 * Vitest. It is prepared for a future authorized run; this phase does not
 * execute it.
 *
 * Usage (after confirming the target in the Neon Console):
 *   node scripts/harness/run-0007-isolated.ts \
 *     --confirmed-project gentle-wave-30714092 \
 *     --confirmed-branch <neon-branch-id> \
 *     --confirmed-database <database-name>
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
  "0007.integration.test.ts",
);
const MIGRATIONS_DIRECTORY = path.join(REPO_ROOT, "db", "migrations");
const VITEST = path.join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
const VITEST_CONFIG = path.join(REPO_ROOT, "vitest.migrations.config.ts");
const REPO_NODE_MODULES = path.join(REPO_ROOT, "node_modules");
const PACKAGE_JSON = '{ "type": "module" }';
const EXPECTED_PROJECT = "gentle-wave-30714092";
const TEMP_PREFIX = "learn-mcp-0007-";
const TEST_FILENAME = "0007.integration.test.ts";
const MIGRATION_FILENAME = /^\d{4}_[a-z0-9_]+\.sql$/;
const SKIP_MARKER = "describe.skip(";

/** The five tables 0007 creates. */
export const REQUIRED_0007_TABLES = [
  "identity.review_case_state",
  "identity.review_case_events",
  "identity.customer_resolutions",
  "identity.review_open_case_sources",
  "identity.review_decision_residuals",
] as const;

/** The two append-only triggers 0007 creates. */
export const REQUIRED_0007_TRIGGERS = [
  { table: "review_case_events", trigger: "review_case_events_append_only" },
  {
    table: "review_decision_residuals",
    trigger: "review_decision_residuals_append_only",
  },
] as const;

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

export type TablePresence = {
  name: string;
  present: boolean;
};

export type TriggerPresence = {
  table_schema: string;
  table_name: string;
  tgname: string;
};

export class HarnessError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "HarnessError";
  }
}

const failures: Failure[] = [];
let vitestLaunched = false;
let vitestExitCode: number | null = null;

let tempDir: string | null = null;
let markerPath: string | null = null;
let markerContent: string | null = null;
let junctionPath: string | null = null;
let junctionCreated = false;
let junctionVerified = false;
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

function safeMessage(error: unknown): string {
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

/**
 * Raw pg errors can contain the host, user, database or SQL text. Only the
 * sanitized error name and a well-formed SQLSTATE survive this conversion.
 */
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

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha256File(file: string): string {
  return sha256(fs.readFileSync(file));
}

function assertNormalDirectory(target: string): void {
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new HarnessError("NOT_A_DIRECTORY", "expected a normal directory");
  }
}

export type FileStat = {
  isFile: () => boolean;
  isSymbolicLink: () => boolean;
};

export function assertNormalFileStat(stat: FileStat): void {
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new HarnessError("NOT_A_FILE", "expected a normal file");
  }
}

function assertNormalFile(target: string): void {
  assertNormalFileStat(fs.lstatSync(target));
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

function assertFileEquals(target: string, expected: string): void {
  const actual = fs.readFileSync(target, "utf8");
  if (actual !== expected) {
    throw new HarnessError("CONTENT_MISMATCH", "file content does not match");
  }
}

function normalizeWindowsPath(value: string): string {
  let result = value.trim();
  if (result.startsWith("\\\\?\\")) result = result.slice(4);
  if (result.startsWith("\\??\\")) result = result.slice(4);
  return path.win32.resolve(result).replace(/\\+$/, "").toLowerCase();
}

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
 * Build an explicit child environment: strip every DATABASE_URL* variable,
 * then set only the permitted test target. The parent object is not mutated.
 */
export function buildChildEnvironment(
  databaseUrl: string,
  parent: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...parent };
  for (const key of Object.keys(environment)) {
    if (/^DATABASE_URL/i.test(key)) delete environment[key];
  }
  environment.DATABASE_URL_TEST = databaseUrl;
  return environment;
}

export type Confirmations = {
  project: string;
  branch: string;
  database: string;
};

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
  // The branch is caller-supplied: there is no default and no inference from
  // the connection string. The shape check rejects empty, whitespace,
  // wildcard, prefix or partial values; it does not verify the live branch.
  if (!/^br-[a-z0-9-]+$/.test(branch)) {
    throw new HarnessError(
      "ARG_BRANCH",
      "confirmed branch is not a valid Neon branch ID",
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
    throw new HarnessError(
      "SOURCE_MARKER",
      "expected exactly one describe.skip(",
    );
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
    throw new HarnessError(
      "SOURCE_OFFSET",
      "first differing byte is not at .skip",
    );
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

/** The exact Vitest invocation for the temporary copy of the 0007 suite. */
export function buildVitestArgs(tempDir: string): string[] {
  return [
    VITEST,
    "run",
    "--config",
    VITEST_CONFIG,
    "--root",
    tempDir,
    `test/migrations/${TEST_FILENAME}`,
  ];
}

/** The exact entries an owned temporary tree may contain. */
export function expectedTreeNames(expectJunction: boolean): string[] {
  return expectJunction
    ? [".harness-owner", "package.json", "test", "node_modules"]
    : [".harness-owner", "package.json", "test"];
}

export function assertExactNames(actual: string[], expected: string[]): void {
  const normalizedActual = actual.map((name) => name.toLowerCase()).sort();
  const normalizedExpected = expected.map((name) => name.toLowerCase()).sort();
  if (normalizedActual.join("\u0000") !== normalizedExpected.join("\u0000")) {
    throw new HarnessError(
      "TREE_NAMES",
      "unexpected entries in a temporary directory",
    );
  }
}

/** Cleanup may only proceed when the tree and junction state are known. */
export function shouldPreserveTempTree(categories: Iterable<string>): boolean {
  for (const category of categories) {
    if (category === "JUNCTION" || category === "TREE") return true;
  }
  return false;
}

export type CleanupPlan = {
  action: "DELETE" | "PRESERVE" | "ALREADY_ABSENT";
  reason: string;
};

/**
 * Decide the temporary-directory cleanup without weakening ownership.
 * An absent directory is reported as absent, never as preserved.
 */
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
  return {
    action: "DELETE",
    reason: "temporary directory is owned and verified",
  };
}

/** The ownership marker must match exactly before anything is deleted. */
export function ownsTempDirectory(
  marker: string | null,
  expected: string,
): boolean {
  return marker !== null && marker === expected;
}

export type DatabaseClientLifecycle = {
  connect: () => Promise<void>;
  end: () => Promise<void>;
};

/**
 * Always attempt to close the client. A close failure is reduced to safe
 * metadata so it can never expose connection details.
 */
export async function closeClientSafely(
  end: () => Promise<void>,
): Promise<HarnessError | null> {
  try {
    await end();
    return null;
  } catch (error) {
    return databaseFailure("close", error);
  }
}

/**
 * Run work with one database client and always close it, including after a
 * failed connection. The original safe failure wins over a close failure.
 */
export async function withDatabaseClient<T>(
  client: DatabaseClientLifecycle,
  work: () => Promise<T>,
): Promise<T> {
  let original: HarnessError | undefined;
  let connected = false;

  try {
    await client.connect();
    connected = true;
    return await work();
  } catch (error) {
    original =
      error instanceof HarnessError
        ? error
        : databaseFailure(connected ? "preflight" : "connection", error);
  } finally {
    const closeFailure = await closeClientSafely(() => client.end());
    if (closeFailure !== null) {
      if (original !== undefined) {
        // Keep the original failure, but do not hide the close problem.
        console.error(`[harness] ${closeFailure.message}`);
      } else {
        throw closeFailure;
      }
    }
  }

  throw (
    original ??
    new HarnessError("DATABASE_FAILURE", "database operation failed")
  );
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

  // Before the run the junction is present; during cleanup it is already gone.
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

  assertFileEquals(markerPath, markerContent);
  assertFileEquals(path.join(tempDir, "package.json"), PACKAGE_JSON);
  assertFileEquals(tempTestPath, expectedCopy);

  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new HarnessError(
          "TREE_REPARSE",
          "unexpected reparse point in temporary tree",
        );
      }
      if (stat.isDirectory()) walk(full);
    }
  };
  walk(path.join(tempDir, "test"));
}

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
 * The database must be at exactly 0001-0007: every recorded migration is in
 * the local 0001-0007 range, with an unchanged checksum, and nothing later is
 * recorded.
 */
export function assertLedgerAt0007(
  local: MigrationRecord[],
  applied: MigrationRecord[],
): void {
  for (const migration of local) assertMigrationShape(migration);
  for (const migration of applied) assertMigrationShape(migration);

  const beyond = applied.filter(
    (migration) => migration.filename.slice(0, 4) > "0007",
  );
  if (beyond.length > 0) {
    throw new HarnessError(
      "LEDGER_BEYOND_0007",
      "the database has a migration after 0007; use a database at exactly 0001-0007",
    );
  }

  const expected = local.filter(
    (migration) =>
      migration.filename.slice(0, 4) >= "0001" &&
      migration.filename.slice(0, 4) <= "0007",
  );
  if (expected.length !== 7) {
    throw new HarnessError(
      "LOCAL_RANGE",
      "local migrations do not contain exactly 0001-0007",
    );
  }
  if (applied.length !== 7) {
    throw new HarnessError(
      "LEDGER_COUNT",
      "the migration ledger does not contain exactly 0001-0007",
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

export function assertRequired0007Tables(rows: TablePresence[]): void {
  for (const required of REQUIRED_0007_TABLES) {
    const row = rows.find((candidate) => candidate.name === required);
    if (row?.present !== true) {
      throw new HarnessError(
        "CATALOG_TABLE",
        `required 0007 table is missing: ${required}`,
      );
    }
  }
}

export function assertRequired0007Triggers(rows: TriggerPresence[]): void {
  for (const required of REQUIRED_0007_TRIGGERS) {
    if (
      !rows.some(
        (row) =>
          row.table_schema === "identity" &&
          row.table_name === required.table &&
          row.tgname === required.trigger,
      )
    ) {
      throw new HarnessError(
        "CATALOG_TRIGGER",
        `required 0007 trigger is missing: ${required.trigger}`,
      );
    }
  }
}

/**
 * Read-only preflight. It runs inside BEGIN READ ONLY and always rolls back.
 * It verifies identity, the 0001-0007 ledger and checksums, the five 0007
 * tables and the two append-only triggers. It never applies a migration.
 */
export async function preflight(
  client: PreflightClient,
  options: { database: string; localMigrations: MigrationRecord[] },
): Promise<void> {
  try {
    await client.query("BEGIN READ ONLY");
  } catch (error) {
    throw databaseFailure("preflight", error);
  }

  let original: HarnessError | undefined;

  try {
    const identity = await client.query(
      "SELECT current_database() AS database",
    );
    const liveDatabase = identity.rows[0]?.database;
    if (typeof liveDatabase !== "string" || liveDatabase !== options.database) {
      throw new HarnessError(
        "DATABASE_MISMATCH",
        "the confirmed database does not match the live database",
      );
    }

    const ledger = await client.query(
      'SELECT "filename", "checksum" FROM "schema_migrations" ORDER BY "filename"',
    );
    assertLedgerAt0007(
      options.localMigrations,
      ledger.rows.map((row) => ({
        filename: String(row.filename),
        checksum: String(row.checksum),
      })),
    );

    const tables = await client.query(
      "SELECT name, to_regclass(name) IS NOT NULL AS present FROM unnest($1::text[]) AS name",
      [[...REQUIRED_0007_TABLES]],
    );
    assertRequired0007Tables(
      tables.rows.map((row) => ({
        name: String(row.name),
        present: row.present === true,
      })),
    );

    const triggers = await client.query(
      `SELECT n.nspname AS table_schema, c.relname AS table_name, t.tgname
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE t.tgname = ANY($1::text[])
         AND NOT t.tgisinternal
         AND n.nspname = 'identity'
       ORDER BY 1, 2, 3`,
      [REQUIRED_0007_TRIGGERS.map((trigger) => trigger.trigger)],
    );
    assertRequired0007Triggers(
      triggers.rows.map((row) => ({
        table_schema: String(row.table_schema),
        table_name: String(row.table_name),
        tgname: String(row.tgname),
      })),
    );
  } catch (error) {
    original =
      error instanceof HarnessError
        ? error
        : databaseFailure("preflight", error);
  }

  let rollbackFailure: HarnessError | null = null;
  try {
    await client.query("ROLLBACK");
  } catch (error) {
    rollbackFailure = databaseFailure("rollback", error);
  }

  if (original !== undefined) {
    if (rollbackFailure !== null) {
      // The original failure stays authoritative, but a rollback problem is
      // reported with safe metadata only.
      console.error(`[harness] ${rollbackFailure.message}`);
    }
    throw original;
  }
  if (rollbackFailure !== null) throw rollbackFailure;
}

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

  // Repository inputs must be normal files: no symlink, junction or reparse
  // point may redirect .env.migrations or the test that gets copied.
  assertNormalFile(SOURCE_TEST);
  assertNormalFile(ENV_FILE);

  const before = sha256File(SOURCE_TEST);
  const sourceBytes = fs.readFileSync(SOURCE_TEST);
  const after = sha256File(SOURCE_TEST);
  if (before !== after) {
    throw new HarnessError("SOURCE_RACE", "source changed while it was read");
  }
  sourceHash = before;

  const copy = transformSource(sourceBytes);
  expectedCopy = copy;

  const databaseUrl = parseDatabaseUrlTest(fs.readFileSync(ENV_FILE));
  assertConfirmedDatabase(confirmations.database, databaseUrl);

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
  fs.writeFileSync(tempTestPath, copy, "utf8");

  junctionPath = path.join(tempDir, "node_modules");
  fs.symlinkSync(REPO_NODE_MODULES, junctionPath, "junction");
  junctionCreated = true;
  verifyJunction();
  junctionVerified = true;

  assertFileEquals(path.join(tempDir, "package.json"), PACKAGE_JSON);
  assertFileEquals(tempTestPath, copy);
  verifyTreeInventory(true);
  if (sha256File(SOURCE_TEST) !== sourceHash) {
    throw new HarnessError("SOURCE_CHANGED", "source changed before the preflight");
  }
  if (countSkipMarkers(fs.readFileSync(SOURCE_TEST)) !== 1) {
    throw new HarnessError(
      "SOURCE_MARKER",
      "the original test must keep exactly one describe.skip(",
    );
  }

  const childEnvironment = buildChildEnvironment(databaseUrl);
  const localMigrations = await loadLocalMigrations();

  // Read-only preflight against the confirmed target, before Vitest starts.
  const client = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
    statement_timeout: 10_000,
    application_name: "learn-mcp-step-0007-harness",
  });
  client.on("error", (error) => {
    console.error(`[harness] ${databaseFailure("connection", error).message}`);
  });

  await withDatabaseClient(
    {
      connect: async () => {
        await client.connect();
      },
      end: async () => {
        await client.end();
      },
    },
    () =>
      preflight(client as unknown as PreflightClient, {
        database: confirmations.database,
        localMigrations,
      }),
  );

  if (sha256File(SOURCE_TEST) !== sourceHash) {
    throw new HarnessError("SOURCE_CHANGED", "source changed before Vitest");
  }

  vitestLaunched = true;
  const result = spawnSync(process.execPath, buildVitestArgs(tempDir), {
    cwd: REPO_ROOT,
    env: childEnvironment,
    stdio: "inherit",
  });

  if (result.error) {
    recordFailure(
      "vitest_launch",
      "RUN",
      new HarnessError("VITEST_LAUNCH", result.error.message),
    );
  }
  if (result.signal) {
    recordFailure(
      "vitest_signal",
      "RUN",
      new HarnessError("VITEST_SIGNAL", `Vitest terminated by signal ${result.signal}`),
    );
  }
  if (typeof result.status === "number") {
    vitestExitCode = result.status;
  } else if (!result.signal && !result.error) {
    recordFailure(
      "vitest_status",
      "RUN",
      new HarnessError("VITEST_STATUS", "Vitest returned no exit code"),
    );
  }
}

async function runCli(): Promise<void> {
  try {
    await main();
  } catch (error) {
    recordFailure("main", "RUN", error);
  } finally {
    runIsolated("post_run_source_hash", "SOURCE", () => {
      if (sourceHash && sha256File(SOURCE_TEST) !== sourceHash) {
        throw new HarnessError("SOURCE_CHANGED", "source hash changed during the run");
      }
    });

    runIsolated("temp_test_content", "TREE", () => {
      if (tempDir && exists(tempDir) && tempTestPath && expectedCopy) {
        assertFileEquals(tempTestPath, expectedCopy);
      }
    });

    runIsolated("junction_cleanup", "JUNCTION", () => {
      if (junctionCreated && junctionPath && exists(junctionPath)) {
        if (!junctionVerified) {
          throw new HarnessError("JUNCTION_UNVERIFIED", "junction was not verified");
        }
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
      // An already absent directory has no ownership and nothing to delete.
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
      hasUnsafeFailure: shouldPreserveTempTree(
        failures.map((failure) => failure.category),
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
      runIsolated("parent_absence", "PARENT", () => {
        if (!tempDir) return;
        try {
          assertAbsent(tempDir);
        } catch (error) {
          parentState = "ABSENCE_UNVERIFIED";
          throw error;
        }
      });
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

  if (failures.length > 0) {
    process.exitCode = 1;
  } else if (vitestExitCode === null) {
    process.exitCode = 1;
  } else {
    process.exitCode = vitestExitCode;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) await runCli();
