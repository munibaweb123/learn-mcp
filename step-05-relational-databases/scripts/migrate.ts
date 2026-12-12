import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "pg";
import { safeDatabaseLogFields } from "../src/db/errors.ts";

const MIGRATIONS_DIRECTORY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../db/migrations",
);
const MIGRATION_FILENAME = /^\d{4}_[a-z0-9_]+\.sql$/;
const MIGRATION_LOCK_KEY = 0x53544550; // "STEP" as a stable 32-bit advisory-lock key.

const TARGET_ENVIRONMENT = {
  test: "DATABASE_URL_TEST",
  development: "DATABASE_URL",
  "step-05": "DATABASE_URL_STEP05",
} as const;

export type MigrationTarget = keyof typeof TARGET_ENVIRONMENT;

export type MigrationArgs = {
  target: MigrationTarget;
  yes: boolean;
  dryRun: boolean;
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
    yes?: boolean;
    "dry-run"?: boolean;
  };

  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        target: { type: "string" },
        yes: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
      },
      strict: true,
    });
    values = parsed.values;
  } catch {
    // parseArgs can include the offending positional value in its message.
    // That value might be a connection string, so never forward it.
    throw new MigrationError(
      "Invalid migration arguments. Use --target test, development or step-05.",
    );
  }

  if (!values.target) {
    throw new MigrationError(
      "Missing --target. Use --target test, --target development or --target step-05.",
    );
  }

  if (!Object.hasOwn(TARGET_ENVIRONMENT, values.target)) {
    throw new MigrationError(
      "Unknown migration target. Use test, development or step-05.",
    );
  }

  const target = values.target as MigrationTarget;
  const dryRun = values["dry-run"] ?? false;

  if (target !== "test" && !dryRun && !values.yes) {
    throw new MigrationError(
      `Target "${target}" requires --yes because it can change a shared database.`,
    );
  }

  return { target, yes: values.yes ?? false, dryRun };
}

/**
 * Resolve exactly one variable for the chosen target. There is deliberately no
 * fallback: a test run must never borrow the development or Step 05 database.
 * The returned value is never printed.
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

  return value;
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

export function planMigrations(
  migrations: MigrationFile[],
  applied: AppliedMigration[],
): MigrationPlan {
  const appliedByFilename = new Map(
    applied.map((migration) => [migration.filename, migration.checksum]),
  );
  const pending: MigrationFile[] = [];
  const skipped: MigrationFile[] = [];

  const localFilenames = new Set(migrations.map((migration) => migration.filename));

  for (const migration of migrations) {
    const existingChecksum = appliedByFilename.get(migration.filename);

    if (existingChecksum === undefined) {
      pending.push(migration);
    } else if (existingChecksum !== migration.checksum) {
      throw new MigrationError(
        `Migration ${migration.filename} changed after it was applied.`,
      );
    } else {
      skipped.push(migration);
    }
  }

  // A recorded migration that disappeared from disk means the local history
  // and the database history disagree. Stop instead of silently ignoring it.
  for (const appliedMigration of applied) {
    if (!localFilenames.has(appliedMigration.filename)) {
      throw new MigrationError(
        `Migration ${appliedMigration.filename} is recorded but missing from db/migrations.`,
      );
    }
  }

  return { pending, skipped };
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
        console.log(`SKIP ${migration.filename}`);
        continue;
      }

      await client.query(migration.sql);
      await client.query(
        'INSERT INTO "schema_migrations" ("filename", "checksum") VALUES ($1, $2)',
        [migration.filename, migration.checksum],
      );
      await client.query("COMMIT");
      console.log(`APPLIED ${migration.filename}`);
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

export async function runMigrations(
  client: MigrationClient,
  migrations: MigrationFile[],
  options: { dryRun?: boolean } = {},
): Promise<void> {
  if (options.dryRun) {
    for (const migration of migrations) {
      console.log(`DRY RUN ${migration.filename}`);
    }
    return;
  }

  await ensureSchemaMigrations(client);
  const applied = await readAppliedMigrations(client);
  const plan = planMigrations(migrations, applied);

  for (const migration of plan.skipped) {
    console.log(`SKIP ${migration.filename}`);
  }

  if (plan.pending.length === 0) {
    console.log("No pending migrations.");
    return;
  }

  await applyPendingMigrations(client, plan.pending);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  let target: MigrationTarget | undefined;

  try {
    const args = parseMigrationArgs(argv);
    target = args.target;
    const migrations = await loadMigrations();

    console.log(`Target: ${args.target}`);

    if (args.dryRun) {
      console.log(
        "Dry run previews local migration files only; it does not test database connectivity or SQL validity.",
      );
      for (const migration of migrations) {
        console.log(`DRY RUN ${migration.filename}`);
      }
      return;
    }

    const connectionString = resolveConnectionString(args.target);

    const client = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
      statement_timeout: 10_000,
      application_name: "learn-mcp-step-05-migrate",
    });

    client.on("error", (error) => {
      console.error("[migrate] pg client error", safeDatabaseLogFields(error));
    });

    let connected = false;
    try {
      await client.connect();
      connected = true;
      await runMigrations(client as unknown as MigrationClient, migrations);
    } finally {
      try {
        await client.end();
      } catch (error) {
        if (connected) {
          console.error("[migrate] failed to close pg client", safeDatabaseLogFields(error));
        }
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
