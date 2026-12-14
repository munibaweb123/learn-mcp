/**
 * Isolated harness for the migration 0006 integration suite.
 *
 * It never modifies the parent shell environment. It parses .env.migrations
 * with one strict parser, builds an explicit child environment, and launches
 * Vitest only after every safety check passes.
 *
 * It is prepared for a future authorized run and has not been executed.
 *
 * Usage (after confirming the target in the Neon Console):
 *   node scripts/harness/run-0006-isolated.ts \
 *     --confirmed-project gentle-wave-30714092 \
 *     --confirmed-branch <neon-branch-id> \
 *     --confirmed-database neondb
 */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const ENV_FILE = path.join(REPO_ROOT, ".env.migrations");
const SOURCE_TEST = path.join(
  REPO_ROOT,
  "test",
  "migrations",
  "0006.integration.test.ts",
);
const VITEST = path.join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
const VITEST_CONFIG = path.join(REPO_ROOT, "vitest.migrations.config.ts");
const REPO_NODE_MODULES = path.join(REPO_ROOT, "node_modules");
const PACKAGE_JSON = '{ "type": "module" }';
const EXPECTED_PROJECT = "gentle-wave-30714092";

type Failure = {
  operation: string;
  category: string;
  message: string;
  vitestLaunched: boolean;
  vitestExitCode: number | null;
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
  | "PRESERVED"
  | "CLEANUP_FAILED"
  | "ABSENCE_UNVERIFIED" = "PENDING";

function safeMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/postgres(ql)?:\/\/\S+/gi, "[redacted connection string]")
    .slice(0, 300);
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

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256File(file: string): string {
  return sha256(fs.readFileSync(file));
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
    throw new HarnessError("ABSENCE_CHECK_FAILED", `could not prove absence (${code ?? "unknown"})`);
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
 * One authoritative parser. Accepts only the documented narrow grammar and
 * never includes an invalid line or value in an error message.
 */
function parseDatabaseUrlTest(bytes: Buffer): string {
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
        throw new HarnessError("ENV_EXPORT", `line ${lineNumber} exports a database target`);
      }
      continue;
    }

    if (line !== line.trim()) {
      throw new HarnessError("ENV_WHITESPACE", `line ${lineNumber} has surrounding whitespace`);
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
      throw new HarnessError("ENV_UNEXPECTED_TARGET", `line ${lineNumber} declares an unexpected database target`);
    }
    if (found !== null) {
      throw new HarnessError("ENV_DUPLICATE", `line ${lineNumber} duplicates DATABASE_URL_TEST`);
    }
    if (value.length === 0) {
      throw new HarnessError("ENV_EMPTY", `line ${lineNumber} has an empty value`);
    }
    if (!valuePattern.test(value)) {
      throw new HarnessError("ENV_VALUE_CHARSET", `line ${lineNumber} has a disallowed value character`);
    }
    found = value;
  }

  if (found === null) {
    throw new HarnessError("ENV_MISSING", "DATABASE_URL_TEST is missing");
  }
  return found;
}

/**
 * Proves the temporary copy differs from the original only by removing
 * ".skip" from the single activation marker.
 */
function transformSource(bytes: Buffer): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new HarnessError("SOURCE_BOM", "source starts with a BOM");
  }

  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const source = decoder.decode(bytes);
  const roundTrip = Buffer.from(source, "utf8");
  if (!bytes.equals(roundTrip)) {
    throw new HarnessError("SOURCE_ENCODING", "source is not canonical UTF-8");
  }

  const marker = "describe.skip(";
  const index = source.indexOf(marker);
  if (index < 0 || source.indexOf(marker, index + 1) >= 0) {
    throw new HarnessError("SOURCE_MARKER", "expected exactly one describe.skip(");
  }

  const copy =
    source.slice(0, index) + "describe(" + source.slice(index + marker.length);
  const rebuilt =
    copy.slice(0, index) + marker + copy.slice(index + "describe(".length);
  if (rebuilt !== source) {
    throw new HarnessError("SOURCE_TRANSFORM", "transformation changed more than the marker");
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

function verifyJunction(): void {
  if (!junctionPath) throw new HarnessError("JUNCTION_STATE", "no junction path");
  const stat = fs.lstatSync(junctionPath);
  if (!stat.isSymbolicLink()) {
    throw new HarnessError("JUNCTION_TYPE", "junction is not a reparse link");
  }
  const target = fs.readlinkSync(junctionPath);
  if (normalizeWindowsPath(target) !== normalizeWindowsPath(REPO_NODE_MODULES)) {
    throw new HarnessError("JUNCTION_TARGET", "junction target is not the repository node_modules");
  }
}

function assertExactNames(dir: string, expected: string[]): void {
  const actual = fs
    .readdirSync(dir)
    .map((name) => name.toLowerCase())
    .sort();
  const wanted = expected.map((name) => name.toLowerCase()).sort();
  if (actual.join("\u0000") !== wanted.join("\u0000")) {
    throw new HarnessError("TREE_NAMES", "unexpected entries in a temporary directory");
  }
}

function verifyTreeInventory(expectJunction: boolean): void {
  if (!tempDir || !markerPath || !markerContent || !tempTestPath || !expectedCopy) {
    throw new HarnessError("TREE_STATE", "temporary state is incomplete");
  }
  assertNormalDirectory(tempDir);

  // Before the run the junction is present; during cleanup it is already gone.
  assertExactNames(
    tempDir,
    expectJunction
      ? [".harness-owner", "package.json", "test", "node_modules"]
      : [".harness-owner", "package.json", "test"],
  );

  if (expectJunction) {
    verifyJunction();
  } else if (junctionPath) {
    assertAbsent(junctionPath);
  }

  assertNormalFile(markerPath);
  assertNormalFile(path.join(tempDir, "package.json"));

  assertNormalDirectory(path.join(tempDir, "test"));
  assertExactNames(path.join(tempDir, "test"), ["migrations"]);

  assertNormalDirectory(path.join(tempDir, "test", "migrations"));
  assertExactNames(path.join(tempDir, "test", "migrations"), [
    "0006.integration.test.ts",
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
        throw new HarnessError("TREE_REPARSE", "unexpected reparse point in temporary tree");
      }
      if (stat.isDirectory()) walk(full);
    }
  };
  walk(path.join(tempDir, "test"));
}

function buildChildEnvironment(databaseUrl: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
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
      throw new HarnessError("ARG_UNKNOWN", "unknown flag or unexpected positional argument");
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

/** The exact Vitest invocation for the temporary copy of the 0006 suite. */
export function buildVitestArgs(tempDir: string): string[] {
  return [
    VITEST,
    "run",
    "--config",
    VITEST_CONFIG,
    "--root",
    tempDir,
    "test/migrations/0006.integration.test.ts",
  ];
}

function main(): void {
  const confirmations = parseConfirmationArgs(process.argv.slice(2));

  for (const required of [SOURCE_TEST, ENV_FILE, VITEST, VITEST_CONFIG]) {
    if (!exists(required)) {
      throw new HarnessError("MISSING_PATH", `required path is missing: ${path.basename(required)}`);
    }
  }
  if (!fs.statSync(REPO_NODE_MODULES).isDirectory()) {
    throw new HarnessError("MISSING_MODULES", "repository node_modules is missing");
  }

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

  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "learn-mcp-0006-"));
  assertNormalDirectory(tempDir);

  markerPath = path.join(tempDir, ".harness-owner");
  markerContent = `${randomUUID()} ${process.pid} ${new Date().toISOString()}`;
  fs.writeFileSync(markerPath, markerContent, { flag: "wx", encoding: "utf8" });
  assertNormalFile(markerPath);

  const testDir = path.join(tempDir, "test", "migrations");
  fs.mkdirSync(testDir, { recursive: true });
  fs.writeFileSync(path.join(tempDir, "package.json"), PACKAGE_JSON, "utf8");
  tempTestPath = path.join(testDir, "0006.integration.test.ts");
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
    throw new HarnessError("SOURCE_CHANGED", "source changed before Vitest");
  }

  const childEnvironment = buildChildEnvironment(databaseUrl);

  vitestLaunched = true;
  const result = spawnSync(
    process.execPath,
    buildVitestArgs(tempDir),
    {
      cwd: REPO_ROOT,
      env: childEnvironment,
      stdio: "inherit",
    },
  );

  if (result.error) {
    recordFailure("vitest_launch", "RUN", new HarnessError("VITEST_LAUNCH", result.error.message));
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

function runCli(): void {
  try {
    main();
  } catch (error) {
    recordFailure("main", "RUN", error);
  } finally {
    runIsolated("post_run_source_hash", "SOURCE", () => {
      if (sourceHash && sha256File(SOURCE_TEST) !== sourceHash) {
        throw new HarnessError("SOURCE_CHANGED", "source hash changed during the run");
      }
    });

    runIsolated("temp_test_content", "TREE", () => {
      if (tempTestPath && expectedCopy) assertFileEquals(tempTestPath, expectedCopy);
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

    const unsafe = failures.some(
      (failure) => failure.category === "JUNCTION" || failure.category === "TREE",
    );
    if (unsafe) {
      parentState = "PRESERVED";
      recordFailure(
        "parent_cleanup",
        "PARENT",
        new HarnessError(
          "PARENT_PRESERVED",
          `temporary directory preserved at ${tempDir ?? "(unknown)"}`,
        ),
      );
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

if (invokedDirectly) runCli();
