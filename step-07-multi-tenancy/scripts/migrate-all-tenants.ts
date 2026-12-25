/**
 * All-tenant migration CLI.
 *
 * Enumerates the shared database and every active enterprise database from the
 * D1 tenant registry, preflights all of them, then migrates each through the
 * existing migration runner.
 *
 * Usage:
 *   node --env-file-if-exists=.env.migrations scripts/migrate-all-tenants.ts \
 *     --target production --dry-run
 *   node --env-file-if-exists=.env.migrations scripts/migrate-all-tenants.ts \
 *     --target production --yes --confirm-production
 */
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  isAllTenantEnvironment,
  MigrationError,
  type AllTenantEnvironment,
} from "./migrate.ts";
import {
  runAllTenantMigrations,
  type AllTenantRunDependencies,
  type AllTenantRunOptions,
} from "./lib/all-tenant-migrations.ts";
import { OperatorSeedError } from "./lib/operator-seed.ts";

export type AllTenantCliDependencies = Omit<
  AllTenantRunDependencies,
  "log"
> & {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
};

export function usageText(): string {
  return [
    "Usage: node scripts/migrate-all-tenants.ts --target <development|production> [options]",
    "",
    "Targets:",
    "  development  shared DATABASE_URL_STEP07_DEVELOPMENT plus active enterprise slots",
    "  production   shared DATABASE_URL_STEP07_PRODUCTION plus active enterprise slots",
    "",
    "Enterprise slot environment (n = 1..3, allowlisted):",
    "  DATABASE_URL_STEP07_<ENV>_HYPERDRIVE_ENT_<n>",
    "  EXPECTED_DATABASE_STEP07_<ENV>_HYPERDRIVE_ENT_<n>",
    "  EXPECTED_BRANCH_STEP07_<ENV>_HYPERDRIVE_ENT_<n>",
    "",
    "Registry read configuration (read-only):",
    "  STEP07_AUTH_D1_DATABASE and the approved AUTH_DB_ID",
    "",
    "Options:",
    "  --yes                 required for a development or production write",
    "  --confirm-production  additionally required for a production write",
    "  --dry-run             print targets and local migration files; never connects to databases",
    "  --help                show this help",
  ].join("\n");
}

export function parseAllTenantMigrationArgs(
  argv: string[],
): AllTenantRunOptions {
  let values: {
    target?: string;
    yes?: boolean;
    "dry-run"?: boolean;
    "confirm-production"?: boolean;
  };

  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        target: { type: "string" },
        yes: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        "confirm-production": { type: "boolean", default: false },
      },
      strict: true,
      tokens: true,
    });
    values = parsed.values;
  } catch {
    throw new MigrationError(
      "Invalid all-tenant migration arguments. Use --target development or --target production.",
    );
  }

  if (!values.target) {
    throw new MigrationError(
      "Missing --target. Use --target development or --target production.",
    );
  }
  if (!isAllTenantEnvironment(values.target)) {
    throw new MigrationError(
      "Unknown all-tenant migration target. Use development or production.",
    );
  }

  const environment: AllTenantEnvironment = values.target;
  const dryRun = values["dry-run"] ?? false;
  const yes = values.yes ?? false;
  const confirmProduction = values["confirm-production"] ?? false;

  if (confirmProduction && environment !== "production") {
    throw new MigrationError(
      "--confirm-production only applies to --target production.",
    );
  }
  if (!dryRun && !yes) {
    throw new MigrationError(
      `Target "${environment}" requires --yes because it can change a database.`,
    );
  }
  if (environment === "production" && !dryRun && !confirmProduction) {
    throw new MigrationError(
      'Target "production" requires --confirm-production as well as --yes.',
    );
  }

  return { environment, yes, dryRun, confirmProduction };
}

export async function main(
  argv: string[] = process.argv.slice(2),
  dependencies: AllTenantCliDependencies = {},
): Promise<number> {
  const stdout = dependencies.stdout ?? ((line: string) => console.log(line));
  const stderr = dependencies.stderr ?? ((line: string) => console.error(line));

  if (argv.includes("--help") || argv.includes("-h")) {
    stdout(usageText());
    return 0;
  }

  let options: AllTenantRunOptions;
  try {
    options = parseAllTenantMigrationArgs(argv);
  } catch (error) {
    if (error instanceof MigrationError) {
      stderr(error.message);
    } else {
      stderr(
        "Invalid all-tenant migration arguments. Use --target development or --target production.",
      );
    }
    return 1;
  }

  const {
    stdout: _stdout,
    stderr: _stderr,
    ...runDependencies
  } = dependencies;

  try {
    const result = await runAllTenantMigrations(options, {
      ...runDependencies,
      log: stdout,
    });
    return result.ok ? 0 : 1;
  } catch (error) {
    if (error instanceof MigrationError || error instanceof OperatorSeedError) {
      stderr(error.message);
    } else {
      stderr("All-tenant migration failed.");
    }
    return 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  process.exitCode = await main();
}
