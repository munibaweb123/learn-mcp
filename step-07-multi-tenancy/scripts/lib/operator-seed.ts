/**
 * Operator-only demo sales loader.
 *
 * This module is used by `scripts/seed-demo-sales-operator.ts`, never by the
 * Worker. It is deliberately separate from `runSeedDemoSales`:
 *
 * - `runSeedDemoSales` assumes a client that can read the demo company and
 *   write the target in one statement. That only works for a role that
 *   bypasses row-level security.
 * - Every tenant table here is FORCE ROW LEVEL SECURITY, and this loader may
 *   not assume the connection bypasses it. So the demo rows are captured into
 *   transaction-local temporary tables while the demo tenant is set, and the
 *   copy runs with the verified target tenant set.
 *
 * Every read and write still carries an explicit `org_id` filter, as defense
 * in depth for a connection that does bypass RLS.
 *
 * Nothing in this module prints a connection string, a cookie or a full
 * organization identifier.
 */

import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  SEED_FINGERPRINT_TABLES,
  SEED_LOCK_KEY,
  SEED_SOURCE_ORG,
  readSeedFingerprint,
  readSeedSummaryFor,
  sameSeedFingerprint,
  summaryHasRows,
  type SeedFingerprint,
  type SeedSummary,
} from "../../src/sales-store.ts";
import { MigrationError, verifyTargetIdentity, type MigrationTarget } from "../migrate.ts";

const execFileAsync = promisify(execFile);

/** The same shape as a verified tenant identity in `src/tenant.ts`. */
const SAFE_IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The one approved Step 07 Worker origin. The session cookie is only ever
 * sent there: an arbitrary origin, a path, a query string, a fragment,
 * embedded credentials or plain HTTP are all refused.
 */
export const APPROVED_STEP07_WORKER_ORIGIN =
  "https://learn-mcp-step-07.shonni-munni.workers.dev";

/** The one approved Step 07 auth D1 resource identifier. */
export const APPROVED_STEP07_AUTH_DB_ID =
  "491b3483-d66a-4ac8-b3e1-006abd8c5d0d";

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const CLI_MAX_BUFFER = 10 * 1024 * 1024;

const SUPPORTED_TARGETS = ["development", "production"] as const;

export type OperatorLoadTarget = (typeof SUPPORTED_TARGETS)[number];

/** A database client: the Worker's tenant client, a pg client or a test fake. */
export type OperatorQueryClient = {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

/** Fixed-message error: never a URL, credential or identifier. */
export class OperatorSeedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperatorSeedError";
  }
}

/** A refusal that changed nothing. */
export class OperatorConflictError extends OperatorSeedError {
  constructor(message: string) {
    super(message);
    this.name = "OperatorConflictError";
  }
}

/** A refusal before any database connection was opened. */
export class OperatorAuthorizationError extends OperatorSeedError {
  constructor(message: string) {
    super(message);
    this.name = "OperatorAuthorizationError";
  }
}

export type OperatorFailureStage =
  | "worker_session"
  | "d1_authorization"
  | "database_connection"
  | "identity"
  | "preview"
  | "load";

const OPERATOR_FAILURE_MESSAGES: Record<OperatorFailureStage, string> = {
  worker_session: "The operator session could not be verified. Sign in again.",
  d1_authorization:
    "Operator authorization against the auth database failed. Nothing was committed.",
  database_connection: "Could not connect to the target database. Nothing was committed.",
  identity: "Could not verify the database identity. Nothing was committed.",
  preview: "The preview failed. Nothing was committed.",
  load: "The operator load failed and was rolled back. Nothing was committed.",
};

/** A failure already classified into one fixed, sanitized stage. */
export class OperatorStageError extends OperatorSeedError {
  readonly stage: OperatorFailureStage;

  constructor(stage: OperatorFailureStage, message: string) {
    super(message);
    this.name = "OperatorStageError";
    this.stage = stage;
  }
}

function toStageError(
  stage: OperatorFailureStage,
  error: unknown,
  fallback: string = OPERATOR_FAILURE_MESSAGES[stage],
): OperatorStageError {
  if (error instanceof OperatorStageError) return error;
  if (error instanceof OperatorSeedError || error instanceof MigrationError) {
    return new OperatorStageError(stage, error.message);
  }
  return new OperatorStageError(stage, fallback);
}

/**
 * Formats a failure with a fixed stage and a fixed or reviewed message.
 * Raw exceptions are never printed.
 */
export function formatOperatorFailure(
  stage: OperatorFailureStage,
  error: unknown,
): string {
  const detail =
    error instanceof OperatorStageError
      ? error.message
      : error instanceof OperatorSeedError || error instanceof MigrationError
        ? error.message
        : OPERATOR_FAILURE_MESSAGES[stage];
  return `[operator-seed] stage=${stage} failed: ${detail}`;
}

// ---------------------------------------------------------------------------
// Masking
// ---------------------------------------------------------------------------

/** Shows enough of an identifier to recognize it, never the whole value. */
export function maskIdentifier(value: string): string {
  if (!SAFE_IDENTIFIER.test(value)) return "***";
  if (value.length <= 8) return `${value.slice(0, 2)}…`;
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

export type OperatorArgs = {
  target: OperatorLoadTarget;
  orgId: string;
  yes: boolean;
  confirmProduction: boolean;
  dryRun: boolean;
};

function isOperatorTarget(value: string): value is OperatorLoadTarget {
  return (SUPPORTED_TARGETS as readonly string[]).includes(value);
}

/**
 * Parses the loader's own options. `test` and `local-test` are deliberately
 * absent: this loader is for a named environment only, with no fallback.
 */
export function parseOperatorArgs(argv: string[]): OperatorArgs {
  const seen = new Set<string>();
  const values: Record<string, string | boolean> = {};

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (!argument.startsWith("--")) {
      throw new OperatorSeedError("Unexpected argument. Use --target, --org-id, --yes, --confirm-production or --dry-run.");
    }

    const name = argument.split("=")[0] ?? argument;
    if (seen.has(name)) throw new OperatorSeedError(`Duplicate option ${name}.`);
    seen.add(name);

    if (name === "--yes" || name === "--confirm-production" || name === "--dry-run") {
      values[name] = true;
      continue;
    }

    if (name !== "--target" && name !== "--org-id") {
      throw new OperatorSeedError("Unknown option. Use --target, --org-id, --yes, --confirm-production or --dry-run.");
    }

    const inline = argument.includes("=") ? argument.slice(argument.indexOf("=") + 1) : undefined;
    const value = inline ?? argv[index + 1];
    if (inline === undefined) index += 1;
    if (value === undefined || value.startsWith("--")) {
      throw new OperatorSeedError(`Missing value for ${name}.`);
    }
    values[name] = value;
  }

  const target = values["--target"];
  if (typeof target !== "string") {
    throw new OperatorSeedError("Missing --target. Use --target development or --target production.");
  }
  if (!isOperatorTarget(target)) {
    throw new OperatorSeedError("Unknown target. Use --target development or --target production.");
  }

  const orgId = typeof values["--org-id"] === "string" ? values["--org-id"].trim() : "";
  if (!orgId) throw new OperatorSeedError("Missing --org-id.");
  if (!SAFE_IDENTIFIER.test(orgId)) {
    throw new OperatorSeedError("The organization identifier is not valid.");
  }
  if (orgId === SEED_SOURCE_ORG) {
    throw new OperatorSeedError("The demo company cannot be a loading target.");
  }

  const yes = values["--yes"] === true;
  const confirmProduction = values["--confirm-production"] === true;
  // Preview is the default: only --yes turns it into a write.
  const dryRun = values["--dry-run"] === true || !yes;

  if (confirmProduction && target !== "production") {
    throw new OperatorSeedError("--confirm-production only applies to --target production.");
  }
  if (!dryRun && target === "production" && !confirmProduction) {
    throw new OperatorSeedError('Target "production" requires --confirm-production as well as --yes.');
  }

  return { target, orgId, yes, confirmProduction, dryRun };
}

// ---------------------------------------------------------------------------
// Operator identity
// ---------------------------------------------------------------------------

export type OperatorIdentity = { userId: string };

/**
 * Resolves the signed-in application user from an operator-supplied session
 * cookie. It is a server answer, not a caller-supplied user ID.
 */
export type OperatorIdentityVerifier = (
  cookie: string,
) => Promise<OperatorIdentity | undefined>;

/**
 * Validates the Worker origin before any cookie is sent: exactly the approved
 * Step 07 HTTPS origin, with no credentials, path, query string or fragment.
 */
export function assertApprovedWorkerOrigin(workerUrl: string): URL {
  let url: URL;
  try {
    url = new URL(workerUrl);
  } catch {
    throw new OperatorAuthorizationError("The Worker URL is not a valid URL.");
  }

  if (url.protocol !== "https:") {
    throw new OperatorAuthorizationError("The Worker URL must use HTTPS.");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new OperatorAuthorizationError("The Worker URL must not embed credentials.");
  }
  if (url.pathname !== "/") {
    throw new OperatorAuthorizationError("The Worker URL must not have a path.");
  }
  if (url.search.length > 0) {
    throw new OperatorAuthorizationError("The Worker URL must not have a query string.");
  }
  if (url.hash.length > 0) {
    throw new OperatorAuthorizationError("The Worker URL must not have a fragment.");
  }
  if (url.origin !== APPROVED_STEP07_WORKER_ORIGIN) {
    throw new OperatorAuthorizationError("The Worker URL is not the approved Step 07 origin.");
  }

  return url;
}

/**
 * Verifies the operator's Better Auth session against the deployed Worker.
 *
 * The cookie is passed in an environment variable, never on the command line,
 * and is never logged. The returned user ID is shape-checked here and is the
 * only identity the authorization step accepts.
 */
export function createWorkerSessionVerifier(
  workerUrl: string,
  fetchImpl: typeof fetch = fetch,
): OperatorIdentityVerifier {
  const origin = assertApprovedWorkerOrigin(workerUrl);
  const endpoint = new URL("/api/auth/get-session", origin);

  return async (cookie) => {
    if (cookie.trim().length === 0) return undefined;

    const response = await fetchImpl(endpoint, {
      method: "GET",
      headers: { cookie, accept: "application/json" },
      // A redirect could forward the cookie to another origin.
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return undefined;

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return undefined;
    }

    const user =
      typeof body === "object" && body !== null && "user" in body
        ? (body as { user?: unknown }).user
        : undefined;
    const id =
      typeof user === "object" && user !== null && "id" in user
        ? (user as { id?: unknown }).id
        : undefined;

    return typeof id === "string" && SAFE_IDENTIFIER.test(id) ? { userId: id } : undefined;
  };
}

// ---------------------------------------------------------------------------
// Target authorization (read-only D1 checks)
// ---------------------------------------------------------------------------

export type D1Row = Record<string, unknown>;
export type D1Query = (sql: string) => Promise<D1Row[]>;

/** A validated identifier as a SQL literal. Anything else is refused. */
export function sqlIdentifierLiteral(value: string): string {
  if (!SAFE_IDENTIFIER.test(value)) {
    throw new OperatorAuthorizationError("An identifier for the auth database check is not valid.");
  }
  return `'${value}'`;
}

export type AuthorizedOperatorTarget = {
  maskedOrgId: string;
  orgName: string;
  roles: string[];
  tier: "shared";
  databaseBinding: "HYPERDRIVE";
};

function parseRoles(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return [...new Set(value.split(",").map((part) => part.trim()).filter(Boolean))].sort();
}

/**
 * Proves the target company exists once, that this operator holds exactly one
 * owner/admin membership in it, and that its registry row is an active shared
 * tenant on the HYPERDRIVE binding. Every failure refuses; nothing falls back.
 */
export async function authorizeOperatorTarget(input: {
  orgId: string;
  operatorUserId: string;
  d1: D1Query;
}): Promise<AuthorizedOperatorTarget> {
  const { orgId, operatorUserId, d1 } = input;

  if (!SAFE_IDENTIFIER.test(orgId) || !SAFE_IDENTIFIER.test(operatorUserId)) {
    throw new OperatorAuthorizationError("The operator or company identity is not valid.");
  }
  if (orgId === SEED_SOURCE_ORG) {
    throw new OperatorAuthorizationError("The demo company cannot be a loading target.");
  }

  const organizations = await d1(
    `SELECT id, name FROM organization WHERE id = ${sqlIdentifierLiteral(orgId)}`,
  );
  if (organizations.length !== 1) {
    throw new OperatorAuthorizationError("The target company was not found exactly once in the auth database.");
  }

  const memberships = await d1(
    `SELECT id, role FROM member WHERE organizationId = ${sqlIdentifierLiteral(orgId)} AND userId = ${sqlIdentifierLiteral(operatorUserId)}`,
  );
  if (memberships.length !== 1) {
    throw new OperatorAuthorizationError("Exactly one membership is required for the operator in the target company.");
  }

  const roles = parseRoles(memberships[0]?.role);
  if (!roles.includes("owner") && !roles.includes("admin")) {
    throw new OperatorAuthorizationError("The operator must be an owner or an admin of the target company.");
  }

  const tenants = await d1(
    `SELECT org_id, tier, database_binding, status FROM tenants WHERE org_id = ${sqlIdentifierLiteral(orgId)}`,
  );
  if (tenants.length !== 1) {
    throw new OperatorAuthorizationError("The target company is not registered exactly once on this server.");
  }

  const tenant = tenants[0] ?? {};
  if (tenant.status !== "active") {
    throw new OperatorAuthorizationError("The target company is not an active tenant.");
  }
  if (tenant.tier !== "shared") {
    throw new OperatorAuthorizationError("Enterprise companies are not supported by this loader.");
  }
  if (tenant.database_binding !== "HYPERDRIVE") {
    throw new OperatorAuthorizationError("The target company is not bound to the shared database.");
  }

  return {
    maskedOrgId: maskIdentifier(orgId),
    orgName: String(organizations[0]?.name ?? ""),
    roles,
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };
}

// ---------------------------------------------------------------------------
// Cloudflare CLI D1 access (read-only)
// ---------------------------------------------------------------------------

export type D1CommandRunner = (command: string, args: string[]) => Promise<string>;

/**
 * Requires the exact approved Step 07 auth D1 resource identifier. The
 * supplied value is never repeated in the error.
 */
export function resolveApprovedAuthDbId(
  value: string | undefined = process.env.AUTH_DB_ID,
): string {
  const id = typeof value === "string" ? value.trim() : "";
  if (id !== APPROVED_STEP07_AUTH_DB_ID) {
    throw new OperatorAuthorizationError(
      "AUTH_DB_ID is not the approved Step 07 auth D1 database identifier.",
    );
  }
  return id;
}

/** Absolute project-local CLI shim path on Windows, or the existing command elsewhere. */
export function resolveProjectCfCommand(
  platform: NodeJS.Platform = process.platform,
  projectRoot: string = PROJECT_ROOT,
): string {
  if (platform !== "win32") return "cf";
  return path.resolve(projectRoot, "node_modules", ".bin", "cf.cmd");
}

/** A neutral directory outside the project so cloudflare.config.ts is never loaded. */
export function resolveNeutralCliCwd(
  projectRoot: string = PROJECT_ROOT,
  tempDirectory: string = os.tmpdir(),
): string {
  const root = path.resolve(projectRoot);
  const neutral = path.resolve(tempDirectory);
  const relative = path.relative(root, neutral);
  if (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  ) {
    throw new OperatorAuthorizationError(
      "No neutral working directory is available for the Cloudflare CLI.",
    );
  }
  return neutral;
}

function quoteWindowsCmdArgument(value: string): string {
  if (typeof value !== "string" || /[\u0000-\u001f"%!]/.test(value)) {
    throw new OperatorAuthorizationError(
      "A Cloudflare CLI argument is not safe to pass on Windows.",
    );
  }
  return `"${value}"`;
}

export type CfSubprocessInvocation = {
  command: string;
  args: string[];
  options: {
    cwd: string;
    windowsHide: true;
    maxBuffer: number;
    windowsVerbatimArguments?: boolean;
  };
};

/**
 * Builds the exact subprocess invocation. Windows starts the project-local
 * `.cmd` shim through cmd.exe with every argument quoted and dangerous
 * characters refused, so no shell interpolation is possible.
 */
export function buildCfSubprocessInvocation(
  command: string,
  args: string[],
  environment: {
    platform?: NodeJS.Platform;
    projectRoot?: string;
    neutralCwd?: string;
    comspec?: string;
  } = {},
): CfSubprocessInvocation {
  const platform = environment.platform ?? process.platform;
  const projectRoot = environment.projectRoot ?? PROJECT_ROOT;
  const cwd = resolveNeutralCliCwd(projectRoot, environment.neutralCwd);
  const options = {
    cwd,
    windowsHide: true as const,
    maxBuffer: CLI_MAX_BUFFER,
  };

  if (platform !== "win32") {
    return { command, args: [...args], options };
  }

  const cfCmd = resolveProjectCfCommand("win32", projectRoot);
  const quotedExecutable = quoteWindowsCmdArgument(cfCmd);
  const quotedArgs = args.map((arg) => quoteWindowsCmdArgument(arg));
  const commandLine = [quotedExecutable, ...quotedArgs].join(" ");
  const comspec = environment.comspec ?? process.env.ComSpec ?? process.env.COMSPEC ?? "cmd.exe";

  return {
    command: comspec,
    args: ["/d", "/s", "/c", `"${commandLine}"`],
    options: { ...options, windowsVerbatimArguments: true },
  };
}

/**
 * Runs the authenticated Cloudflare CLI from a neutral working directory.
 */
async function runCfCommand(command: string, args: string[]): Promise<string> {
  const invocation = buildCfSubprocessInvocation(command, args, {
    platform: process.platform,
    projectRoot: PROJECT_ROOT,
    neutralCwd: os.tmpdir(),
    comspec: process.env.ComSpec ?? process.env.COMSPEC,
  });
  const result = await execFileAsync(
    invocation.command,
    invocation.args,
    invocation.options,
  );
  return String(result.stdout);
}

function parseD1QueryResponse(output: string): D1Row[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new OperatorAuthorizationError(
      "The auth database check returned an unreadable response.",
    );
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new OperatorAuthorizationError(
      "The auth database check returned an unreadable response.",
    );
  }

  const entry = parsed[0];
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new OperatorAuthorizationError(
      "The auth database check returned an unreadable response.",
    );
  }
  if ((entry as { success?: unknown }).success !== true) {
    throw new OperatorAuthorizationError("The auth database check did not succeed.");
  }

  const results = (entry as { results?: unknown }).results;
  if (!Array.isArray(results)) {
    throw new OperatorAuthorizationError(
      "The auth database check returned an unreadable response.",
    );
  }

  const rows: D1Row[] = [];
  for (const row of results) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) {
      throw new OperatorAuthorizationError(
        "The auth database check returned an unreadable response.",
      );
    }
    rows.push(row as D1Row);
  }
  return rows;
}

/**
 * A D1 query function backed by `cf d1 query <approved-uuid> --sql <sql>`.
 *
 * Only SELECT statements are used by the caller, and every value is a
 * validated identifier, so the command text never carries a secret. This is
 * read-only by construction: the loader never sends a write statement here.
 */
export function createCfD1Query(database: string, run?: D1CommandRunner): D1Query;
export function createCfD1Query(
  database: string,
  authDbId: string,
  run?: D1CommandRunner,
): D1Query;
export function createCfD1Query(
  database: string,
  authDbIdOrRun: string | D1CommandRunner = process.env.AUTH_DB_ID ?? "",
  run: D1CommandRunner = runCfCommand,
): D1Query {
  if (!SAFE_IDENTIFIER.test(database)) {
    throw new OperatorAuthorizationError("The auth D1 database name is not valid.");
  }

  const authDbId =
    typeof authDbIdOrRun === "string"
      ? resolveApprovedAuthDbId(authDbIdOrRun)
      : resolveApprovedAuthDbId(process.env.AUTH_DB_ID);
  const runner = typeof authDbIdOrRun === "function" ? authDbIdOrRun : run;

  return async (sql) => {
    if (!/^\s*SELECT\b/i.test(sql)) {
      throw new OperatorAuthorizationError("Only read-only auth database checks are allowed.");
    }

    let output: string;
    try {
      output = await runner("cf", ["d1", "query", authDbId, "--sql", sql]);
    } catch (error) {
      if (error instanceof OperatorAuthorizationError) throw error;
      throw new OperatorAuthorizationError("The auth database check could not be completed.");
    }

    return parseD1QueryResponse(output);
  };
}

// ---------------------------------------------------------------------------
// Tenant context
// ---------------------------------------------------------------------------

async function setTenant(client: OperatorQueryClient, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

// ---------------------------------------------------------------------------
// Read-only preview
// ---------------------------------------------------------------------------

export type OperatorPreview = {
  maskedOrgId: string;
  demo: SeedSummary;
  target: SeedSummary;
  sourceMissing: boolean;
  targetHasRows: boolean;
  alreadySeeded: boolean;
  conflict: boolean;
  /** What a confirmed load would copy (the demo company's counts). */
  expected: SeedSummary;
};

/**
 * Targets a preview may verify. "test" is excluded because its identity
 * check is deliberately skipped; "local-test" checks the local database name.
 */
export type OperatorPreviewTarget = Exclude<MigrationTarget, "test">;

export type OperatorPreviewOptions = {
  /** Defaults to "production", the strictest identity check. */
  target?: OperatorPreviewTarget;
};

/**
 * Reads the demo company and the target one after the other under a
 * transaction-local tenant setting, inside BEGIN READ ONLY. It creates no
 * temporary table and runs no data-changing SQL.
 *
 * Before any tenant data is read, the live connection is proved to be the
 * intended database and Neon branch by the same validator the confirmed load
 * uses (verifyTargetIdentity). The target defaults to "production", so a
 * caller that forgets to pass one is checked against production, never
 * skipped. A missing, wrong or unreadable identity refuses the preview.
 *
 * A clean preview does not guarantee that loading will succeed: the target
 * can change between the preview and the load, and only the confirmed path's
 * in-transaction recheck and reconciliation can prove the result.
 */
export async function previewOperatorSeed(
  client: OperatorQueryClient,
  orgId: string,
  options: OperatorPreviewOptions = {},
): Promise<OperatorPreview> {
  const identityTarget = options.target ?? "production";

  let begun = false;
  let failed = false;
  try {
    await client.query("BEGIN READ ONLY");
    begun = true;

    // Identity first: never read tenant sales data from an unverified database.
    try {
      await verifyTargetIdentity(client, identityTarget);
    } catch (error) {
      throw toStageError("identity", error);
    }

    await setTenant(client, SEED_SOURCE_ORG);
    const demo = await readSeedSummaryFor(client, SEED_SOURCE_ORG);
    const demoFingerprint = await readSeedFingerprint(client, SEED_SOURCE_ORG);

    await setTenant(client, orgId);
    const target = await readSeedSummaryFor(client, orgId);
    const targetFingerprint = await readSeedFingerprint(client, orgId);

    const sourceMissing = !summaryHasRows(demo);
    const targetHasRows = summaryHasRows(target);
    const alreadySeeded =
      !sourceMissing &&
      targetHasRows &&
      sameSeedFingerprint(targetFingerprint, demoFingerprint);

    return {
      maskedOrgId: maskIdentifier(orgId),
      demo,
      target,
      sourceMissing,
      targetHasRows,
      alreadySeeded,
      conflict: sourceMissing || (targetHasRows && !alreadySeeded),
      expected: demo,
    };
  } catch (error) {
    failed = true;
    throw toStageError("preview", error);
  } finally {
    if (begun) {
      let rollbackFailed = false;
      try {
        await client.query("ROLLBACK");
      } catch {
        rollbackFailed = true;
      }
      // A rollback error must never replace the original failure stage.
      if (rollbackFailed && !failed) {
        throw new OperatorStageError(
          "preview",
          "The preview could not be rolled back. Nothing was committed.",
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Source snapshot (temporary tables)
// ---------------------------------------------------------------------------

const SOURCE_SNAPSHOT_TABLES = [
  { name: "seed_src_flat_sales", from: "staging.flat_sales" },
  { name: "seed_src_sales_lines", from: "staging.sales_lines" },
  { name: "seed_src_sales_line_products", from: "staging.sales_line_products" },
  { name: "seed_src_2nf_order_headers", from: "sales_2nf.order_headers" },
  { name: "seed_src_2nf_order_lines", from: "sales_2nf.order_lines" },
  { name: "seed_src_2nf_line_products", from: "sales_2nf.line_products" },
  { name: "seed_src_2nf_product_catalog", from: "sales_2nf.product_catalog" },
  { name: "seed_src_customers", from: "sales.customers" },
  { name: "seed_src_categories", from: "sales.categories" },
  { name: "seed_src_products", from: "sales.products" },
  { name: "seed_src_orders", from: "sales.orders" },
  { name: "seed_src_registry", from: "sales.source_line_registry" },
  { name: "seed_src_order_items", from: "sales.order_items" },
  { name: "seed_src_unallocated", from: "sales.unallocated_order_lines" },
] as const;

/**
 * Transaction-local copies of the demo company's rows. Temporary tables are
 * not covered by the tenant policies, so the copy below can read them while
 * the target tenant is set. The explicit org_id filter stays, so a
 * RLS-bypassing connection still reads only the demo company.
 */
export const SOURCE_SNAPSHOT_SQL: readonly string[] = SOURCE_SNAPSHOT_TABLES.map(
  ({ name, from }) =>
    `CREATE TEMP TABLE ${name} ON COMMIT DROP AS SELECT * FROM ${from} WHERE org_id = $1`,
);

// ---------------------------------------------------------------------------
// Copy statements, rewritten from runSeedDemoSales to read the snapshots
// ---------------------------------------------------------------------------

export const OPERATOR_STAGING_COPY_SQL: readonly string[] = [
  `INSERT INTO staging.flat_sales
     (org_id, order_id, order_date, customer_name, customer_email,
      customer_city, product_name, product_category, unit_price, quantity)
   SELECT $1, order_id, order_date, customer_name, customer_email,
          customer_city, product_name, product_category, unit_price, quantity
   FROM seed_src_flat_sales
   ORDER BY order_id`,

  `INSERT INTO staging.sales_lines
     (org_id, line_id, order_id, order_date, customer_name, customer_email,
      customer_city, unit_price, quantity)
   SELECT $1, tf.row_id, sl.order_id, sl.order_date, sl.customer_name,
          sl.customer_email, sl.customer_city, sl.unit_price, sl.quantity
   FROM seed_src_sales_lines sl
   JOIN seed_src_flat_sales df
     ON df.row_id = sl.line_id
   JOIN staging.flat_sales tf
     ON tf.org_id = $1 AND tf.order_id = df.order_id
   ORDER BY sl.line_id`,

  `INSERT INTO staging.sales_line_products
     (org_id, line_id, product_index, product_name, product_category)
   SELECT $1, tl.line_id, sp.product_index, sp.product_name, sp.product_category
   FROM seed_src_sales_line_products sp
   JOIN seed_src_sales_lines sl
     ON sl.line_id = sp.line_id
   JOIN staging.sales_lines tl
     ON tl.org_id = $1 AND tl.order_id = sl.order_id
   ORDER BY sp.line_id, sp.product_index`,
];

export const OPERATOR_COPY_SQL: readonly string[] = [
  `INSERT INTO sales.customers (org_id, email_key, display_name, city)
   SELECT $1, email_key, display_name, city
   FROM seed_src_customers
   ORDER BY email_key`,

  `INSERT INTO sales.categories (org_id, name_key, display_name)
   SELECT $1, name_key, display_name
   FROM seed_src_categories
   ORDER BY name_key`,

  `INSERT INTO sales.products (org_id, name_key, display_name, category_id)
   SELECT $1, p.name_key, p.display_name, tc.category_id
   FROM seed_src_products p
   JOIN seed_src_categories dc
     ON dc.category_id = p.category_id
   JOIN sales.categories tc
     ON tc.org_id = $1 AND tc.name_key = dc.name_key
   ORDER BY p.name_key`,

  `INSERT INTO sales.orders (org_id, order_id, order_date, customer_id)
   SELECT $1, o.order_id, o.order_date, tc.customer_id
   FROM seed_src_orders o
   JOIN seed_src_customers dc
     ON dc.customer_id = o.customer_id
   JOIN sales.customers tc
     ON tc.org_id = $1 AND tc.email_key = dc.email_key
   ORDER BY o.order_id`,

  `INSERT INTO sales_2nf.order_headers
     (org_id, order_id, order_date, customer_name, customer_email, customer_city)
   SELECT $1, order_id, order_date, customer_name, customer_email, customer_city
   FROM seed_src_2nf_order_headers
   ORDER BY order_id`,

  `INSERT INTO sales_2nf.product_catalog
     (org_id, product_key, display_name, product_category)
   SELECT $1, product_key, display_name, product_category
   FROM seed_src_2nf_product_catalog
   ORDER BY product_key`,

  `INSERT INTO sales_2nf.order_lines
     (org_id, order_id, source_line_id, quantity, unit_price)
   SELECT $1, dol.order_id, tl.line_id, dol.quantity, dol.unit_price
   FROM seed_src_2nf_order_lines dol
   JOIN seed_src_sales_lines dsl
     ON dsl.line_id = dol.source_line_id
   JOIN staging.sales_lines tl
     ON tl.org_id = $1 AND tl.order_id = dsl.order_id
   ORDER BY dol.order_id, tl.line_id`,

  `INSERT INTO sales_2nf.line_products
     (org_id, order_id, source_line_id, product_index, product_key)
   SELECT $1, dlp.order_id, tol.source_line_id, dlp.product_index, dlp.product_key
   FROM seed_src_2nf_line_products dlp
   JOIN seed_src_2nf_order_lines dol
     ON dol.source_line_id = dlp.source_line_id
   JOIN sales_2nf.order_lines tol
     ON tol.org_id = $1 AND tol.order_id = dol.order_id
   ORDER BY dlp.order_id, dlp.product_index`,

  `INSERT INTO sales.source_line_registry (org_id, source_line_id, disposition)
   SELECT $1, tl.line_id, r.disposition
   FROM seed_src_registry r
   JOIN seed_src_sales_lines dsl
     ON dsl.line_id = r.source_line_id
   JOIN staging.sales_lines tl
     ON tl.org_id = $1 AND tl.order_id = dsl.order_id
   ORDER BY tl.line_id`,

  `INSERT INTO sales.order_items
     (org_id, order_id, source_line_id, product_id, quantity, unit_price, disposition)
   SELECT $1, oi.order_id, tl.line_id, tp.product_id, oi.quantity, oi.unit_price, 'normalized'
   FROM seed_src_order_items oi
   JOIN seed_src_sales_lines dsl
     ON dsl.line_id = oi.source_line_id
   JOIN staging.sales_lines tl
     ON tl.org_id = $1 AND tl.order_id = dsl.order_id
   JOIN seed_src_products dp
     ON dp.product_id = oi.product_id
   JOIN sales.products tp
     ON tp.org_id = $1 AND tp.name_key = dp.name_key
   ORDER BY oi.order_id, oi.source_line_id`,

  `INSERT INTO sales.unallocated_order_lines
     (org_id, source_line_id, order_id, reason, disposition)
   SELECT $1, tl.line_id, u.order_id, u.reason, 'quarantined'
   FROM seed_src_unallocated u
   JOIN seed_src_sales_lines dsl
     ON dsl.line_id = u.source_line_id
   JOIN staging.sales_lines tl
     ON tl.org_id = $1 AND tl.order_id = dsl.order_id
   ORDER BY u.order_id, u.source_line_id`,
];

const DUPLICATE_ORDER_SQL = `
  SELECT COUNT(*)::int AS duplicates
  FROM (
    SELECT order_id
    FROM seed_src_flat_sales
    GROUP BY order_id
    HAVING COUNT(*) > 1
  ) d
`;

const LINE_MAPPING_SQL = `
  SELECT COUNT(*)::int AS bad
  FROM (
    SELECT dol.source_line_id, COUNT(tl.line_id) AS matches
    FROM seed_src_2nf_order_lines dol
    JOIN seed_src_sales_lines dsl
      ON dsl.line_id = dol.source_line_id
    LEFT JOIN staging.sales_lines tl
      ON tl.org_id = $1 AND tl.order_id = dsl.order_id
    GROUP BY dol.source_line_id
    HAVING COUNT(tl.line_id) <> 1
  ) m
`;

/** Field-by-field summary equality, including the revenue text. */
export function sameSeedSummary(a: SeedSummary, b: SeedSummary): boolean {
  const normalize = (summary: SeedSummary): string =>
    JSON.stringify(
      Object.keys(summary)
        .sort()
        .map((key) => [key, String((summary as Record<string, unknown>)[key])]),
    );
  return normalize(a) === normalize(b);
}

// ---------------------------------------------------------------------------
// Confirmed loading
// ---------------------------------------------------------------------------

export type OperatorLoadResult = {
  maskedOrgId: string;
  alreadySeeded: boolean;
  copied: boolean;
  target: SeedSummary;
  demo: SeedSummary;
};

/**
 * Proves the live database is the intended one. The default is the same
 * database and Neon branch check the migration runner uses. It is injectable
 * only so a local forced-RLS test can substitute a local identity check: the
 * local cluster has no Neon branch identity. The CLI never injects it.
 */
export type OperatorIdentityCheck = (
  client: OperatorQueryClient,
  target: OperatorLoadTarget,
) => Promise<void>;

/**
 * One transaction: identity, lock, demo snapshot, tenant switch, recheck,
 * copy, reconcile, commit. Any failure rolls back.
 *
 * The caller must already have authorized the target (D1 membership and
 * registry) and resolved the connection for this target.
 */
export async function runOperatorSeed(
  client: OperatorQueryClient,
  orgId: string,
  options: { target: OperatorLoadTarget; verifyIdentity?: OperatorIdentityCheck },
): Promise<OperatorLoadResult> {
  if (!SAFE_IDENTIFIER.test(orgId) || orgId === SEED_SOURCE_ORG) {
    throw new OperatorSeedError("The organization identifier is not valid for loading.");
  }

  const verifyIdentity = options.verifyIdentity ?? verifyTargetIdentity;

  await client.query("BEGIN");
  let committed = false;

  try {
    // The database and branch come first, before any tenant context or write.
    try {
      await verifyIdentity(client, options.target);
    } catch (error) {
      throw toStageError("identity", error);
    }

    await client.query("SELECT pg_advisory_xact_lock($1)", [SEED_LOCK_KEY]);

    await setTenant(client, SEED_SOURCE_ORG);
    const demo = await readSeedSummaryFor(client, SEED_SOURCE_ORG);
    if (!summaryHasRows(demo)) {
      throw new OperatorSeedError("The demo sales source is missing or incomplete.");
    }
    const demoFingerprint = await readSeedFingerprint(client, SEED_SOURCE_ORG);

    for (const statement of SOURCE_SNAPSHOT_SQL) {
      await client.query(statement, [SEED_SOURCE_ORG]);
    }

    // From here everything is written as the verified target.
    await setTenant(client, orgId);
    const targetBefore = await readSeedSummaryFor(client, orgId);

    if (summaryHasRows(targetBefore)) {
      const targetFingerprint = await readSeedFingerprint(client, orgId);
      if (sameSeedFingerprint(targetFingerprint, demoFingerprint)) {
        await client.query("COMMIT");
        committed = true;
        return {
          maskedOrgId: maskIdentifier(orgId),
          alreadySeeded: true,
          copied: false,
          target: targetBefore,
          demo,
        };
      }
      throw new OperatorConflictError(
        "This company already has sales data that differs from the demo seed. Nothing was overwritten.",
      );
    }

    // Staging must exist before the mapping guard can see target line IDs.
    for (const statement of OPERATOR_STAGING_COPY_SQL) {
      await client.query(statement, [orgId]);
    }

    const duplicates = await client.query(DUPLICATE_ORDER_SQL);
    if (Number(duplicates.rows[0]?.duplicates ?? 0) > 0) {
      throw new OperatorConflictError(
        "The demo source has more than one line for an order, so identifiers cannot be remapped safely.",
      );
    }

    const mapping = await client.query(LINE_MAPPING_SQL, [orgId]);
    if (Number(mapping.rows[0]?.bad ?? 0) > 0) {
      throw new OperatorConflictError(
        "A demo source line does not map to exactly one target line. Nothing was copied.",
      );
    }

    for (const statement of OPERATOR_COPY_SQL) {
      await client.query(statement, [orgId]);
    }

    const targetAfter = await readSeedSummaryFor(client, orgId);
    const targetFingerprintAfter = await readSeedFingerprint(client, orgId);
    if (
      !sameSeedSummary(targetAfter, demo) ||
      !sameSeedFingerprint(targetFingerprintAfter, demoFingerprint)
    ) {
      throw new OperatorConflictError(
        "The seed copy did not reconcile with the demo source. Nothing was committed.",
      );
    }

    await client.query("COMMIT");
    committed = true;
    return {
      maskedOrgId: maskIdentifier(orgId),
      alreadySeeded: false,
      copied: true,
      target: targetAfter,
      demo,
    };
  } catch (error) {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => {});
    }
    throw error;
  }
}

/** Re-exported so the CLI and tests share the exact fingerprint table set. */
export const OPERATOR_FINGERPRINT_TABLES = SEED_FINGERPRINT_TABLES;

export type { SeedFingerprint, SeedSummary };
