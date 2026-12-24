/**
 * Operator-only demo sales loader.
 *
 * Usage:
 *   node --env-file-if-exists=.env.migrations scripts/seed-demo-sales-operator.ts \
 *     --target production --org-id <organization-id> [--yes --confirm-production]
 *
 * Environment (never printed):
 *   STEP07_OPERATOR_COOKIE      the signed-in Better Auth session cookie
 *   STEP07_WORKER_URL          the deployed Worker origin
 *   STEP07_AUTH_D1_DATABASE    the auth D1 database name
 *   AUTH_DB_ID                 the approved Step 07 auth D1 resource UUID
 *   DATABASE_URL_STEP07_PRODUCTION / DATABASE_URL_STEP07_DEVELOPMENT
 *
 * The operator identity comes from the Worker's verified session, never from
 * a command-line user ID. Preview is the default; a production write needs
 * both --yes and --confirm-production.
 */

import { pathToFileURL } from "node:url";
import { Client } from "pg";
import {
  authorizeOperatorTarget,
  createCfD1Query,
  createWorkerSessionVerifier,
  formatOperatorFailure,
  OperatorSeedError,
  OperatorStageError,
  parseOperatorArgs,
  previewOperatorSeed,
  resolveApprovedAuthDbId,
  runOperatorSeed,
  type D1Query,
  type OperatorArgs,
  type OperatorFailureStage,
  type OperatorIdentityVerifier,
  type OperatorLoadResult,
  type OperatorLoadTarget,
  type OperatorPreview,
  type OperatorQueryClient,
} from "./lib/operator-seed.ts";
import { resolveConnectionString } from "./migrate.ts";

export type OperatorCliClient = OperatorQueryClient & {
  connect: () => Promise<void>;
  end: () => Promise<void>;
};

export type OperatorCliDependencies = {
  env?: Record<string, string | undefined>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  createSessionVerifier?: (workerUrl: string) => OperatorIdentityVerifier;
  createD1Query?: (database: string, authDbId: string) => D1Query;
  authorizeTarget?: typeof authorizeOperatorTarget;
  resolveConnection?: (target: OperatorLoadTarget) => string;
  createClient?: (connectionString: string) => OperatorCliClient;
  previewSeed?: typeof previewOperatorSeed;
  runSeed?: typeof runOperatorSeed;
};

function usage(): string {
  return [
    "Usage: node scripts/seed-demo-sales-operator.ts --target <development|production> --org-id <id> [options]",
    "",
    "Options:",
    "  --yes                 allow writes (preview is the default)",
    "  --confirm-production  additionally required for a production write",
    "  --dry-run             force preview, even with --yes",
    "  --help                show this help",
    "",
    "Required environment: STEP07_OPERATOR_COOKIE, STEP07_WORKER_URL,",
    "STEP07_AUTH_D1_DATABASE, AUTH_DB_ID and the target's DATABASE_URL_* (in .env.migrations).",
  ].join("\n");
}

function formatCounts(label: string, counts: Record<string, unknown>): string {
  const entries = Object.entries(counts).map(([key, value]) => `${key}=${String(value)}`);
  return `${label}: ${entries.join(", ")}`;
}

function printPreview(preview: OperatorPreview, write: (line: string) => void): void {
  write(`Target company: ${preview.maskedOrgId}`);
  write(formatCounts("demo source", preview.demo as unknown as Record<string, unknown>));
  write(formatCounts("target now", preview.target as unknown as Record<string, unknown>));
  write(
    [
      `source missing: ${preview.sourceMissing}`,
      `target has rows: ${preview.targetHasRows}`,
      `already seeded: ${preview.alreadySeeded}`,
      `conflict: ${preview.conflict}`,
    ].join(", "),
  );
  write(
    preview.conflict
      ? "A confirmed load would be refused in this state."
      : preview.alreadySeeded
        ? "The target already holds exactly the demo dataset; a confirmed load would be a no-op."
        : "A confirmed load would copy the demo dataset into the target.",
  );
  write(
    "Preview only: it does not guarantee that loading will succeed. The confirmed path rechecks and reconciles in one transaction.",
  );
}

function printResult(result: OperatorLoadResult, write: (line: string) => void): void {
  write(`Target company: ${result.maskedOrgId}`);
  write(
    result.alreadySeeded
      ? "Already seeded: the target held exactly the demo dataset. Nothing was written."
      : "Seeded: the demo dataset was copied and reconciled.",
  );
  write(formatCounts("target now", result.target as unknown as Record<string, unknown>));
}

function safePgErrorCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error)) return "";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : "";
}

function createPgClient(
  connectionString: string,
  writeError: (line: string) => void,
): OperatorCliClient {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 5_000,
    query_timeout: 30_000,
    statement_timeout: 30_000,
    application_name: "learn-mcp-step-07-operator-seed",
  });
  client.on("error", (error: Error) => {
    // Fixed line and a short code only: never the message, which can carry a URL.
    const code = safePgErrorCode(error);
    writeError(
      `[operator-seed] stage=database_connection failed: pg client error${code ? ` (${code})` : ""}`,
    );
  });

  return {
    connect: async () => {
      await client.connect();
    },
    end: async () => {
      await client.end();
    },
    query: async (text, values) => {
      const result = await client.query(text, values);
      return { rows: result.rows as Array<Record<string, unknown>> };
    },
  };
}

export async function main(
  argv: string[] = process.argv.slice(2),
  dependencies: OperatorCliDependencies = {},
): Promise<number> {
  const env = dependencies.env ?? process.env;
  const stdout = dependencies.stdout ?? ((line: string) => console.log(line));
  const stderr = dependencies.stderr ?? ((line: string) => console.error(line));

  if (argv.includes("--help") || argv.includes("-h")) {
    stdout(usage());
    return 0;
  }

  let args: OperatorArgs;
  try {
    args = parseOperatorArgs(argv);
  } catch (error) {
    if (error instanceof OperatorSeedError) {
      stderr(error.message);
      stderr(usage());
      return 1;
    }
    stderr(
      "Invalid operator arguments. Use --target, --org-id, --yes, --confirm-production or --dry-run.",
    );
    return 1;
  }

  const cookie = env.STEP07_OPERATOR_COOKIE ?? "";
  const workerUrl = env.STEP07_WORKER_URL ?? "";
  const d1Database = env.STEP07_AUTH_D1_DATABASE ?? "";
  const authDbId = env.AUTH_DB_ID ?? "";
  if (!cookie || !workerUrl || !d1Database || !authDbId) {
    stderr(
      "Operator authorization is not configured. Set STEP07_OPERATOR_COOKIE, STEP07_WORKER_URL, STEP07_AUTH_D1_DATABASE and AUTH_DB_ID.",
    );
    return 1;
  }

  let client: OperatorCliClient | undefined;
  let stage: OperatorFailureStage = "worker_session";
  try {
    // Identity first: a server-verified session, then the D1 membership and
    // registry checks. No connection is opened before both succeed.
    const createSessionVerifier =
      dependencies.createSessionVerifier ?? createWorkerSessionVerifier;
    const identity = await createSessionVerifier(workerUrl)(cookie);
    if (!identity) {
      throw new OperatorStageError(
        "worker_session",
        "The operator session could not be verified. Sign in again.",
      );
    }

    stage = "d1_authorization";
    const approvedAuthDbId = resolveApprovedAuthDbId(authDbId);
    const createD1Query =
      dependencies.createD1Query ??
      ((database: string, id: string) => createCfD1Query(database, id));
    const authorizeTarget = dependencies.authorizeTarget ?? authorizeOperatorTarget;
    const authorized = await authorizeTarget({
      orgId: args.orgId,
      operatorUserId: identity.userId,
      d1: createD1Query(d1Database, approvedAuthDbId),
    });
    stdout(
      `Authorized: ${authorized.orgName} (${authorized.maskedOrgId}), roles=${authorized.roles.join(",")}, tier=${authorized.tier}/${authorized.databaseBinding}`,
    );

    stage = "database_connection";
    const resolveConnection =
      dependencies.resolveConnection ?? resolveConnectionString;
    const connectionString = resolveConnection(args.target);
    const createClient =
      dependencies.createClient ??
      ((value: string) => createPgClient(value, stderr));
    client = createClient(connectionString);
    await client.connect();

    if (args.dryRun) {
      stage = "preview";
      const previewSeed = dependencies.previewSeed ?? previewOperatorSeed;
      printPreview(
        await previewSeed(client, args.orgId, { target: args.target }),
        stdout,
      );
    } else {
      stage = "load";
      const runSeed = dependencies.runSeed ?? runOperatorSeed;
      printResult(
        await runSeed(client, args.orgId, { target: args.target }),
        stdout,
      );
    }
    return 0;
  } catch (error) {
    const failureStage =
      error instanceof OperatorStageError ? error.stage : stage;
    stderr(formatOperatorFailure(failureStage, error));
    return 1;
  } finally {
    if (client) {
      await client.end().catch(() => {});
    }
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main()
    .then((exitCode) => {
      if (exitCode !== 0) process.exitCode = exitCode;
    })
    .catch(() => {
      console.error("The operator seed failed. Nothing was committed.");
      process.exitCode = 1;
    });
}
