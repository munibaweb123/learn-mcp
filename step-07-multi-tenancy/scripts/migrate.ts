import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "pg";
import { safeDatabaseLogFields } from "../src/db/errors.ts";
import { parseLocalTestConnection } from "../src/db/local-test-connection.ts";

const MIGRATIONS_DIRECTORY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../db/migrations",
);
const MIGRATION_FILENAME = /^\d{4}_[a-z0-9_]+\.sql$/;
const MIGRATION_LOCK_KEY = 0x53544550; // "STEP" as a stable 32-bit advisory-lock key.
// "STEPG": a session-level planning lock that serializes the ledger check and
// the migrations that follow it. The per-migration lock above protects one
// migration at a time, not the decision about which migrations may run.
const MIGRATION_PLAN_LOCK_KEY = 0x53544547;

const TARGET_ENVIRONMENT = {
  test: "DATABASE_URL_TEST",
  "local-test": "DATABASE_URL_LOCAL_TEST",
  development: "DATABASE_URL_STEP07_DEVELOPMENT",
  production: "DATABASE_URL_STEP07_PRODUCTION",
} as const;

export type MigrationTarget = keyof typeof TARGET_ENVIRONMENT;

function isMigrationTarget(value: unknown): value is MigrationTarget {
  return typeof value === "string" && Object.hasOwn(TARGET_ENVIRONMENT, value);
}

/** Environments that may have dedicated enterprise databases. */
export const ALL_TENANT_ENVIRONMENTS = ["development", "production"] as const;
export type AllTenantEnvironment = (typeof ALL_TENANT_ENVIRONMENTS)[number];

export function isAllTenantEnvironment(value: unknown): value is AllTenantEnvironment {
  return (
    typeof value === "string" &&
    (ALL_TENANT_ENVIRONMENTS as readonly string[]).includes(value)
  );
}

/** The only allowlisted enterprise database bindings. */
export const ENTERPRISE_DATABASE_BINDINGS = [
  "HYPERDRIVE_ENT_1",
  "HYPERDRIVE_ENT_2",
  "HYPERDRIVE_ENT_3",
] as const;
export type EnterpriseDatabaseBinding =
  (typeof ENTERPRISE_DATABASE_BINDINGS)[number];

export function isEnterpriseDatabaseBinding(
  value: unknown,
): value is EnterpriseDatabaseBinding {
  return (
    typeof value === "string" &&
    (ENTERPRISE_DATABASE_BINDINGS as readonly string[]).includes(value)
  );
}

export type DatabaseMigrationTarget = MigrationTarget | EnterpriseDatabaseBinding;

function isDatabaseMigrationTarget(value: unknown): value is DatabaseMigrationTarget {
  return isMigrationTarget(value) || isEnterpriseDatabaseBinding(value);
}

export type ExpectedDatabaseIdentity = {
  database: string;
  branch: string;
};

type EnterpriseEnvironmentVariables = {
  connection: string;
  expectedDatabase: string;
  expectedBranch: string;
};

/**
 * Explicit allowlist from each enterprise binding and environment to the
 * operator-supplied environment variables. No variable name is derived from
 * untrusted input, and no connection string or expected identity is shared
 * across slots.
 */
const ENTERPRISE_TARGET_ENVIRONMENT_VARIABLES: Record<
  AllTenantEnvironment,
  Record<EnterpriseDatabaseBinding, EnterpriseEnvironmentVariables>
> = {
  development: {
    HYPERDRIVE_ENT_1: {
      connection: "DATABASE_URL_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1",
      expectedDatabase: "EXPECTED_DATABASE_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1",
      expectedBranch: "EXPECTED_BRANCH_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1",
    },
    HYPERDRIVE_ENT_2: {
      connection: "DATABASE_URL_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_2",
      expectedDatabase: "EXPECTED_DATABASE_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_2",
      expectedBranch: "EXPECTED_BRANCH_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_2",
    },
    HYPERDRIVE_ENT_3: {
      connection: "DATABASE_URL_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_3",
      expectedDatabase: "EXPECTED_DATABASE_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_3",
      expectedBranch: "EXPECTED_BRANCH_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_3",
    },
  },
  production: {
    HYPERDRIVE_ENT_1: {
      connection: "DATABASE_URL_STEP07_PRODUCTION_HYPERDRIVE_ENT_1",
      expectedDatabase: "EXPECTED_DATABASE_STEP07_PRODUCTION_HYPERDRIVE_ENT_1",
      expectedBranch: "EXPECTED_BRANCH_STEP07_PRODUCTION_HYPERDRIVE_ENT_1",
    },
    HYPERDRIVE_ENT_2: {
      connection: "DATABASE_URL_STEP07_PRODUCTION_HYPERDRIVE_ENT_2",
      expectedDatabase: "EXPECTED_DATABASE_STEP07_PRODUCTION_HYPERDRIVE_ENT_2",
      expectedBranch: "EXPECTED_BRANCH_STEP07_PRODUCTION_HYPERDRIVE_ENT_2",
    },
    HYPERDRIVE_ENT_3: {
      connection: "DATABASE_URL_STEP07_PRODUCTION_HYPERDRIVE_ENT_3",
      expectedDatabase: "EXPECTED_DATABASE_STEP07_PRODUCTION_HYPERDRIVE_ENT_3",
      expectedBranch: "EXPECTED_BRANCH_STEP07_PRODUCTION_HYPERDRIVE_ENT_3",
    },
  },
};

export function resolveEnterpriseTargetConfiguration(
  binding: EnterpriseDatabaseBinding,
  environment: AllTenantEnvironment,
  environmentValues: Record<string, string | undefined> = process.env,
): { connectionString: string; expectedIdentity: ExpectedDatabaseIdentity } {
  if (!isEnterpriseDatabaseBinding(binding) || !isAllTenantEnvironment(environment)) {
    throw new MigrationError("Unknown enterprise database target configuration.");
  }

  const variables = ENTERPRISE_TARGET_ENVIRONMENT_VARIABLES[environment][binding];
  const connection = environmentValues[variables.connection];
  if (typeof connection !== "string" || connection.trim().length === 0) {
    throw new MigrationError(
      `No connection string is configured for enterprise target "${binding}" in ${environment}.`,
    );
  }

  const expectedDatabase = environmentValues[variables.expectedDatabase];
  const expectedBranch = environmentValues[variables.expectedBranch];
  if (
    typeof expectedDatabase !== "string" ||
    expectedDatabase.trim().length === 0 ||
    typeof expectedBranch !== "string" ||
    expectedBranch.trim().length === 0
  ) {
    throw new MigrationError(
      `No expected database identity is configured for enterprise target "${binding}" in ${environment}.`,
    );
  }

  return {
    connectionString: connection,
    expectedIdentity: {
      database: expectedDatabase.trim(),
      branch: expectedBranch.trim(),
    },
  };
}

type StepTarget = Exclude<MigrationTarget, "test" | "local-test">;

/**
 * The committed identity of each Step 07 target. This is a reviewed constant,
 * never read from the environment: a variable name or connection-string text
 * must not decide which branch a migration writes to.
 */
const TARGET_IDENTITY: Record<StepTarget, { database: string; branch: string }> = {
  development: { database: "neondb", branch: "br-jolly-flower-biofip99" },
  production: { database: "neondb", branch: "br-soft-dew-bik6lqbt" },
};

export function expectedSharedIdentity(
  environment: AllTenantEnvironment,
): ExpectedDatabaseIdentity {
  return { ...TARGET_IDENTITY[environment] };
}

/** Read-only identity probe: no transaction, no lock and no write. */
const IDENTITY_SQL =
  "SELECT current_database() AS database_name, current_setting('neon.branch_id', true) AS branch_id";

/**
 * The one database the local-test target may migrate. The local cluster has no
 * Neon branch identity, so its database name is the committed identity. This
 * is an additional safeguard: it does not prove that the cluster is fresh.
 */
const LOCAL_TEST_DATABASE = "learn_mcp_step07_test";

/** Read-only local identity probe: the database name only, never a host. */
const LOCAL_IDENTITY_SQL = "SELECT current_database() AS database_name";

export type MigrationArgs = {
  target: MigrationTarget;
  yes: boolean;
  dryRun: boolean;
  /** Extra confirmation for a production write, on top of --yes. */
  confirmProduction: boolean;
  /** Inclusive upper bound: a migration filename, or a four-digit prefix. */
  through?: string;
};

export type MigrationFile = {
  filename: string;
  sql: string;
  checksum: string;
};

export type AppliedMigration = {
  filename: string;
  checksum: string;
};

export type MigrationPlan = {
  pending: MigrationFile[];
  skipped: MigrationFile[];
};

export type MigrationQueryResult = {
  rows: Array<Record<string, unknown>>;
};

export type MigrationClient = {
  query: (text: string, values?: unknown[]) => Promise<MigrationQueryResult>;
};

/** An error whose message is deliberately safe to show to the operator. */
export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationError";
  }
}

export function parseMigrationArgs(argv: string[]): MigrationArgs {
  let values: {
    target?: string;
    through?: string;
    yes?: boolean;
    "dry-run"?: boolean;
    "confirm-production"?: boolean;
  };

  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        target: { type: "string" },
        through: { type: "string" },
        yes: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        "confirm-production": { type: "boolean", default: false },
      },
      strict: true,
      tokens: true,
    });
    // parseArgs keeps the last value of a repeated option, so count tokens.
    const throughCount = parsed.tokens.filter(
      (token) => token.kind === "option" && token.name === "through",
    ).length;
    if (throughCount > 1) {
      throw new MigrationError("Duplicate --through. Supply it once.");
    }
    values = parsed.values;
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    // parseArgs can include the offending positional value in its message.
    // That value might be a connection string, so never forward it.
    throw new MigrationError(
      "Invalid migration arguments. Use --target test, local-test, development or production.",
    );
  }

  if (!values.target) {
    throw new MigrationError(
      "Missing --target. Use --target test, --target local-test, --target development or --target production.",
    );
  }

  if (!isMigrationTarget(values.target)) {
    throw new MigrationError(
      "Unknown migration target. Use test, local-test, development or production.",
    );
  }

  const target = values.target;
  const dryRun = values["dry-run"] ?? false;
  const confirmProduction = values["confirm-production"] ?? false;

  if (target !== "test" && !dryRun && !values.yes) {
    throw new MigrationError(
      `Target "${target}" requires --yes because it can change a database.`,
    );
  }

  if (confirmProduction && target !== "production") {
    throw new MigrationError(
      '--confirm-production only applies to --target production.',
    );
  }

  if (target === "production" && !dryRun && !confirmProduction) {
    throw new MigrationError(
      'Target "production" requires --confirm-production as well as --yes.',
    );
  }

  const through = values.through;
  if (through !== undefined && (through.length === 0 || through.trim() !== through)) {
    throw new MigrationError(
      "Invalid --through value. Use a migration filename or a four-digit prefix.",
    );
  }

  return {
    target,
    yes: values.yes ?? false,
    dryRun,
    confirmProduction,
    ...(through !== undefined ? { through } : {}),
  };
}

/**
 * Resolve exactly one variable for the chosen target. There is deliberately no
 * fallback: a test run must never borrow the development or Step 07 database.
 * The returned value is never printed.
 *
 * The local-test target is validated by `parseLocalTestConnection` here, before
 * the caller can open a connection, so a remote host is rejected up front.
 */
export function resolveConnectionString(
  target: MigrationTarget,
  environment: Record<string, string | undefined> = process.env,
): string {
  const variable = TARGET_ENVIRONMENT[target];
  const value = environment[variable];

  if (typeof value !== "string" || value.trim().length === 0) {
    throw new MigrationError(
      `No connection string is configured for target "${target}" (${variable}).`,
    );
  }

  if (target === "local-test") {
    try {
      // The guard accepts only loopback hosts; its parsed URL is used only for
      // validation. The original string is returned so credentials and query
      // parameters are preserved exactly.
      parseLocalTestConnection(value);
    } catch {
      // Fixed message: never the URL, host, user or password.
      throw new MigrationError(
        "The local test connection is not a valid loopback PostgreSQL URL.",
      );
    }
  }

  return value;
}

export function usageText(): string {
  return [
    "Usage: node scripts/migrate.ts --target <test|local-test|development|production> [options]",
    "",
    "Targets (each reads exactly one environment variable):",
    "  test         DATABASE_URL_TEST (no branch or host identity check)",
    "  local-test   DATABASE_URL_LOCAL_TEST (loopback only; database must be",
    "               learn_mcp_step07_test)",
    "  development  DATABASE_URL_STEP07_DEVELOPMENT",
    "  production   DATABASE_URL_STEP07_PRODUCTION",
    "",
    "Options:",
    "  --yes                 required for a local-test, development or production write",
    "  --confirm-production  additionally required for a production write",
    "  --through <migration> apply only up to this filename or four-digit prefix",
    "  --dry-run             print the plan locally; never connects or writes",
    "  --help                show this help",
  ].join("\n");
}

/**
 * Proves the live connection is the intended target before anything writes.
 *
 * - `test`: no identity check (its URL has no host validation either).
 * - `local-test`: the database name must be exactly LOCAL_TEST_DATABASE, read
 *   with a plain current_database() probe. No Neon branch setting is used.
 * - `development` / `production`: the committed TARGET_IDENTITY must match
 *   both current_database() and neon.branch_id.
 *
 * The expected identity is a committed constant, not the environment-variable
 * name or the connection-string text. Errors never repeat the observed or the
 * expected identity values.
 */
export async function verifyTargetIdentity(
  client: MigrationClient,
  target: MigrationTarget,
): Promise<void> {
  if (!isMigrationTarget(target)) {
    throw new MigrationError(
      "Unknown migration target. Use test, local-test, development or production.",
    );
  }

  if (target === "test") return;

  if (target === "local-test") {
    let result: MigrationQueryResult;
    try {
      result = await client.query(LOCAL_IDENTITY_SQL);
    } catch {
      throw new MigrationError(
        'Could not verify the database identity for target "local-test". No migration was run.',
      );
    }

    const row = result.rows[0];
    const database = typeof row?.database_name === "string" ? row.database_name : "";

    if (database !== LOCAL_TEST_DATABASE) {
      throw new MigrationError(
        'Refusing to run migrations for target "local-test": the connected database is not the Step 07 local test database. No migration was run.',
      );
    }

    return;
  }

  const expected = TARGET_IDENTITY[target];
  await verifyExpectedDatabaseIdentity(client, target, expected);
}

/**
 * Read-only identity probe shared by shared and dedicated targets. It compares
 * current_database() and neon.branch_id with an independently configured
 * expectation and never repeats either value in an error.
 */
export async function verifyExpectedDatabaseIdentity(
  client: MigrationClient,
  label: string,
  expected: ExpectedDatabaseIdentity,
): Promise<ExpectedDatabaseIdentity> {
  let result: MigrationQueryResult;
  try {
    result = await client.query(IDENTITY_SQL);
  } catch {
    throw new MigrationError(
      `Could not verify the database identity for target "${label}". No migration was run.`,
    );
  }

  const row = result.rows[0];
  const database = typeof row?.database_name === "string" ? row.database_name : "";
  const branch = typeof row?.branch_id === "string" ? row.branch_id.trim() : "";

  if (database !== expected.database) {
    throw new MigrationError(
      `Refusing to run migrations for target "${label}": the connected database did not match the expected Step 07 database. No migration was run.`,
    );
  }

  if (branch !== expected.branch) {
    throw new MigrationError(
      `Refusing to run migrations for target "${label}": the connected branch did not match the expected Step 07 branch. No migration was run.`,
    );
  }

  return { database, branch };
}

/**
 * Read-only ledger inspection for preflighting a target before any writes.
 * It never creates schema_migrations: an absent table means no applied rows.
 */
export async function preflightMigrations(
  client: MigrationClient,
  migrations: MigrationFile[],
): Promise<MigrationPlan> {
  let tableCheck: MigrationQueryResult;
  try {
    tableCheck = await client.query(
      "SELECT to_regclass('schema_migrations') AS table_name",
    );
  } catch {
    throw new MigrationError(
      "Could not inspect the migration ledger. No migration was run.",
    );
  }

  const tableName = tableCheck.rows[0]?.table_name;
  let applied: AppliedMigration[] = [];
  if (typeof tableName === "string" && tableName.length > 0) {
    try {
      applied = await readAppliedMigrations(client);
    } catch {
      throw new MigrationError(
        "Could not read the migration ledger. No migration was run.",
      );
    }
  }

  return planMigrations(migrations, applied);
}

/** Validate names, ignore non-SQL files, and sort migrations bytewise. */
export function selectMigrationFilenames(names: string[]): string[] {
  const sqlFiles = names.filter((name) => name.endsWith(".sql"));
  const invalid = sqlFiles.filter((name) => !MIGRATION_FILENAME.test(name));

  if (invalid.length > 0) {
    throw new MigrationError(
      `Invalid migration filename(s): ${invalid.sort().join(", ")}`,
    );
  }

  return sqlFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export type MigrationDirectoryEntry = {
  name: string;
  isFile: () => boolean;
};

/** Directories that happen to end in `.sql` are not migrations. */
export function selectMigrationEntries(
  entries: MigrationDirectoryEntry[],
): string[] {
  return selectMigrationFilenames(
    entries.filter((entry) => entry.isFile()).map((entry) => entry.name),
  );
}

export function checksumSql(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

export async function loadMigrations(
  directory: string = MIGRATIONS_DIRECTORY,
): Promise<MigrationFile[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const filenames = selectMigrationEntries(entries);

  return Promise.all(
    filenames.map(async (filename) => {
      const sql = await readFile(path.join(directory, filename), "utf8");
      return { filename, sql, checksum: checksumSql(sql) };
    }),
  );
}

/**
 * Resolve --through to one discovered migration filename. An exact filename
 * wins; otherwise a four-digit prefix must match exactly one migration. Errors
 * never include the supplied value, which could be a connection string.
 */
export function resolveThroughFilename(
  through: string | undefined,
  migrations: MigrationFile[],
): string | null {
  if (through === undefined) return null;
  if (through.length === 0 || through.trim() !== through) {
    throw new MigrationError(
      "Invalid --through value. Use a migration filename or a four-digit prefix.",
    );
  }

  const filenames = migrations.map((migration) => migration.filename);
  if (filenames.includes(through)) return through;

  if (/^\d{4}$/.test(through)) {
    const matches = filenames.filter((filename) =>
      filename.startsWith(`${through}_`),
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new MigrationError(
        `Ambiguous --through prefix: it matches ${matches.length} migrations.`,
      );
    }
    throw new MigrationError("Unknown --through migration. Check db/migrations.");
  }

  throw new MigrationError(
    "Invalid --through value. Use a migration filename or a four-digit prefix.",
  );
}

/**
 * The inclusive range ending at cutoff, in the existing deterministic order.
 * `cutoff` must be a full migration filename returned by
 * resolveThroughFilename; a raw four-digit prefix is not accepted here.
 */
export function selectMigrationsThrough(
  migrations: MigrationFile[],
  cutoff: string,
): MigrationFile[] {
  // Filenames are zero-padded ASCII, so string order is the bytewise order
  // used by selectMigrationFilenames.
  return migrations.filter((migration) => migration.filename <= cutoff);
}

/**
 * Check every ledger row against the complete discovered set, even rows after
 * the cutoff, so a range run cannot hide a checksum mismatch or a vanished
 * migration. Then reject a database that is already past the cutoff.
 */
function assertAppliedMigrationsMatch(
  migrations: MigrationFile[],
  applied: AppliedMigration[],
): void {
  const appliedByFilename = new Map(
    applied.map((migration) => [migration.filename, migration.checksum]),
  );

  for (const migration of migrations) {
    const existingChecksum = appliedByFilename.get(migration.filename);
    if (existingChecksum !== undefined && existingChecksum !== migration.checksum) {
      throw new MigrationError(
        `Migration ${migration.filename} changed after it was applied.`,
      );
    }
  }

  // A recorded migration that disappeared from disk means the local history
  // and the database history disagree. Stop instead of silently ignoring it.
  const localFilenames = new Set(migrations.map((migration) => migration.filename));
  for (const appliedMigration of applied) {
    if (!localFilenames.has(appliedMigration.filename)) {
      throw new MigrationError(
        `Migration ${appliedMigration.filename} is recorded but missing from db/migrations.`,
      );
    }
  }
}

export function planMigrations(
  migrations: MigrationFile[],
  applied: AppliedMigration[],
): MigrationPlan {
  assertAppliedMigrationsMatch(migrations, applied);
  const appliedByFilename = new Set(applied.map((migration) => migration.filename));
  const pending: MigrationFile[] = [];
  const skipped: MigrationFile[] = [];

  for (const migration of migrations) {
    if (appliedByFilename.has(migration.filename)) {
      skipped.push(migration);
    } else {
      pending.push(migration);
    }
  }

  return { pending, skipped };
}

/**
 * Plan the inclusive range up to an already-resolved cutoff. Call
 * resolveThroughFilename first: a raw prefix is not a valid cutoff here, and
 * every filename sharing that prefix would sort after it.
 */
export function planMigrationsThrough(
  migrations: MigrationFile[],
  applied: AppliedMigration[],
  cutoff: string,
): MigrationPlan {
  assertAppliedMigrationsMatch(migrations, applied);

  const beyond = applied
    .map((migration) => migration.filename)
    .filter((filename) => filename > cutoff)
    .sort()[0];
  if (beyond !== undefined) {
    throw new MigrationError(
      `Database is already beyond the requested migration level (${cutoff}); ${beyond} is applied.`,
    );
  }

  return planMigrations(selectMigrationsThrough(migrations, cutoff), applied);
}

/** Print a dry-run preview; with a cutoff, only the selected range. */
export function printDryRun(
  migrations: MigrationFile[],
  cutoff: string | null,
  log: (line: string) => void = console.log,
): void {
  if (cutoff !== null) {
    log(`Through: ${cutoff} (inclusive)`);
  }
  const selected =
    cutoff === null ? migrations : selectMigrationsThrough(migrations, cutoff);
  for (const migration of selected) {
    log(`DRY RUN ${migration.filename}`);
  }
}

async function ensureSchemaMigrations(client: MigrationClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

async function readAppliedMigrations(
  client: MigrationClient,
): Promise<AppliedMigration[]> {
  const result = await client.query(
    'SELECT "filename", "checksum" FROM "schema_migrations" ORDER BY "filename"',
  );

  return result.rows.map((row) => ({
    filename: String(row.filename),
    checksum: String(row.checksum),
  }));
}

async function applyPendingMigrations(
  client: MigrationClient,
  pending: MigrationFile[],
  log: (line: string) => void = console.log,
): Promise<void> {
  for (const migration of pending) {
    await client.query("BEGIN");

    try {
      // The lock belongs to this transaction, so it is released on COMMIT or
      // ROLLBACK and two runners cannot apply the same migration together.
      await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);

      const already = await client.query(
        'SELECT "checksum" FROM "schema_migrations" WHERE "filename" = $1',
        [migration.filename],
      );
      const existingChecksum = already.rows[0]?.checksum;

      if (typeof existingChecksum === "string") {
        if (existingChecksum !== migration.checksum) {
          throw new MigrationError(
            `Migration ${migration.filename} changed after it was applied.`,
          );
        }

        await client.query("ROLLBACK");
        log(`SKIP ${migration.filename}`);
        continue;
      }

      await client.query(migration.sql);
      await client.query(
        'INSERT INTO "schema_migrations" ("filename", "checksum") VALUES ($1, $2)',
        [migration.filename, migration.checksum],
      );
      await client.query("COMMIT");
      log(`APPLIED ${migration.filename}`);
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The original failure is more useful than a rollback failure.
      }

      if (error instanceof MigrationError) throw error;

      console.error(
        `Migration ${migration.filename} failed and was rolled back.`,
        safeDatabaseLogFields(error),
      );
      throw new MigrationError(
        `Migration ${migration.filename} failed and was rolled back.`,
      );
    }
  }
}

export type MigrationRunOptions = {
  target: DatabaseMigrationTarget;
  /**
   * Required for a dedicated enterprise target: distinguishes development
   * and production confirmation requirements.
   */
  environment?: AllTenantEnvironment;
  /** Required for a dedicated enterprise target; never derived from its URL. */
  expectedIdentity?: ExpectedDatabaseIdentity;
  /** Required for a production write; parseMigrationArgs also enforces it. */
  confirmProduction?: boolean;
  dryRun?: boolean;
  through?: string;
  /** Optional line sink for caller-scoped output; defaults to console.log. */
  log?: (line: string) => void;
};

export async function runMigrations(
  client: MigrationClient,
  migrations: MigrationFile[],
  options: MigrationRunOptions,
): Promise<void> {
  // Validate at runtime too: a JavaScript caller can pass any string and the
  // type system is gone. This runs before any client query or write.
  if (!isDatabaseMigrationTarget(options.target)) {
    throw new MigrationError(
      "Unknown migration target. Use test, local-test, development or production.",
    );
  }

  // Resolve before touching the database so an invalid cutoff cannot write.
  const cutoff = resolveThroughFilename(options.through, migrations);
  const log = options.log ?? console.log;

  if (options.dryRun) {
    printDryRun(migrations, cutoff, log);
    return;
  }

  const enterpriseTarget = isEnterpriseDatabaseBinding(options.target);
  if (enterpriseTarget) {
    if (!isAllTenantEnvironment(options.environment)) {
      throw new MigrationError(
        "An enterprise migration target requires a development or production environment.",
      );
    }
    const expected = options.expectedIdentity;
    if (
      !expected ||
      typeof expected.database !== "string" ||
      expected.database.trim().length === 0 ||
      typeof expected.branch !== "string" ||
      expected.branch.trim().length === 0
    ) {
      throw new MigrationError(
        "An enterprise migration target requires an expected database identity.",
      );
    }
  }

  const requiresProductionConfirmation =
    options.target === "production" ||
    (enterpriseTarget && options.environment === "production");
  if (requiresProductionConfirmation && !options.confirmProduction) {
    const label = options.target === "production" ? "production" : options.target;
    throw new MigrationError(
      `Target "${label}" requires --confirm-production as well as --yes.`,
    );
  }

  // Identity comes first: before the planning lock, the ledger or any
  // transaction, so a wrong branch can never reach a write.
  if (enterpriseTarget) {
    await verifyExpectedDatabaseIdentity(
      client,
      options.target,
      options.expectedIdentity as ExpectedDatabaseIdentity,
    );
  } else {
    await verifyTargetIdentity(client, options.target as MigrationTarget);
  }

  // The per-migration locks protect one migration at a time. They do not stop
  // another runner from applying a migration beyond this run's cutoff between
  // the ledger check and the selected migrations. Every execution path takes
  // this session lock first, then the per-migration transaction lock, so the
  // order is consistent and cannot deadlock with itself.
  await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_PLAN_LOCK_KEY]);
  try {
    await ensureSchemaMigrations(client);
    const applied = await readAppliedMigrations(client);
    const plan =
      cutoff === null
        ? planMigrations(migrations, applied)
        : planMigrationsThrough(migrations, applied, cutoff);

    for (const migration of plan.skipped) {
      log(`SKIP ${migration.filename}`);
    }

    if (plan.pending.length === 0) {
      log("No pending migrations.");
      return;
    }

    await applyPendingMigrations(client, plan.pending, log);
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_PLAN_LOCK_KEY]);
    } catch {
      // A closed connection releases a session lock. Never mask the real error.
    }
  }
}

export type MigrationClientHandle = MigrationClient & {
  end: () => Promise<void>;
};

/**
 * Small injection points so the CLI wiring can be tested without a database.
 * The defaults are the real implementation; tests pass fakes.
 */
export type MigrationMainDependencies = {
  resolveConnectionString?: (target: MigrationTarget) => string;
  connect?: (connectionString: string) => Promise<MigrationClientHandle>;
  loadMigrations?: () => Promise<MigrationFile[]>;
};

export async function connectMigrationClient(
  connectionString: string,
): Promise<MigrationClientHandle> {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
    statement_timeout: 10_000,
    application_name: "learn-mcp-step-07-migrate",
  });

  // Attach this before connect(): an idle or dropped connection can emit an
  // error event later, and pg treats an unhandled one as a process-level crash.
  client.on("error", (error) => {
    console.error("[migrate] pg client error", safeDatabaseLogFields(error));
  });

  await client.connect();

  return {
    query: (text, values) => client.query(text, values),
    end: () => client.end(),
  };
}

export async function main(
  argv: string[] = process.argv.slice(2),
  dependencies: MigrationMainDependencies = {},
): Promise<void> {
  let target: MigrationTarget | undefined;

  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usageText());
    return;
  }

  try {
    const args = parseMigrationArgs(argv);
    target = args.target;
    const load = dependencies.loadMigrations ?? loadMigrations;
    const migrations = await load();
    // Resolve before any connection: an invalid or ambiguous cutoff must fail
    // locally. The resolved value is an exact filename, so passing it through
    // the execution path re-resolves deterministically without a raw prefix.
    const cutoff = resolveThroughFilename(args.through, migrations);

    console.log(`Target: ${args.target}`);

    if (args.dryRun) {
      console.log(
        "Dry run previews local migration files only; it does not test database connectivity or SQL validity.",
      );
      printDryRun(migrations, cutoff);
      return;
    }

    const resolve = dependencies.resolveConnectionString ?? resolveConnectionString;
    const connect = dependencies.connect ?? connectMigrationClient;
    const connectionString = resolve(args.target);

    const client = await connect(connectionString);
    try {
      await runMigrations(client, migrations, {
        target: args.target,
        confirmProduction: args.confirmProduction,
        through: cutoff ?? undefined,
      });
    } finally {
      try {
        await client.end();
      } catch (error) {
        console.error("[migrate] failed to close pg client", safeDatabaseLogFields(error));
      }
    }
  } catch (error) {
    if (error instanceof MigrationError) {
      console.error(error.message);
    } else {
      console.error(
        target ? `Migration failed for target "${target}".` : "Migration failed.",
        safeDatabaseLogFields(error),
      );
    }
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  await main();
}
