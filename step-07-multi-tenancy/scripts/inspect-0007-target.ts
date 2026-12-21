/**
 * Read-only inspection of the disposable Neon database before Migration 0007.
 *
 * The inspector confirms the operator-supplied target, parses DATABASE_URL_TEST
 * with the existing strict parser, and runs one READ ONLY transaction of SELECT
 * statements. It never applies a migration, takes an advisory lock, or writes
 * to the database. Branch identity is operator-confirmed: PostgreSQL only
 * reports the database name, so this script cannot verify the Neon branch ID.
 *
 * Usage:
 *   node scripts/inspect-0007-target.ts \
 *     --confirmed-project gentle-wave-30714092 \
 *     --confirmed-branch br-soft-thunder-bivtmwd0 \
 *     --confirmed-database review_0007_validation
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { checksumSql, selectMigrationEntries } from "./migrate.ts";
import {
  databaseNameFromUrl,
  parseDatabaseUrlTest,
} from "./harness/run-0007-isolated.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const ENV_FILE = path.join(REPO_ROOT, ".env.migrations");
const MIGRATIONS_DIRECTORY = path.join(REPO_ROOT, "db", "migrations");

export const EXPECTED_PROJECT = "gentle-wave-30714092";
export const EXPECTED_BRANCH = "br-soft-thunder-bivtmwd0";
export const EXPECTED_DATABASE = "review_0007_validation";

/** The advisory-lock keys used by the migration runner ("STEP", "STEPG"). */
export const MIGRATION_ADVISORY_LOCKS = [0x53544550, 0x53544547] as const;

/** The five tables Migration 0007 creates. */
export const EXPECTED_0007_TABLES = [
  "identity.review_case_state",
  "identity.review_case_events",
  "identity.customer_resolutions",
  "identity.review_open_case_sources",
  "identity.review_decision_residuals",
] as const;

/** The five primary-key indexes plus five secondary indexes 0007 creates. */
export const EXPECTED_0007_INDEXES = [
  "identity.review_case_state_pkey",
  "identity.review_case_state_open_idx",
  "identity.review_case_events_pkey",
  "identity.review_case_events_case_idx",
  "identity.customer_resolutions_pkey",
  "identity.customer_resolutions_customer_idx",
  "identity.review_open_case_sources_pkey",
  "identity.review_open_case_sources_case_idx",
  "identity.review_decision_residuals_pkey",
  "identity.review_decision_residuals_child_case_idx",
] as const;

/** The two append-only triggers 0007 creates, with their exact tables. */
export const EXPECTED_0007_TRIGGERS = [
  { table: "review_case_events", trigger: "review_case_events_append_only" },
  {
    table: "review_decision_residuals",
    trigger: "review_decision_residuals_append_only",
  },
] as const;

/** The identity sequence behind review_case_events.event_id. */
export const EXPECTED_0007_SEQUENCE =
  "identity.review_case_events_event_id_seq";

/**
 * The seven parent constraints 0007 references, with their exact definitions
 * taken from the migration SQL:
 *   0006:168-170, 0005:29-30, 0005:54, 0005:93-94,
 *   0006:93, 0006:185-186, 0006:247-248.
 * All are primary-key or unique constraints, none is deferrable, and all are
 * validated.
 */
export const REQUIRED_0007_CONSTRAINTS = [
  {
    name: "identity_sources_org_source_entity_key",
    schema: "identity",
    table: "identity_sources",
    type: "u",
    columns: ["org_id", "source_id", "entity_type"],
    referenced_schema: null,
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
    validated: true,
  },
  {
    name: "customers_org_customer_status_key",
    schema: "identity",
    table: "customers",
    type: "u",
    columns: ["org_id", "customer_id", "status"],
    referenced_schema: null,
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
    validated: true,
  },
  {
    name: "review_cases_pkey",
    schema: "identity",
    table: "review_cases",
    type: "p",
    columns: ["org_id", "case_id"],
    referenced_schema: null,
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
    validated: true,
  },
  {
    name: "review_case_sources_pkey",
    schema: "identity",
    table: "review_case_sources",
    type: "p",
    columns: ["org_id", "case_id", "source_id"],
    referenced_schema: null,
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
    validated: true,
  },
  {
    name: "review_decisions_pkey",
    schema: "identity",
    table: "review_decisions",
    type: "p",
    columns: ["org_id", "decision_id"],
    referenced_schema: null,
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
    validated: true,
  },
  {
    name: "review_decision_sources_target_key",
    schema: "identity",
    table: "review_decision_sources",
    type: "u",
    columns: ["org_id", "decision_id", "source_id", "target_customer_id"],
    referenced_schema: null,
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
    validated: true,
  },
  {
    name: "review_decision_cases_case_decision_key",
    schema: "identity",
    table: "review_decision_cases",
    type: "u",
    columns: ["org_id", "case_id", "decision_id"],
    referenced_schema: null,
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
    validated: true,
  },
] as const;

/** Objects 0007 depends on; all are created by migrations 0001-0006. */
export const REQUIRED_0007_DEPENDENCIES = {
  schemas: ["identity", "staging"],
  tables: [
    "identity.identity_sources",
    "identity.customers",
    "identity.review_cases",
    "identity.review_case_sources",
    "identity.review_decisions",
    "identity.review_decision_sources",
    "identity.review_decision_cases",
    "identity.idempotency_keys",
    "staging.sales_lines",
    "staging.sales_line_products",
  ],
  functions: ["identity.review_history_append_only()"],
  constraints: REQUIRED_0007_CONSTRAINTS,
} as const;

export type MigrationRecord = {
  filename: string;
  checksum: string;
};

/** A minimal, structural database client so unit tests can mock it. */
export type InspectionClient = {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type ObjectPresence = {
  kind: string;
  object_name: string;
  present: boolean;
};

/** One expected parent constraint, exactly as the migration SQL defines it. */
export type ConstraintExpectation = {
  name: string;
  schema: string;
  table: string;
  type: "p" | "u";
  columns: readonly string[];
  referenced_schema: string | null;
  referenced_table: string | null;
  referenced_columns: readonly string[];
  deferrable: boolean;
  deferred: boolean;
  validated: boolean;
};

/** One constraint as reported by the catalog. */
export type ConstraintDefinition = {
  name: string;
  schema: string;
  table: string;
  type: string;
  columns: string[];
  referenced_schema: string | null;
  referenced_table: string | null;
  referenced_columns: string[];
  /** null means the catalog value was missing or not a real boolean. */
  deferrable: boolean | null;
  /** null means the catalog value was missing or not a real boolean. */
  deferred: boolean | null;
  /** null means the catalog value was missing or not a real boolean. */
  validated: boolean | null;
};

export type TriggerPresence = {
  table_schema: string;
  table_name: string;
  tgname: string;
};

export type LockFinding = {
  mode: string;
  granted: boolean;
};

export type InspectionResult = {
  status: "READY FOR REVIEW" | "BLOCKED";
  database: { expected: string; actual: string | null };
  ledger: {
    expected: string[];
    recorded: string[];
    checksumMismatches: string[];
  };
  dependencies: { checked: number; missing: string[] };
  migrationObjects: { checked: number; present: string[] };
  locks: { checked: boolean; findings: string[] };
  reasons: string[];
};

export type Confirmations = {
  project: string;
  branch: string;
  database: string;
};

export class InspectorError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "InspectorError";
  }
}

function assertNormalFile(target: string): void {
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new InspectorError("NOT_A_FILE", "expected a normal file");
  }
}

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
      throw new InspectorError(
        "ARG_UNKNOWN",
        "unknown flag or unexpected positional argument",
      );
    }
    if (values.has(name)) {
      throw new InspectorError("ARG_DUPLICATE", `duplicate ${name}`);
    }
    const value = args[i + 1];
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new InspectorError("ARG_VALUE", `missing value for ${name}`);
    }
    values.set(name, value);
  }

  const project = values.get("--confirmed-project");
  const branch = values.get("--confirmed-branch");
  const database = values.get("--confirmed-database");
  if (!project || !branch || !database) {
    throw new InspectorError(
      "ARG_MISSING",
      "confirm the project, branch and database and pass all three flags",
    );
  }
  if (project !== EXPECTED_PROJECT) {
    throw new InspectorError(
      "ARG_PROJECT",
      "confirmed project does not match the expected target",
    );
  }
  if (!/^br-[a-z0-9-]+$/.test(branch)) {
    throw new InspectorError(
      "ARG_BRANCH",
      "confirmed branch is not a valid Neon branch ID",
    );
  }
  if (branch !== EXPECTED_BRANCH) {
    throw new InspectorError(
      "ARG_BRANCH",
      "confirmed branch does not match the expected target",
    );
  }
  if (database !== EXPECTED_DATABASE) {
    throw new InspectorError(
      "ARG_DATABASE",
      "confirmed database does not match the expected target",
    );
  }

  return { project, branch, database };
}

/** Parse the environment file with the existing strict grammar. */
export function readTargetUrl(bytes: Buffer): string {
  try {
    return parseDatabaseUrlTest(bytes);
  } catch (error) {
    throw new InspectorError(
      "ENV_INVALID",
      error instanceof Error ? error.message : "the environment file is not valid",
    );
  }
}

/** The URL must name exactly the operator-confirmed database. */
export function assertTargetDatabase(
  database: string,
  databaseUrl: string,
): void {
  let name: string;
  try {
    name = databaseNameFromUrl(databaseUrl);
  } catch (error) {
    throw new InspectorError(
      "DATABASE_URL",
      error instanceof Error ? error.message : "the database URL is not valid",
    );
  }
  if (name !== database) {
    throw new InspectorError(
      "DATABASE_MISMATCH",
      "the connection URL does not name the confirmed database",
    );
  }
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
): InspectorError {
  const detail = [safeErrorName(error), safeErrorCode(error)]
    .filter((value): value is string => value !== undefined)
    .join(" ");

  return new InspectorError(
    "DATABASE_FAILURE",
    `database ${stage} failed${detail ? ` (${detail})` : ""}`,
  );
}

/** Load local migration files with the runner's own checksum function. */
export async function loadLocalMigrations(
  directory: string = MIGRATIONS_DIRECTORY,
): Promise<MigrationRecord[]> {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  const filenames = selectMigrationEntries(entries);

  return Promise.all(
    filenames.map(async (filename) => {
      const sql = await fs.promises.readFile(path.join(directory, filename), "utf8");
      return { filename, checksum: checksumSql(sql) };
    }),
  );
}

export type LedgerEvaluation = {
  expected: string[];
  recorded: string[];
  checksumMismatches: string[];
  reasons: string[];
};

/** The ledger must be exactly 0001-0006, with unchanged checksums. */
export function evaluateLedger(
  local: MigrationRecord[],
  applied: MigrationRecord[],
): LedgerEvaluation {
  const expected = local.filter(
    (migration) =>
      migration.filename.slice(0, 4) >= "0001" &&
      migration.filename.slice(0, 4) <= "0006",
  );
  const recorded = applied.map((migration) => migration.filename);
  const checksumMismatches: string[] = [];
  const reasons: string[] = [];

  if (expected.length !== 6) {
    reasons.push("local migrations do not contain exactly 0001-0006");
  }
  if (
    applied.some(
      (migration) =>
        !/^\d{4}_[a-z0-9_]+\.sql$/.test(migration.filename) ||
        !/^[0-9a-f]{64}$/.test(migration.checksum),
    )
  ) {
    reasons.push("the migration ledger contains an unexpected row");
  }
  if (
    applied.some(
      (migration) =>
        /^\d{4}_/.test(migration.filename) &&
        migration.filename.slice(0, 4) > "0006",
    )
  ) {
    reasons.push("the database has a migration after 0006");
  }
  if (applied.length !== 6) {
    reasons.push("the migration ledger does not contain exactly 0001-0006");
  }

  const appliedByName = new Map(
    applied.map((migration) => [migration.filename, migration.checksum]),
  );
  for (const migration of expected) {
    const checksum = appliedByName.get(migration.filename);
    if (checksum === undefined) {
      reasons.push(`migration is not recorded: ${migration.filename}`);
      continue;
    }
    if (checksum !== migration.checksum) {
      checksumMismatches.push(migration.filename);
      reasons.push(`recorded checksum does not match: ${migration.filename}`);
    }
  }

  return {
    expected: expected.map((migration) => migration.filename),
    recorded,
    checksumMismatches,
    reasons,
  };
}

export type DependencyExpectations = {
  schemas: readonly string[];
  tables: readonly string[];
  functions: readonly string[];
  constraints: readonly ConstraintExpectation[];
};

function sameOrdered(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length &&
    actual.every((value, index) => value === expected[index])
  );
}

function constraintMismatch(
  expected: ConstraintExpectation,
  actual: ConstraintDefinition,
): string | null {
  if (actual.schema !== expected.schema) return "unexpected owning schema";
  if (actual.table !== expected.table) return "unexpected owning table";
  if (actual.type !== expected.type) return "unexpected constraint type";
  if (!sameOrdered(actual.columns, expected.columns)) {
    return "unexpected local columns or order";
  }
  if (actual.referenced_schema !== expected.referenced_schema) {
    return "unexpected referenced schema";
  }
  if (actual.referenced_table !== expected.referenced_table) {
    return "unexpected referenced table";
  }
  if (!sameOrdered(actual.referenced_columns, expected.referenced_columns)) {
    return "unexpected referenced columns or order";
  }
  if (actual.deferrable !== expected.deferrable) return "unexpected deferrability";
  if (actual.deferred !== expected.deferred) return "unexpected deferred state";
  if (actual.validated !== expected.validated) return "unexpected validation state";
  return null;
}

export function evaluateDependencies(
  expected: DependencyExpectations,
  rows: ObjectPresence[],
  constraints: ConstraintDefinition[],
): { checked: number; missing: string[] } {
  const present = new Set(
    rows
      .filter((row) => row.present)
      .map((row) => `${row.kind}:${row.object_name}`),
  );
  const missing: string[] = [];
  const check = (kind: string, name: string): void => {
    if (!present.has(`${kind}:${name}`)) missing.push(`${kind} ${name}`);
  };

  for (const name of expected.schemas) check("schema", name);
  for (const name of expected.tables) check("table", name);
  for (const name of expected.functions) check("function", name);

  const byName = new Map<string, ConstraintDefinition[]>();
  for (const constraint of constraints) {
    const existing = byName.get(constraint.name) ?? [];
    existing.push(constraint);
    byName.set(constraint.name, existing);
  }

  for (const constraint of expected.constraints) {
    const matches = byName.get(constraint.name) ?? [];
    if (matches.length === 0) {
      missing.push(`constraint ${constraint.name}`);
      continue;
    }
    if (matches.length > 1) {
      missing.push(`constraint ${constraint.name} is duplicated or ambiguous`);
      continue;
    }
    const actual = matches[0];
    if (actual === undefined) {
      missing.push(`constraint ${constraint.name}`);
      continue;
    }
    const mismatch = constraintMismatch(constraint, actual);
    if (mismatch !== null) {
      missing.push(`constraint ${constraint.name}: ${mismatch}`);
    }
  }

  return {
    checked:
      expected.schemas.length +
      expected.tables.length +
      expected.functions.length +
      expected.constraints.length,
    missing,
  };
}

/** Count only the exact 0007 objects, never same-named unrelated objects. */
export function evaluateMigrationObjects(
  rows: ObjectPresence[],
  triggers: TriggerPresence[],
): { checked: number; present: string[] } {
  const present = rows
    .filter((row) => row.present)
    .map((row) => `${row.kind} ${row.object_name}`);

  for (const expected of EXPECTED_0007_TRIGGERS) {
    if (
      triggers.some(
        (trigger) =>
          trigger.table_schema === "identity" &&
          trigger.table_name === expected.table &&
          trigger.tgname === expected.trigger,
      )
    ) {
      present.push(
        `trigger identity.${expected.table}.${expected.trigger}`,
      );
    }
  }

  return {
    checked:
      EXPECTED_0007_TABLES.length +
      EXPECTED_0007_INDEXES.length +
      1 +
      EXPECTED_0007_TRIGGERS.length,
    present,
  };
}

export function evaluateLocks(rows: LockFinding[]): string[] {
  const findings = rows.map(
    (row) => `advisory lock held (mode=${row.mode}, granted=${row.granted})`,
  );
  return [...new Set(findings)];
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

/** Only a real boolean is accepted; everything else becomes null and blocks. */
function toBooleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function rowToConstraint(row: Record<string, unknown>): ConstraintDefinition {
  return {
    name: String(row.conname),
    schema: String(row.table_schema),
    table: String(row.table_name),
    type: String(row.constraint_type),
    columns: toStringArray(row.columns),
    referenced_schema:
      row.referenced_schema === null ? null : String(row.referenced_schema),
    referenced_table:
      row.referenced_table === null ? null : String(row.referenced_table),
    referenced_columns: toStringArray(row.referenced_columns),
    deferrable: toBooleanOrNull(row.condeferrable),
    deferred: toBooleanOrNull(row.condeferred),
    validated: toBooleanOrNull(row.convalidated),
  };
}

export function emptyReport(
  expectedDatabase: string = EXPECTED_DATABASE,
): InspectionResult {
  return {
    status: "BLOCKED",
    database: { expected: expectedDatabase, actual: null },
    ledger: { expected: [], recorded: [], checksumMismatches: [] },
    dependencies: { checked: 0, missing: [] },
    migrationObjects: { checked: 0, present: [] },
    locks: { checked: false, findings: [] },
    reasons: [],
  };
}

/**
 * One read-only transaction. Every statement is a SELECT (or the transaction
 * boundary), and the transaction is rolled back on success and failure.
 */
export async function inspect(
  client: InspectionClient,
  options: { database: string; localMigrations: MigrationRecord[] },
): Promise<InspectionResult> {
  const result = emptyReport(options.database);

  try {
    await client.query("BEGIN READ ONLY");
  } catch (error) {
    result.reasons.push(databaseFailure("preflight", error).message);
    return result;
  }

  try {
    const identity = await client.query("SELECT current_database() AS database");
    const actual = identity.rows[0]?.database;
    result.database.actual = typeof actual === "string" ? actual : null;
    if (typeof actual !== "string" || actual !== options.database) {
      result.reasons.push(
        "the confirmed database does not match the live database",
      );
    }

    const ledger = await client.query(
      'SELECT "filename", "checksum" FROM "schema_migrations" ORDER BY "filename"',
    );
    const ledgerEvaluation = evaluateLedger(
      options.localMigrations,
      ledger.rows.map((row) => ({
        filename: String(row.filename),
        checksum: String(row.checksum),
      })),
    );
    result.ledger = {
      expected: ledgerEvaluation.expected,
      recorded: ledgerEvaluation.recorded,
      checksumMismatches: ledgerEvaluation.checksumMismatches,
    };
    result.reasons.push(...ledgerEvaluation.reasons);

    const dependencyRows = await client.query(
      `SELECT 'schema' AS kind, name AS object_name,
              to_regnamespace(name) IS NOT NULL AS present
       FROM unnest($1::text[]) AS name
       UNION ALL
       SELECT 'table', name, to_regclass(name) IS NOT NULL
       FROM unnest($2::text[]) AS name
       UNION ALL
       SELECT 'function', name, to_regprocedure(name) IS NOT NULL
       FROM unnest($3::text[]) AS name`,
      [
        [...REQUIRED_0007_DEPENDENCIES.schemas],
        [...REQUIRED_0007_DEPENDENCIES.tables],
        [...REQUIRED_0007_DEPENDENCIES.functions],
      ],
    );
    const constraintRows = await client.query(
      `SELECT n.nspname AS table_schema,
              t.relname AS table_name,
              c.conname,
              c.contype AS constraint_type,
              ARRAY(
                SELECT a.attname::text
                FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a
                  ON a.attrelid = c.conrelid AND a.attnum = k.attnum
                ORDER BY k.ord
              ) AS columns,
              rn.nspname AS referenced_schema,
              rt.relname AS referenced_table,
              ARRAY(
                SELECT a.attname::text
                FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a
                  ON a.attrelid = c.confrelid AND a.attnum = k.attnum
                ORDER BY k.ord
              ) AS referenced_columns,
              c.condeferrable,
              c.condeferred,
              c.convalidated
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       LEFT JOIN pg_class rt ON rt.oid = c.confrelid
       LEFT JOIN pg_namespace rn ON rn.oid = rt.relnamespace
       WHERE c.conname = ANY($1::text[])
         AND n.nspname = 'identity'
       ORDER BY n.nspname, t.relname, c.conname`,
      [
        REQUIRED_0007_DEPENDENCIES.constraints.map(
          (constraint) => constraint.name,
        ),
      ],
    );
    result.dependencies = evaluateDependencies(
      REQUIRED_0007_DEPENDENCIES,
      dependencyRows.rows.map((row) => ({
        kind: String(row.kind),
        object_name: String(row.object_name),
        present: row.present === true,
      })),
      constraintRows.rows.map(rowToConstraint),
    );
    for (const missing of result.dependencies.missing) {
      result.reasons.push(`required dependency check failed: ${missing}`);
    }

    const objectRows = await client.query(
      `SELECT 'table' AS kind, name AS object_name,
              to_regclass(name) IS NOT NULL AS present
       FROM unnest($1::text[]) AS name
       UNION ALL
       SELECT 'index', name, to_regclass(name) IS NOT NULL
       FROM unnest($2::text[]) AS name
       UNION ALL
       SELECT 'sequence', name, to_regclass(name) IS NOT NULL
       FROM unnest($3::text[]) AS name`,
      [
        [...EXPECTED_0007_TABLES],
        [...EXPECTED_0007_INDEXES],
        [EXPECTED_0007_SEQUENCE],
      ],
    );
    const triggerRows = await client.query(
      `SELECT n.nspname AS table_schema, c.relname AS table_name, t.tgname
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE t.tgname = ANY($1::text[]) AND NOT t.tgisinternal`,
      [EXPECTED_0007_TRIGGERS.map((trigger) => trigger.trigger)],
    );
    result.migrationObjects = evaluateMigrationObjects(
      objectRows.rows.map((row) => ({
        kind: String(row.kind),
        object_name: String(row.object_name),
        present: row.present === true,
      })),
      triggerRows.rows.map((row) => ({
        table_schema: String(row.table_schema),
        table_name: String(row.table_name),
        tgname: String(row.tgname),
      })),
    );
    for (const object of result.migrationObjects.present) {
      result.reasons.push(`migration 0007 object already exists: ${object}`);
    }

    const lockRows = await client.query(
      `SELECT mode, granted
       FROM pg_locks
       WHERE locktype = 'advisory'
         AND objsubid = 1
         AND ((classid::bigint << 32) | objid::bigint) IN ($1::bigint, $2::bigint)`,
      [...MIGRATION_ADVISORY_LOCKS],
    );
    result.locks.checked = true;
    result.locks.findings = evaluateLocks(
      lockRows.rows.map((row) => ({
        mode: String(row.mode),
        granted: row.granted === true,
      })),
    );
    for (const finding of result.locks.findings) {
      result.reasons.push(`a relevant lock is held: ${finding}`);
    }
  } catch (error) {
    result.reasons.push(databaseFailure("preflight", error).message);
  }

  try {
    await client.query("ROLLBACK");
  } catch (error) {
    result.reasons.push(databaseFailure("rollback", error).message);
  }

  result.status = result.reasons.length === 0 ? "READY FOR REVIEW" : "BLOCKED";
  return result;
}

export async function closeClientSafely(
  end: () => Promise<void>,
): Promise<InspectorError | null> {
  try {
    await end();
    return null;
  } catch (error) {
    return databaseFailure("close", error);
  }
}

/**
 * Connect, inspect and always close. A close failure blocks the result but
 * never replaces the original sanitized reason.
 */
export async function runInspection(
  client: { connect: () => Promise<void>; end: () => Promise<void> },
  work: () => Promise<InspectionResult>,
): Promise<InspectionResult> {
  let result: InspectionResult;
  let connected = false;

  try {
    await client.connect();
    connected = true;
    result = await work();
  } catch (error) {
    result = emptyReport();
    result.reasons.push(
      error instanceof InspectorError
        ? error.message
        : databaseFailure(connected ? "preflight" : "connection", error).message,
    );
  }

  const closeFailure = await closeClientSafely(() => client.end());
  if (closeFailure !== null) {
    result = {
      ...result,
      status: "BLOCKED",
      reasons: [...result.reasons, closeFailure.message],
    };
  }

  return result;
}

export function formatReport(
  result: InspectionResult,
  confirmations: Confirmations,
): string {
  const lines = [
    "Migration 0007 target inspection",
    `Operator-confirmed project: ${confirmations.project}`,
    `Operator-confirmed branch: ${confirmations.branch} (operator-confirmed; not independently verified by this script or PostgreSQL)`,
    `Expected database: ${result.database.expected}`,
    `Actual database: ${result.database.actual ?? "not established"}`,
    `Ledger recorded: ${result.ledger.recorded.join(", ") || "not established"}`,
    `Ledger checksum mismatches: ${result.ledger.checksumMismatches.join(", ") || "none"}`,
    `Required dependencies checked: ${result.dependencies.checked}`,
    `Missing dependencies: ${result.dependencies.missing.join(", ") || "none"}`,
    `Migration 0007 objects checked: ${result.migrationObjects.checked}`,
    `Existing 0007 objects: ${result.migrationObjects.present.join(", ") || "none"}`,
    `Lock inspection: ${
      result.locks.checked
        ? result.locks.findings.join("; ") || "no relevant advisory locks"
        : "not established"
    }`,
    `Overall result: ${result.status}`,
  ];

  if (result.reasons.length > 0) {
    lines.push("Reasons:");
    for (const reason of result.reasons) lines.push(`- ${reason}`);
  }

  return lines.join("\n");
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

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const confirmations = parseConfirmationArgs(argv);

  if (!exists(ENV_FILE)) {
    throw new InspectorError("MISSING_PATH", "the environment file is missing");
  }
  assertNormalFile(ENV_FILE);
  const databaseUrl = readTargetUrl(fs.readFileSync(ENV_FILE));
  assertTargetDatabase(confirmations.database, databaseUrl);

  const localMigrations = await loadLocalMigrations();

  const client = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
    statement_timeout: 10_000,
    application_name: "learn-mcp-step-07-inspect-0007",
  });
  client.on("error", (error) => {
    console.error(`[inspector] ${databaseFailure("connection", error).message}`);
  });

  const result = await runInspection(
    {
      connect: async () => {
        await client.connect();
      },
      end: async () => {
        await client.end();
      },
    },
    () =>
      inspect(client as unknown as InspectionClient, {
        database: confirmations.database,
        localMigrations,
      }),
  );

  console.log(formatReport(result, confirmations));
  if (result.status === "BLOCKED") process.exitCode = 1;
}

async function runCli(): Promise<void> {
  try {
    await main();
  } catch (error) {
    console.error(
      error instanceof InspectorError
        ? error.message
        : "target inspection failed",
    );
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) await runCli();
