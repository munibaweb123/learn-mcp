/**
 * Registry-driven all-tenant migration orchestration.
 *
 * The shared database is always included, and each active enterprise tenant in
 * the D1 registry adds its allowlisted HYPERDRIVE_ENT_<n> target. Every target
 * is resolved and preflighted (reachability, independently expected identity
 * and checksum drift) before any target is migrated. The actual writes reuse
 * the existing runMigrations() locking, ledger and transaction path.
 *
 * No connection string, credential, host or expected/observed identity value
 * is ever written to output or to a failure result.
 */
import {
  isActiveTenant,
  parseTenantRecord,
} from "../../src/tenant-registry.ts";
import {
  ENTERPRISE_DATABASE_BINDINGS,
  MigrationError,
  connectMigrationClient,
  expectedSharedIdentity,
  isAllTenantEnvironment,
  isEnterpriseDatabaseBinding,
  loadMigrations,
  preflightMigrations,
  printDryRun,
  resolveConnectionString,
  resolveEnterpriseTargetConfiguration,
  runMigrations,
  verifyExpectedDatabaseIdentity,
  type AllTenantEnvironment,
  type EnterpriseDatabaseBinding,
  type ExpectedDatabaseIdentity,
  type MigrationClientHandle,
  type MigrationFile,
  type MigrationPlan,
} from "../migrate.ts";
import { createCfD1Query } from "./operator-seed.ts";

export type AllTenantBinding = "HYPERDRIVE" | EnterpriseDatabaseBinding;

export type AllTenantTargetSpec = {
  kind: "shared" | "enterprise";
  binding: AllTenantBinding;
};

export type ResolvedAllTenantTarget = AllTenantTargetSpec & {
  connectionString: string;
  expectedIdentity: ExpectedDatabaseIdentity;
};

export type RegistryRow = Record<string, unknown>;
export type RegistryQuery = (sql: string) => Promise<RegistryRow[]>;

export type AllTenantRunOptions = {
  environment: AllTenantEnvironment;
  yes: boolean;
  dryRun: boolean;
  confirmProduction: boolean;
};

export type DatabaseRunStatus =
  | "OK"
  | "FAILED"
  | "NOT_ATTEMPTED"
  | "DRY_RUN";

export type DatabaseRunResult = {
  binding: AllTenantBinding;
  kind: "shared" | "enterprise";
  status: DatabaseRunStatus;
  applied: string[];
  skipped: string[];
  failure?: string;
};

export type AllTenantRunResult = {
  ok: boolean;
  environment: AllTenantEnvironment;
  results: DatabaseRunResult[];
};

export type AllTenantRunDependencies = {
  env?: Record<string, string | undefined>;
  loadRegistryRows?: () => Promise<RegistryRow[]>;
  loadMigrations?: () => Promise<MigrationFile[]>;
  connect?: (connectionString: string) => Promise<MigrationClientHandle>;
  log?: (line: string) => void;
};

// The Windows cf.cmd guard rejects embedded double quotes and line breaks.
export const SELECT_TENANT_REGISTRY_SQL =
  "SELECT org_id, tier, database_binding, status, created_at, updated_at " +
  "FROM tenants ORDER BY database_binding, org_id";

export const SHARED_TARGET_BINDING: AllTenantBinding = "HYPERDRIVE";

/**
 * Reads the registry rows through the existing read-only cf D1 query helper.
 * The approved auth database identifier and name are reused from the operator
 * tooling; no registry write is performed.
 */
export function createDefaultRegistryRowsLoader(
  env: Record<string, string | undefined> = process.env,
): () => Promise<RegistryRow[]> {
  return async () => {
    const database = (env.STEP07_AUTH_D1_DATABASE ?? "").trim();
    const authDbId = (env.AUTH_DB_ID ?? "").trim();

    if (!database) {
      throw new MigrationError(
        "The tenant registry database is not configured (STEP07_AUTH_D1_DATABASE).",
      );
    }
    if (!authDbId) {
      throw new MigrationError(
        "The approved auth database identifier is not configured (AUTH_DB_ID).",
      );
    }

    let query: RegistryQuery;
    try {
      query = createCfD1Query(database, authDbId);
    } catch (error) {
      if (error instanceof Error && error.name === "OperatorAuthorizationError") {
        throw error;
      }
      throw new MigrationError(
        "The auth D1 database configuration is not approved.",
      );
    }

    try {
      return await loadTenantRegistryRows(query);
    } catch (error) {
      if (error instanceof MigrationError) throw error;
      if (error instanceof Error && error.name === "OperatorAuthorizationError") {
        throw error;
      }
      throw new MigrationError(
        "Could not read the tenant registry from the auth D1 database.",
      );
    }
  };
}

export async function loadTenantRegistryRows(
  query: RegistryQuery,
): Promise<RegistryRow[]> {
  return query(SELECT_TENANT_REGISTRY_SQL);
}

/**
 * Returns the shared target plus every active enterprise binding from the
 * registry, in allowlisted slot order. Duplicate active enterprise bindings
 * are refused even though the D1 unique index should already prevent them.
 */
export function enumerateAllTenantTargets(
  rows: RegistryRow[],
): AllTenantTargetSpec[] {
  const activeEnterprise = new Set<EnterpriseDatabaseBinding>();

  for (const row of rows) {
    let record;
    try {
      record = parseTenantRecord(row);
    } catch {
      throw new MigrationError(
        "The tenant registry contains an invalid or unsupported row.",
      );
    }

    if (!isActiveTenant(record)) continue;
    if (record.tier !== "enterprise") continue;
    if (!isEnterpriseDatabaseBinding(record.databaseBinding)) {
      throw new MigrationError(
        "An active enterprise registry row names an unapproved database binding.",
      );
    }
    if (activeEnterprise.has(record.databaseBinding)) {
      throw new MigrationError(
        `Duplicate active enterprise database target for "${record.databaseBinding}".`,
      );
    }
    activeEnterprise.add(record.databaseBinding);
  }

  const targets: AllTenantTargetSpec[] = [
    { kind: "shared", binding: SHARED_TARGET_BINDING },
  ];
  for (const binding of ENTERPRISE_DATABASE_BINDINGS) {
    if (activeEnterprise.has(binding)) {
      targets.push({ kind: "enterprise", binding });
    }
  }
  return targets;
}

export type TargetResolution =
  | { ok: true; target: ResolvedAllTenantTarget }
  | { ok: false; spec: AllTenantTargetSpec; error: string };

export function resolveAllTenantTargets(
  specs: AllTenantTargetSpec[],
  environment: AllTenantEnvironment,
  env: Record<string, string | undefined> = process.env,
): TargetResolution[] {
  return specs.map((spec): TargetResolution => {
    try {
      if (spec.kind === "shared") {
        return {
          ok: true,
          target: {
            ...spec,
            connectionString: resolveConnectionString(environment, env),
            expectedIdentity: expectedSharedIdentity(environment),
          },
        };
      }

      if (!isEnterpriseDatabaseBinding(spec.binding)) {
        throw new MigrationError(
          "The tenant registry names an unapproved enterprise database binding.",
        );
      }
      const configuration = resolveEnterpriseTargetConfiguration(
        spec.binding,
        environment,
        env,
      );
      return {
        ok: true,
        target: {
          ...spec,
          connectionString: configuration.connectionString,
          expectedIdentity: configuration.expectedIdentity,
        },
      };
    } catch (error) {
      return {
        ok: false,
        spec,
        error:
          error instanceof MigrationError
            ? error.message
            : `Configuration for database target "${spec.binding}" could not be resolved.`,
      };
    }
  });
}

function makeResult(
  spec: AllTenantTargetSpec,
  status: DatabaseRunStatus,
  extra: Partial<Pick<DatabaseRunResult, "applied" | "skipped" | "failure">> = {},
): DatabaseRunResult {
  return {
    binding: spec.binding,
    kind: spec.kind,
    status,
    applied: extra.applied ?? [],
    skipped: extra.skipped ?? [],
    ...(extra.failure !== undefined ? { failure: extra.failure } : {}),
  };
}

function logResult(result: DatabaseRunResult, log: (line: string) => void): void {
  const parts: string[] = [result.status];
  if (result.applied.length > 0) {
    parts.push(`applied=${result.applied.join(",")}`);
  }
  if (result.skipped.length > 0) {
    parts.push(`skipped=${result.skipped.length}`);
  }
  if (result.failure !== undefined) {
    parts.push(`reason=${result.failure}`);
  }
  log(`RESULT ${result.binding} (${result.kind}): ${parts.join(" ")}`);
}

function finish(
  environment: AllTenantEnvironment,
  results: DatabaseRunResult[],
  log: (line: string) => void,
): AllTenantRunResult {
  for (const result of results) {
    logResult(result, log);
  }
  const ok = results.every((result) => result.status !== "FAILED");
  log(`All-tenant migration: ${ok ? "OK" : "FAILED"}`);
  return { ok, environment, results };
}

function findDuplicateConnectionBindings(
  targets: ResolvedAllTenantTarget[],
): Map<AllTenantBinding, string> {
  const groups = new Map<string, ResolvedAllTenantTarget[]>();
  for (const target of targets) {
    const group = groups.get(target.connectionString) ?? [];
    group.push(target);
    groups.set(target.connectionString, group);
  }

  const failures = new Map<AllTenantBinding, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const bindings = group.map((target) => target.binding).join(", ");
    const message = `Duplicate database target configuration for ${bindings}.`;
    for (const target of group) failures.set(target.binding, message);
  }
  return failures;
}

function applyEvents(events: string[]): { applied: string[]; skipped: string[] } {
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const event of events) {
    if (event.startsWith("APPLIED ")) {
      applied.push(event.slice("APPLIED ".length).trim());
    } else if (event.startsWith("SKIP ")) {
      skipped.push(event.slice("SKIP ".length).trim());
    }
  }
  return { applied, skipped };
}

function parseEventsFrom(line: string): { kind: "applied" | "skipped"; filename: string } | null {
  if (line.startsWith("APPLIED ")) {
    return { kind: "applied", filename: line.slice("APPLIED ".length).trim() };
  }
  if (line.startsWith("SKIP ")) {
    return { kind: "skipped", filename: line.slice("SKIP ".length).trim() };
  }
  return null;
}

type PreflightState = {
  target: ResolvedAllTenantTarget;
  client?: MigrationClientHandle;
  observedIdentity?: ExpectedDatabaseIdentity;
  plan?: MigrationPlan;
  failure?: string;
};

async function closeClients(
  states: PreflightState[],
  log: (line: string) => void,
): Promise<void> {
  for (const state of states) {
    if (!state.client) continue;
    try {
      await state.client.end();
    } catch {
      log("[all-tenant-migrate] failed to close a database client.");
    }
  }
}

export async function runAllTenantMigrations(
  options: AllTenantRunOptions,
  dependencies: AllTenantRunDependencies = {},
): Promise<AllTenantRunResult> {
  const env = dependencies.env ?? process.env;
  const log = dependencies.log ?? console.log;

  if (!isAllTenantEnvironment(options.environment)) {
    throw new MigrationError(
      "Unknown all-tenant migration environment. Use development or production.",
    );
  }
  if (!options.dryRun) {
    if (!options.yes) {
      throw new MigrationError(
        `Target "${options.environment}" requires --yes because it can change a database.`,
      );
    }
    if (options.environment === "production" && !options.confirmProduction) {
      throw new MigrationError(
        'Target "production" requires --confirm-production as well as --yes.',
      );
    }
  }

  const load = dependencies.loadMigrations ?? loadMigrations;
  const migrations = await load();

  const loadRegistryRows =
    dependencies.loadRegistryRows ?? createDefaultRegistryRowsLoader(env);
  const registryRows = await loadRegistryRows();
  const specs = enumerateAllTenantTargets(registryRows);

  log(`All-tenant target: ${options.environment}`);
  log(`Discovered targets: ${specs.map((spec) => spec.binding).join(", ")}`);

  if (options.dryRun) {
    log(
      "All-tenant dry run previews local migration files and discovered targets only; it does not connect to databases or test SQL validity.",
    );
    const results: DatabaseRunResult[] = [];
    for (const spec of specs) {
      log(`Target ${spec.binding} (${spec.kind})`);
      printDryRun(migrations, null, log);
      results.push(makeResult(spec, "DRY_RUN"));
    }
    return {
      ok: true,
      environment: options.environment,
      results,
    };
  }

  const resolutions = resolveAllTenantTargets(specs, options.environment, env);
  const unresolved = resolutions.filter(
    (resolution): resolution is Extract<TargetResolution, { ok: false }> =>
      !resolution.ok,
  );
  if (unresolved.length > 0) {
    const results = resolutions.map((resolution) =>
      resolution.ok
        ? makeResult(resolution.target, "NOT_ATTEMPTED", {
            failure: "No migration was run because another target is not configured.",
          })
        : makeResult(resolution.spec, "FAILED", { failure: resolution.error }),
    );
    return finish(options.environment, results, log);
  }

  const targets = resolutions.map(
    (resolution) => (resolution as Extract<TargetResolution, { ok: true }>).target,
  );

  const duplicateConnections = findDuplicateConnectionBindings(targets);
  if (duplicateConnections.size > 0) {
    const results = targets.map((target) => {
      const failure = duplicateConnections.get(target.binding);
      return failure
        ? makeResult(target, "FAILED", { failure })
        : makeResult(target, "NOT_ATTEMPTED", {
            failure: "No migration was run because another target is duplicated.",
          });
    });
    return finish(options.environment, results, log);
  }

  const connect = dependencies.connect ?? connectMigrationClient;
  const states: PreflightState[] = [];

  for (const target of targets) {
    const state: PreflightState = { target };

    let client: MigrationClientHandle;
    try {
      client = await connect(target.connectionString);
    } catch {
      state.failure = `Could not connect to database target "${target.binding}".`;
      states.push(state);
      continue;
    }
    state.client = client;

    try {
      const label =
        target.kind === "shared" ? options.environment : target.binding;
      state.observedIdentity = await verifyExpectedDatabaseIdentity(
        client,
        label,
        target.expectedIdentity,
      );
      state.plan = await preflightMigrations(client, migrations);
    } catch (error) {
      state.failure =
        error instanceof MigrationError
          ? error.message
          : `Preflight failed for database target "${target.binding}".`;
    }

    states.push(state);
  }

  // Compare independently probed identities as well as the configured URLs:
  // two different connection strings can still point at one database.
  const identityGroups = new Map<string, PreflightState[]>();
  for (const state of states) {
    if (!state.observedIdentity) continue;
    const key = `${state.observedIdentity.database}\u0000${state.observedIdentity.branch}`;
    const group = identityGroups.get(key) ?? [];
    group.push(state);
    identityGroups.set(key, group);
  }
  for (const group of identityGroups.values()) {
    if (group.length < 2) continue;
    const bindings = group.map((state) => state.target.binding).join(", ");
    const message = `Duplicate database target identity detected for ${bindings}.`;
    for (const state of group) {
      if (!state.failure) state.failure = message;
    }
  }

  if (states.some((state) => state.failure !== undefined)) {
    await closeClients(states, log);
    const results = states.map((state) =>
      state.failure !== undefined
        ? makeResult(state.target, "FAILED", { failure: state.failure })
        : makeResult(state.target, "NOT_ATTEMPTED", {
            failure:
              "No migration was run because another target failed preflight.",
          }),
    );
    return finish(options.environment, results, log);
  }

  const results: DatabaseRunResult[] = [];
  try {
    for (const state of states) {
      const events: string[] = [];
      const targetLog = (line: string) => {
        const event = parseEventsFrom(line);
        if (event?.kind === "applied") events.push(`APPLIED ${event.filename}`);
        if (event?.kind === "skipped") events.push(`SKIP ${event.filename}`);
        log(`[${state.target.binding}] ${line}`);
      };

      try {
        await runMigrations(state.client as MigrationClientHandle, migrations, {
          target:
            state.target.kind === "shared"
              ? options.environment
              : (state.target.binding as EnterpriseDatabaseBinding),
          ...(state.target.kind === "enterprise"
            ? {
                environment: options.environment,
                expectedIdentity: state.target.expectedIdentity,
              }
            : {}),
          confirmProduction: options.confirmProduction,
          log: targetLog,
        });
        const { applied, skipped } = applyEvents(events);
        results.push(
          makeResult(state.target, "OK", {
            applied,
            skipped,
          }),
        );
      } catch (error) {
        const { applied, skipped } = applyEvents(events);
        results.push(
          makeResult(state.target, "FAILED", {
            applied,
            skipped,
            failure:
              error instanceof MigrationError
                ? error.message
                : `Migration failed for database target "${state.target.binding}".`,
          }),
        );
      }
    }
  } finally {
    await closeClients(states, log);
  }

  return finish(options.environment, results, log);
}
