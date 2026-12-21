/**
 * Read-only post-migration verification for Migration 0007.
 *
 * It confirms the operator-supplied target, reads only DATABASE_URL_TEST with
 * the existing strict parser, and runs one READ ONLY transaction of SELECT
 * statements. It never writes, migrates, takes an advisory lock, or repairs
 * anything. Branch identity is operator-confirmed: PostgreSQL reports only the
 * database name.
 *
 * Usage:
 *   node scripts/verify-0007-applied.ts \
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

export const EXPECTED_0007_TABLES = [
  "review_case_state",
  "review_case_events",
  "customer_resolutions",
  "review_open_case_sources",
  "review_decision_residuals",
] as const;

export type ColumnExpectation = {
  table: string;
  column: string;
  data_type: string;
  nullable: boolean;
  default: string | null;
  identity: "ALWAYS" | "BY DEFAULT" | null;
};

const TEXT_NOT_NULL: Pick<ColumnExpectation, "data_type" | "nullable" | "default" | "identity"> = {
  data_type: "text",
  nullable: false,
  default: null,
  identity: null,
};
const BIGINT_NOT_NULL = {
  data_type: "bigint",
  nullable: false,
  default: null,
  identity: null,
} as const;
const TIMESTAMPTZ_NOT_NULL_NOW = {
  data_type: "timestamp with time zone",
  nullable: false,
  default: "now()",
  identity: null,
} as const;

export const EXPECTED_0007_COLUMNS: ColumnExpectation[] = [
  { table: "review_case_state", column: "org_id", ...TEXT_NOT_NULL },
  { table: "review_case_state", column: "case_id", ...BIGINT_NOT_NULL },
  {
    table: "review_case_state",
    column: "status",
    data_type: "text",
    nullable: false,
    default: "'pending'::text",
    identity: null,
  },
  {
    table: "review_case_state",
    column: "effective_decision_id",
    data_type: "bigint",
    nullable: true,
    default: null,
    identity: null,
  },
  {
    table: "review_case_state",
    column: "version",
    data_type: "integer",
    nullable: false,
    default: "0",
    identity: null,
  },
  { table: "review_case_state", column: "updated_at", ...TIMESTAMPTZ_NOT_NULL_NOW },

  { table: "review_case_events", column: "org_id", ...TEXT_NOT_NULL },
  {
    table: "review_case_events",
    column: "event_id",
    data_type: "bigint",
    nullable: false,
    default: null,
    identity: "ALWAYS",
  },
  { table: "review_case_events", column: "case_id", ...BIGINT_NOT_NULL },
  { table: "review_case_events", column: "event_type", ...TEXT_NOT_NULL },
  { table: "review_case_events", column: "actor_user_id", ...TEXT_NOT_NULL },
  {
    table: "review_case_events",
    column: "note",
    data_type: "text",
    nullable: true,
    default: null,
    identity: null,
  },
  { table: "review_case_events", column: "created_at", ...TIMESTAMPTZ_NOT_NULL_NOW },

  { table: "customer_resolutions", column: "org_id", ...TEXT_NOT_NULL },
  { table: "customer_resolutions", column: "source_id", ...BIGINT_NOT_NULL },
  { table: "customer_resolutions", column: "customer_id", ...BIGINT_NOT_NULL },
  {
    table: "customer_resolutions",
    column: "entity_type",
    data_type: "text",
    nullable: false,
    default: "'customer'::text",
    identity: null,
  },
  {
    table: "customer_resolutions",
    column: "customer_status",
    data_type: "text",
    nullable: false,
    default: "'active'::text",
    identity: null,
  },
  { table: "customer_resolutions", column: "decision_id", ...BIGINT_NOT_NULL },
  { table: "customer_resolutions", column: "resolved_at", ...TIMESTAMPTZ_NOT_NULL_NOW },

  { table: "review_open_case_sources", column: "org_id", ...TEXT_NOT_NULL },
  { table: "review_open_case_sources", column: "source_id", ...BIGINT_NOT_NULL },
  { table: "review_open_case_sources", column: "case_id", ...BIGINT_NOT_NULL },
  {
    table: "review_open_case_sources",
    column: "created_at",
    ...TIMESTAMPTZ_NOT_NULL_NOW,
  },

  { table: "review_decision_residuals", column: "org_id", ...TEXT_NOT_NULL },
  {
    table: "review_decision_residuals",
    column: "decision_id",
    ...BIGINT_NOT_NULL,
  },
  { table: "review_decision_residuals", column: "source_id", ...BIGINT_NOT_NULL },
  {
    table: "review_decision_residuals",
    column: "child_case_id",
    ...BIGINT_NOT_NULL,
  },
];

export type PkFkConstraintExpectation = {
  name: string;
  table: string;
  type: "p" | "f";
  columns: string[];
  referenced_table: string | null;
  referenced_columns: string[];
  deferrable: boolean;
  deferred: boolean;
};

export const EXPECTED_0007_PK_FK_CONSTRAINTS: PkFkConstraintExpectation[] = [
  {
    name: "review_case_state_pkey",
    table: "review_case_state",
    type: "p",
    columns: ["org_id", "case_id"],
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
  },
  {
    name: "review_case_state_case_fk",
    table: "review_case_state",
    type: "f",
    columns: ["org_id", "case_id"],
    referenced_table: "review_cases",
    referenced_columns: ["org_id", "case_id"],
    deferrable: false,
    deferred: false,
  },
  {
    name: "review_case_state_effective_fk",
    table: "review_case_state",
    type: "f",
    columns: ["org_id", "case_id", "effective_decision_id"],
    referenced_table: "review_decision_cases",
    referenced_columns: ["org_id", "case_id", "decision_id"],
    deferrable: false,
    deferred: false,
  },
  {
    name: "review_case_events_pkey",
    table: "review_case_events",
    type: "p",
    columns: ["org_id", "event_id"],
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
  },
  {
    name: "review_case_events_case_fk",
    table: "review_case_events",
    type: "f",
    columns: ["org_id", "case_id"],
    referenced_table: "review_cases",
    referenced_columns: ["org_id", "case_id"],
    deferrable: false,
    deferred: false,
  },
  {
    name: "customer_resolutions_pkey",
    table: "customer_resolutions",
    type: "p",
    columns: ["org_id", "source_id"],
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
  },
  {
    name: "customer_resolutions_source_fk",
    table: "customer_resolutions",
    type: "f",
    columns: ["org_id", "source_id", "entity_type"],
    referenced_table: "identity_sources",
    referenced_columns: ["org_id", "source_id", "entity_type"],
    deferrable: false,
    deferred: false,
  },
  {
    name: "customer_resolutions_active_customer_fk",
    table: "customer_resolutions",
    type: "f",
    columns: ["org_id", "customer_id", "customer_status"],
    referenced_table: "customers",
    referenced_columns: ["org_id", "customer_id", "status"],
    deferrable: true,
    deferred: true,
  },
  {
    name: "customer_resolutions_evidence_fk",
    table: "customer_resolutions",
    type: "f",
    columns: ["org_id", "decision_id", "source_id", "customer_id"],
    referenced_table: "review_decision_sources",
    referenced_columns: [
      "org_id",
      "decision_id",
      "source_id",
      "target_customer_id",
    ],
    deferrable: false,
    deferred: false,
  },
  {
    name: "review_open_case_sources_pkey",
    table: "review_open_case_sources",
    type: "p",
    columns: ["org_id", "source_id"],
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
  },
  {
    name: "review_open_case_sources_case_source_fk",
    table: "review_open_case_sources",
    type: "f",
    columns: ["org_id", "case_id", "source_id"],
    referenced_table: "review_case_sources",
    referenced_columns: ["org_id", "case_id", "source_id"],
    deferrable: false,
    deferred: false,
  },
  {
    name: "review_decision_residuals_pkey",
    table: "review_decision_residuals",
    type: "p",
    columns: ["org_id", "decision_id", "source_id"],
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
  },
  {
    name: "review_decision_residuals_decision_fk",
    table: "review_decision_residuals",
    type: "f",
    columns: ["org_id", "decision_id"],
    referenced_table: "review_decisions",
    referenced_columns: ["org_id", "decision_id"],
    deferrable: false,
    deferred: false,
  },
  {
    name: "review_decision_residuals_child_source_fk",
    table: "review_decision_residuals",
    type: "f",
    columns: ["org_id", "child_case_id", "source_id"],
    referenced_table: "review_case_sources",
    referenced_columns: ["org_id", "case_id", "source_id"],
    deferrable: false,
    deferred: false,
  },
];

export type ComparisonOperator = "=" | "<>" | ">" | ">=" | "<" | "<=" | "~";

export type CheckOperand = {
  kind: "column" | "literal" | "number";
  value: string;
  /** Ordered normalized cast types, for example ["text"] or ["character varying", "text[]"]. */
  casts: string[];
};

export type CheckAst =
  | { kind: "and"; children: CheckAst[] }
  | { kind: "or"; children: CheckAst[] }
  | { kind: "not"; child: CheckAst }
  | {
      kind: "compare";
      operator: ComparisonOperator;
      left: CheckOperand;
      right: CheckOperand;
    }
  | { kind: "isNull"; operand: CheckOperand; negated: boolean }
  | {
      kind: "quantified";
      operator: ComparisonOperator;
      quantifier: "ANY" | "ALL";
      operand: CheckOperand;
      values: CheckOperand[];
      /** Cast on the ARRAY value itself, if PostgreSQL emitted one. */
      arrayCast: string | null;
    };

const col = (value: string, casts: string[] = []): CheckOperand => ({
  kind: "column",
  value,
  casts,
});
const lit = (value: string, casts: string[] = ["text"]): CheckOperand => ({
  kind: "literal",
  value,
  casts,
});
const num = (value: string, casts: string[] = []): CheckOperand => ({
  kind: "number",
  value,
  casts,
});
const isNull = (operand: CheckOperand, negated: boolean): CheckAst => ({
  kind: "isNull",
  operand,
  negated,
});
const compare = (
  operator: ComparisonOperator,
  left: CheckOperand,
  right: CheckOperand,
): CheckAst => ({ kind: "compare", operator, left, right });
const quantified = (
  operator: ComparisonOperator,
  quantifier: "ANY" | "ALL",
  operand: CheckOperand,
  values: CheckOperand[],
  arrayCast: string | null = null,
): CheckAst => ({
  kind: "quantified",
  operator,
  quantifier,
  operand,
  values,
  arrayCast,
});
const and = (...children: CheckAst[]): CheckAst => ({ kind: "and", children });
const or = (...children: CheckAst[]): CheckAst => ({ kind: "or", children });

export type CheckExpectation = {
  name: string;
  table: string;
  /** Hand-written AST, independent of the parser. */
  ast: CheckAst;
};

export const EXPECTED_0007_CHECKS: CheckExpectation[] = [
  {
    name: "review_case_state_status_check",
    table: "review_case_state",
    ast: quantified("=", "ANY", col("status"), [
      lit("pending"),
      lit("in_review"),
      lit("partially_resolved"),
      lit("confirmed"),
      lit("confirmed_distinct"),
      lit("no_merge"),
      lit("rejected"),
      lit("corrected"),
    ]),
  },
  {
    name: "review_case_state_version_check",
    table: "review_case_state",
    ast: compare(">=", col("version"), num("0")),
  },
  {
    name: "review_case_state_effective_check",
    table: "review_case_state",
    ast: or(
      and(
        quantified("=", "ANY", col("status"), [lit("pending"), lit("in_review")]),
        isNull(col("effective_decision_id"), false),
      ),
      and(
        quantified("<>", "ALL", col("status"), [lit("pending"), lit("in_review")]),
        isNull(col("effective_decision_id"), true),
      ),
    ),
  },
  {
    name: "review_case_events_type_check",
    table: "review_case_events",
    ast: quantified("=", "ANY", col("event_type"), [
      lit("claimed"),
      lit("released"),
      lit("deferred"),
      lit("reopened"),
      lit("noted"),
    ]),
  },
  {
    name: "review_case_events_note_check",
    table: "review_case_events",
    ast: or(
      isNull(col("note"), false),
      compare("~", col("note"), lit("[^[:space:]]")),
    ),
  },
  {
    name: "customer_resolutions_entity_type_check",
    table: "customer_resolutions",
    ast: compare("=", col("entity_type"), lit("customer")),
  },
  {
    name: "customer_resolutions_customer_status_check",
    table: "customer_resolutions",
    ast: compare("=", col("customer_status"), lit("active")),
  },
];

export type IndexExpectation = {
  name: string;
  table: string;
  unique: boolean;
  primary: boolean;
  columns: string[];
  predicateFragments: string[] | null;
};

export const EXPECTED_0007_INDEXES: IndexExpectation[] = [
  {
    name: "review_case_state_pkey",
    table: "review_case_state",
    unique: true,
    primary: true,
    columns: ["org_id", "case_id"],
    predicateFragments: null,
  },
  {
    name: "review_case_state_open_idx",
    table: "review_case_state",
    unique: false,
    primary: false,
    columns: ["org_id", "status"],
    predicateFragments: ["status", "pending", "in_review"],
  },
  {
    name: "review_case_events_pkey",
    table: "review_case_events",
    unique: true,
    primary: true,
    columns: ["org_id", "event_id"],
    predicateFragments: null,
  },
  {
    name: "review_case_events_case_idx",
    table: "review_case_events",
    unique: false,
    primary: false,
    columns: ["org_id", "case_id", "created_at"],
    predicateFragments: null,
  },
  {
    name: "customer_resolutions_pkey",
    table: "customer_resolutions",
    unique: true,
    primary: true,
    columns: ["org_id", "source_id"],
    predicateFragments: null,
  },
  {
    name: "customer_resolutions_customer_idx",
    table: "customer_resolutions",
    unique: false,
    primary: false,
    columns: ["org_id", "customer_id"],
    predicateFragments: null,
  },
  {
    name: "review_open_case_sources_pkey",
    table: "review_open_case_sources",
    unique: true,
    primary: true,
    columns: ["org_id", "source_id"],
    predicateFragments: null,
  },
  {
    name: "review_open_case_sources_case_idx",
    table: "review_open_case_sources",
    unique: false,
    primary: false,
    columns: ["org_id", "case_id"],
    predicateFragments: null,
  },
  {
    name: "review_decision_residuals_pkey",
    table: "review_decision_residuals",
    unique: true,
    primary: true,
    columns: ["org_id", "decision_id", "source_id"],
    predicateFragments: null,
  },
  {
    name: "review_decision_residuals_child_case_idx",
    table: "review_decision_residuals",
    unique: false,
    primary: false,
    columns: ["org_id", "child_case_id"],
    predicateFragments: null,
  },
];

export type TriggerExpectation = {
  table: string;
  trigger: string;
};

export const EXPECTED_0007_TRIGGERS: TriggerExpectation[] = [
  { table: "review_case_events", trigger: "review_case_events_append_only" },
  {
    table: "review_decision_residuals",
    trigger: "review_decision_residuals_append_only",
  },
];

export type MigrationRecord = {
  filename: string;
  checksum: string;
};

export type VerificationClient = {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type ColumnDefinition = {
  table: string;
  column: string;
  position: number;
  data_type: string;
  nullable: boolean;
  default: string | null;
  identity: "ALWAYS" | "BY DEFAULT" | null;
};

export type ConstraintDefinition = {
  name: string;
  schema: string;
  table: string;
  type: string;
  columns: string[];
  referenced_schema: string | null;
  referenced_table: string | null;
  referenced_columns: string[];
  deferrable: boolean;
  deferred: boolean;
  validated: boolean;
  definition: string;
};

export type IndexDefinition = {
  name: string;
  table: string;
  unique: boolean;
  primary: boolean;
  method: string;
  columns: string[];
  predicate: string | null;
};

export type TriggerDefinition = {
  table_schema: string;
  table_name: string;
  tgname: string;
  tgtype: number;
  enabled: string;
  function_schema: string;
  function_name: string;
};

export type SequenceDefinition = {
  sequence_name: string;
  table_name: string | null;
  column_name: string | null;
  deptype: string | null;
  attidentity: string | null;
  serial_sequence: string | null;
};

export type VerificationResult = {
  status: "VERIFIED" | "BLOCKED";
  database: { expected: string; actual: string | null };
  ledger: { recorded: string[]; checksumMismatches: string[] };
  counts: {
    tables: number;
    indexes: number;
    triggers: number;
    projectionRows: number | null;
  };
  reasons: string[];
};

export class VerifierError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "VerifierError";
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
      throw new VerifierError(
        "ARG_UNKNOWN",
        "unknown flag or unexpected positional argument",
      );
    }
    if (values.has(name)) {
      throw new VerifierError("ARG_DUPLICATE", `duplicate ${name}`);
    }
    const value = args[i + 1];
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new VerifierError("ARG_VALUE", `missing value for ${name}`);
    }
    values.set(name, value);
  }

  const project = values.get("--confirmed-project");
  const branch = values.get("--confirmed-branch");
  const database = values.get("--confirmed-database");
  if (!project || !branch || !database) {
    throw new VerifierError(
      "ARG_MISSING",
      "confirm the project, branch and database and pass all three flags",
    );
  }
  if (project !== EXPECTED_PROJECT) {
    throw new VerifierError(
      "ARG_PROJECT",
      "confirmed project does not match the expected target",
    );
  }
  if (!/^br-[a-z0-9-]+$/.test(branch)) {
    throw new VerifierError(
      "ARG_BRANCH",
      "confirmed branch is not a valid Neon branch ID",
    );
  }
  if (branch !== EXPECTED_BRANCH) {
    throw new VerifierError(
      "ARG_BRANCH",
      "confirmed branch does not match the expected target",
    );
  }
  if (database !== EXPECTED_DATABASE) {
    throw new VerifierError(
      "ARG_DATABASE",
      "confirmed database does not match the expected target",
    );
  }

  return { project, branch, database };
}

export type Confirmations = {
  project: string;
  branch: string;
  database: string;
};

export function readTargetUrl(bytes: Buffer): string {
  try {
    return parseDatabaseUrlTest(bytes);
  } catch (error) {
    throw new VerifierError(
      "ENV_INVALID",
      error instanceof Error ? error.message : "the environment file is not valid",
    );
  }
}

export function assertTargetDatabase(
  database: string,
  databaseUrl: string,
): void {
  let name: string;
  try {
    name = databaseNameFromUrl(databaseUrl);
  } catch (error) {
    throw new VerifierError(
      "DATABASE_URL",
      error instanceof Error ? error.message : "the database URL is not valid",
    );
  }
  if (name !== database) {
    throw new VerifierError(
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
): VerifierError {
  const detail = [safeErrorName(error), safeErrorCode(error)]
    .filter((value): value is string => value !== undefined)
    .join(" ");

  return new VerifierError(
    "DATABASE_FAILURE",
    `database ${stage} failed${detail ? ` (${detail})` : ""}`,
  );
}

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

function sameOrdered(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length &&
    actual.every((value, index) => value === expected[index])
  );
}

export type LedgerEvaluation = {
  recorded: string[];
  checksumMismatches: string[];
  reasons: string[];
};

/** The ledger must be exactly 0001-0007, with unchanged checksums. */
export function evaluateLedgerThrough0007(
  local: MigrationRecord[],
  applied: MigrationRecord[],
): LedgerEvaluation {
  const expected = local.filter(
    (migration) =>
      migration.filename.slice(0, 4) >= "0001" &&
      migration.filename.slice(0, 4) <= "0007",
  );
  const recorded = applied.map((migration) => migration.filename);
  const checksumMismatches: string[] = [];
  const reasons: string[] = [];

  if (expected.length !== 7) {
    reasons.push("local migrations do not contain exactly 0001-0007");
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
        migration.filename.slice(0, 4) > "0007",
    )
  ) {
    reasons.push("the database has a migration after 0007");
  }
  if (applied.length !== 7) {
    reasons.push("the migration ledger does not contain exactly 0001-0007");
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

  return { recorded, checksumMismatches, reasons };
}

export function evaluateColumns(
  rows: ColumnDefinition[],
  expected: readonly ColumnExpectation[] = EXPECTED_0007_COLUMNS,
): string[] {
  const reasons: string[] = [];
  const actual = new Map<string, ColumnDefinition>();

  for (const row of rows) {
    const key = `${row.table}.${row.column}`;
    if (actual.has(key)) reasons.push(`duplicate column metadata: ${key}`);
    actual.set(key, row);
  }

  // EXPECTED_0007_COLUMNS is written in Migration 0007's column order, so its
  // per-table position is the expected ordinal position.
  const expectedPosition = new Map<string, number>();
  const nextPosition = new Map<string, number>();
  for (const want of expected) {
    const next = (nextPosition.get(want.table) ?? 0) + 1;
    nextPosition.set(want.table, next);
    expectedPosition.set(`${want.table}.${want.column}`, next);
  }

  for (const want of expected) {
    const key = `${want.table}.${want.column}`;
    const got = actual.get(key);
    if (got === undefined) {
      reasons.push(`missing column: ${key}`);
      continue;
    }
    if (got.position !== expectedPosition.get(key)) {
      reasons.push(`wrong position for column ${key}`);
    }
    if (got.data_type !== want.data_type) reasons.push(`wrong type for column ${key}`);
    if (got.nullable !== want.nullable) {
      reasons.push(`wrong nullability for column ${key}`);
    }
    if (got.default !== want.default) reasons.push(`wrong default for column ${key}`);
    if (got.identity !== want.identity) reasons.push(`wrong identity for column ${key}`);
  }

  const expectedKeys = new Set(expected.map((want) => `${want.table}.${want.column}`));
  for (const key of actual.keys()) {
    if (!expectedKeys.has(key)) reasons.push(`unexpected column: ${key}`);
  }

  return reasons;
}

const KNOWN_CHECK_COLUMNS = new Set(
  EXPECTED_0007_COLUMNS.map((column) => column.column),
);

const CAST_TYPE_WORDS = new Set([
  "text",
  "varchar",
  "character",
  "varying",
  "bpchar",
  "name",
  "regclass",
  "bigint",
  "integer",
  "int",
  "int2",
  "int4",
  "int8",
  "smallint",
  "boolean",
  "bool",
  "timestamp",
  "time",
  "zone",
  "with",
  "without",
  "numeric",
  "decimal",
  "jsonb",
  "json",
  "double",
  "precision",
  "anyarray",
  "oid",
  "uuid",
  "date",
  "float4",
  "float8",
]);

/**
 * Complete type names only. The assembly of individual words is not enough:
 * "text with time zone" is made of known words but is not a PostgreSQL type.
 */
const SUPPORTED_CAST_TYPES = new Set([
  "text",
  "varchar",
  "character",
  "character varying",
  "bpchar",
  "name",
  "regclass",
  "bigint",
  "integer",
  "int",
  "int2",
  "int4",
  "int8",
  "smallint",
  "boolean",
  "bool",
  "timestamp",
  "timestamp with time zone",
  "timestamp without time zone",
  "time",
  "time with time zone",
  "time without time zone",
  "numeric",
  "decimal",
  "jsonb",
  "json",
  "double precision",
  "anyarray",
  "oid",
  "uuid",
  "date",
  "float4",
  "float8",
]);

type CheckToken = {
  kind: "identifier" | "literal" | "number" | "operator" | "punct";
  value: string;
};

/** Lex the constrained CHECK grammar and reject any character it does not know. */
function lexCheck(definition: string): CheckToken[] {
  const text = definition;
  const pattern =
    /'(?:[^']|'')*'|[A-Za-z_][A-Za-z0-9_]*|\d+|>=|<=|<>|!=|::|=|>|<|~|[(),\[\].]/g;
  const tokens: CheckToken[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (text.slice(lastIndex, index).trim() !== "") {
      throw new VerifierError("CHECK_PARSE", "unsupported check expression");
    }
    const value = match[0];
    tokens.push({
      kind: value.startsWith("'")
        ? "literal"
        : /^\d+$/.test(value)
          ? "number"
          : /^[A-Za-z_]/.test(value)
            ? "identifier"
            : /^(>=|<=|<>|!=|=|>|<|~)$/.test(value)
              ? "operator"
              : "punct",
      value,
    });
    lastIndex = index + value.length;
  }

  if (text.slice(lastIndex).trim() !== "") {
    throw new VerifierError("CHECK_PARSE", "unsupported check expression");
  }
  return tokens;
}

class CheckParser {
  private index = 0;
  private readonly tokens: CheckToken[];

  constructor(tokens: CheckToken[]) {
    this.tokens = tokens;
  }

  parseCheck(): CheckAst {
    let ast: CheckAst;
    if (this.matchKeyword("check")) {
      this.expectPunct("(");
      ast = this.parseOr();
      this.expectPunct(")");
    } else {
      ast = this.parseOr();
    }
    if (this.peek() !== undefined) {
      throw new VerifierError(
        "CHECK_PARSE",
        "trailing tokens in check expression",
      );
    }
    return ast;
  }

  private peek(offset = 0): CheckToken | undefined {
    return this.tokens[this.index + offset];
  }

  private advance(): CheckToken {
    const token = this.tokens[this.index];
    if (token === undefined) {
      throw new VerifierError(
        "CHECK_PARSE",
        "unexpected end of check expression",
      );
    }
    this.index += 1;
    return token;
  }

  private matchKeyword(value: string): boolean {
    const token = this.peek();
    if (token?.kind === "identifier" && token.value.toLowerCase() === value) {
      this.index += 1;
      return true;
    }
    return false;
  }

  private expectKeyword(value: string): void {
    if (!this.matchKeyword(value)) {
      throw new VerifierError(
        "CHECK_PARSE",
        "unexpected token in check expression",
      );
    }
  }

  private matchPunct(value: string): boolean {
    const token = this.peek();
    if (token?.kind === "punct" && token.value === value) {
      this.index += 1;
      return true;
    }
    return false;
  }

  private expectPunct(value: string): void {
    if (!this.matchPunct(value)) {
      throw new VerifierError(
        "CHECK_PARSE",
        "unexpected token in check expression",
      );
    }
  }

  private parseOr(): CheckAst {
    const children: CheckAst[] = [this.parseAnd()];
    while (this.matchKeyword("or")) children.push(this.parseAnd());
    return children.length === 1 ? children[0]! : { kind: "or", children };
  }

  private parseAnd(): CheckAst {
    const children: CheckAst[] = [this.parseNot()];
    while (this.matchKeyword("and")) children.push(this.parseNot());
    return children.length === 1 ? children[0]! : { kind: "and", children };
  }

  private parseNot(): CheckAst {
    if (this.matchKeyword("not")) {
      return { kind: "not", child: this.parseNot() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): CheckAst {
    if (this.matchPunct("(")) {
      const ast = this.parseOr();
      this.expectPunct(")");
      return ast;
    }
    return this.parsePredicate();
  }

  private parsePredicate(): CheckAst {
    const left = this.parseOperand();

    if (this.matchKeyword("is")) {
      const negated = this.matchKeyword("not");
      this.expectKeyword("null");
      return { kind: "isNull", operand: left, negated };
    }

    if (this.matchKeyword("not")) {
      this.expectKeyword("in");
      return {
        kind: "quantified",
        operator: "<>",
        quantifier: "ALL",
        operand: left,
        values: this.parseInValues(),
        arrayCast: null,
      };
    }

    if (this.matchKeyword("in")) {
      return {
        kind: "quantified",
        operator: "=",
        quantifier: "ANY",
        operand: left,
        values: this.parseInValues(),
        arrayCast: null,
      };
    }

    const operator = this.parseOperator();
    if (this.matchKeyword("any")) {
      const parsed = this.parseQuantifierValues();
      return {
        kind: "quantified",
        operator,
        quantifier: "ANY",
        operand: left,
        values: parsed.values,
        arrayCast: parsed.arrayCast,
      };
    }
    if (this.matchKeyword("all")) {
      const parsed = this.parseQuantifierValues();
      return {
        kind: "quantified",
        operator,
        quantifier: "ALL",
        operand: left,
        values: parsed.values,
        arrayCast: parsed.arrayCast,
      };
    }

    return { kind: "compare", operator, left, right: this.parseOperand() };
  }

  private parseInValues(): CheckOperand[] {
    this.expectPunct("(");
    const values = this.parseOperandList();
    this.expectPunct(")");
    return values;
  }

  private parseQuantifierValues(): {
    values: CheckOperand[];
    arrayCast: string | null;
  } {
    this.expectPunct("(");
    let values: CheckOperand[];
    let arrayCast: string | null = null;
    if (this.matchKeyword("array")) {
      this.expectPunct("[");
      values = this.parseOperandList();
      this.expectPunct("]");
      if (this.matchPunct("::")) {
        arrayCast = this.parseCastType();
      }
    } else {
      values = this.parseOperandList();
    }
    this.expectPunct(")");
    return { values, arrayCast };
  }

  private parseOperandList(): CheckOperand[] {
    const values: CheckOperand[] = [this.parseOperand()];
    while (this.matchPunct(",")) values.push(this.parseOperand());
    return values;
  }

  private parseOperand(): CheckOperand {
    const token = this.advance();
    let operand: CheckOperand;

    if (token.kind === "identifier") {
      const name = token.value.toLowerCase();
      if (!KNOWN_CHECK_COLUMNS.has(name)) {
        throw new VerifierError(
          "CHECK_PARSE",
          "unknown identifier in check expression",
        );
      }
      operand = { kind: "column", value: name, casts: [] };
    } else if (token.kind === "literal") {
      operand = {
        kind: "literal",
        value: token.value.slice(1, -1).replace(/''/g, "'"),
        casts: [],
      };
    } else if (token.kind === "number") {
      operand = { kind: "number", value: token.value, casts: [] };
    } else {
      throw new VerifierError(
        "CHECK_PARSE",
        "unexpected token in check expression",
      );
    }

    while (this.matchPunct("::")) {
      operand.casts.push(this.parseCastType());
    }
    return operand;
  }

  /** Parse one cast type, including multiword names, schema and array dimensions. */
  private parseCastType(): string {
    let token = this.advance();
    if (token.kind !== "identifier") {
      throw new VerifierError(
        "CHECK_PARSE",
        "malformed cast in check expression",
      );
    }

    if (token.value.toLowerCase() === "pg_catalog") {
      this.expectPunct(".");
      token = this.advance();
      if (token.kind !== "identifier") {
        throw new VerifierError(
          "CHECK_PARSE",
          "malformed cast in check expression",
        );
      }
    }

    const words: string[] = [];
    const first = token.value.toLowerCase();
    if (!CAST_TYPE_WORDS.has(first)) {
      throw new VerifierError(
        "CHECK_PARSE",
        "unsupported cast type in check expression",
      );
    }
    words.push(first);

    while (true) {
      const next = this.peek();
      if (
        next?.kind === "identifier" &&
        CAST_TYPE_WORDS.has(next.value.toLowerCase())
      ) {
        words.push(this.advance().value.toLowerCase());
        continue;
      }
      break;
    }

    const base = words.join(" ");
    if (!SUPPORTED_CAST_TYPES.has(base)) {
      throw new VerifierError(
        "CHECK_PARSE",
        "unsupported cast type in check expression",
      );
    }

    let dimensions = 0;
    while (this.matchPunct("[")) {
      this.expectPunct("]");
      dimensions += 1;
    }

    return dimensions === 0 ? base : `${base}${"[]".repeat(dimensions)}`;
  }

  private parseOperator(): ComparisonOperator {
    const token = this.advance();
    if (token.kind !== "operator") {
      throw new VerifierError(
        "CHECK_PARSE",
        "unexpected token in check expression",
      );
    }
    const operator = token.value === "!=" ? "<>" : token.value;
    if (!["=", "<>", ">", ">=", "<", "<=", "~"].includes(operator)) {
      throw new VerifierError(
        "CHECK_PARSE",
        "unsupported operator in check expression",
      );
    }
    return operator as ComparisonOperator;
  }
}

function operandKey(operand: CheckOperand): string {
  const casts = operand.casts.map((cast) => `::${cast}`).join("");
  return `${operand.kind}:${operand.value}${casts}`;
}

/** Stable structural key for equality, sorting and readable diagnostics. */
export function checkAstKey(ast: CheckAst): string {
  switch (ast.kind) {
    case "and":
    case "or":
      return `${ast.kind}(${ast.children.map(checkAstKey).join(",")})`;
    case "not":
      return `not(${checkAstKey(ast.child)})`;
    case "compare":
      return `compare(${ast.operator},${operandKey(ast.left)},${operandKey(ast.right)})`;
    case "isNull":
      return `isNull(${operandKey(ast.operand)},${ast.negated})`;
    case "quantified":
      return `quantified(${ast.operator},${ast.quantifier},${operandKey(ast.operand)},[${ast.values.map(operandKey).join(",")}],${ast.arrayCast === null ? "none" : `::${ast.arrayCast}`})`;
  }
}

/**
 * Only provably safe normalization: flatten associative AND/OR and sort the
 * children of those commutative nodes. Everything else is preserved.
 */
export function canonicalizeCheckAst(ast: CheckAst): CheckAst {
  switch (ast.kind) {
    case "and":
    case "or": {
      const children: CheckAst[] = [];
      for (const child of ast.children.map(canonicalizeCheckAst)) {
        if (child.kind === ast.kind) children.push(...child.children);
        else children.push(child);
      }
      children.sort((left, right) => {
        const leftKey = checkAstKey(left);
        const rightKey = checkAstKey(right);
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      });
      return { kind: ast.kind, children };
    }
    case "not":
      return { kind: "not", child: canonicalizeCheckAst(ast.child) };
    case "compare":
      return {
        kind: "compare",
        operator: ast.operator,
        left: ast.left,
        right: ast.right,
      };
    case "isNull":
      return { kind: "isNull", operand: ast.operand, negated: ast.negated };
    case "quantified":
      return {
        kind: "quantified",
        operator: ast.operator,
        quantifier: ast.quantifier,
        operand: ast.operand,
        values: [...ast.values],
        arrayCast: ast.arrayCast,
      };
  }
}

/** Parse a PostgreSQL CHECK definition into a canonical AST. */
export function parseCheckAst(definition: string): CheckAst {
  const parser = new CheckParser(lexCheck(definition));
  return canonicalizeCheckAst(parser.parseCheck());
}

export function evaluateConstraints(
  rows: ConstraintDefinition[],
  parents: readonly PkFkConstraintExpectation[] = EXPECTED_0007_PK_FK_CONSTRAINTS,
  checks: readonly CheckExpectation[] = EXPECTED_0007_CHECKS,
): string[] {
  const reasons: string[] = [];
  const byName = new Map<string, ConstraintDefinition[]>();
  for (const row of rows) {
    const existing = byName.get(row.name) ?? [];
    existing.push(row);
    byName.set(row.name, existing);
  }

  for (const want of parents) {
    const matches = byName.get(want.name) ?? [];
    if (matches.length === 0) {
      reasons.push(`missing constraint: ${want.name}`);
      continue;
    }
    if (matches.length > 1) {
      reasons.push(`duplicate or ambiguous constraint: ${want.name}`);
      continue;
    }
    const got = matches[0];
    if (got === undefined) continue;
    if (got.schema !== "identity") reasons.push(`wrong schema for constraint ${want.name}`);
    if (got.table !== want.table) reasons.push(`wrong table for constraint ${want.name}`);
    if (got.type !== want.type) reasons.push(`wrong type for constraint ${want.name}`);
    if (!sameOrdered(got.columns, want.columns)) {
      reasons.push(`wrong columns for constraint ${want.name}`);
    }
    if (want.type === "f") {
      if (got.referenced_schema !== "identity") {
        reasons.push(`wrong referenced schema for constraint ${want.name}`);
      }
      if (got.referenced_table !== want.referenced_table) {
        reasons.push(`wrong referenced table for constraint ${want.name}`);
      }
      if (!sameOrdered(got.referenced_columns, want.referenced_columns)) {
        reasons.push(`wrong referenced columns for constraint ${want.name}`);
      }
    } else if (
      got.referenced_table !== null ||
      got.referenced_columns.length > 0
    ) {
      reasons.push(`unexpected reference on constraint ${want.name}`);
    }
    if (got.deferrable !== want.deferrable) {
      reasons.push(`wrong deferrability for constraint ${want.name}`);
    }
    if (got.deferred !== want.deferred) {
      reasons.push(`wrong deferred state for constraint ${want.name}`);
    }
    if (!got.validated) reasons.push(`unvalidated constraint ${want.name}`);
  }

  const expectedNames = new Set(parents.map((want) => want.name));
  for (const row of rows) {
    if (
      (row.type === "p" || row.type === "f" || row.type === "u") &&
      !expectedNames.has(row.name)
    ) {
      reasons.push(`unexpected constraint: ${row.name}`);
    }
  }

  const actualChecks = rows.filter((row) => row.type === "c");
  if (actualChecks.length !== checks.length) {
    reasons.push("unexpected number of check constraints");
  }
  for (const want of checks) {
    const matches = actualChecks.filter((row) => row.name === want.name);
    if (matches.length !== 1) {
      reasons.push(`missing or ambiguous check constraint: ${want.name}`);
      continue;
    }
    const got = matches[0];
    if (got === undefined) continue;
    if (got.table !== want.table) reasons.push(`wrong table for check ${want.name}`);
    if (!got.validated) reasons.push(`unvalidated check ${want.name}`);

    let actualAst: CheckAst;
    try {
      actualAst = parseCheckAst(got.definition);
    } catch {
      reasons.push(`check ${want.name} could not be parsed`);
      continue;
    }
    if (checkAstKey(actualAst) !== checkAstKey(canonicalizeCheckAst(want.ast))) {
      reasons.push(`check ${want.name} does not match the expected expression`);
    }
  }
  for (const row of actualChecks) {
    if (!checks.some((want) => want.name === row.name)) {
      reasons.push(`unexpected check constraint: ${row.name}`);
    }
  }

  return reasons;
}

export function evaluateIndexes(
  rows: IndexDefinition[],
  expected: readonly IndexExpectation[] = EXPECTED_0007_INDEXES,
): string[] {
  const reasons: string[] = [];
  const byName = new Map<string, IndexDefinition[]>();
  for (const row of rows) {
    const existing = byName.get(row.name) ?? [];
    existing.push(row);
    byName.set(row.name, existing);
  }

  for (const want of expected) {
    const matches = byName.get(want.name) ?? [];
    if (matches.length === 0) {
      reasons.push(`missing index: ${want.name}`);
      continue;
    }
    if (matches.length > 1) {
      reasons.push(`duplicate or ambiguous index: ${want.name}`);
      continue;
    }
    const got = matches[0];
    if (got === undefined) continue;
    if (got.table !== want.table) reasons.push(`wrong table for index ${want.name}`);
    if (got.unique !== want.unique) reasons.push(`wrong uniqueness for index ${want.name}`);
    if (got.primary !== want.primary) reasons.push(`wrong primary state for index ${want.name}`);
    if (got.method !== "btree") reasons.push(`wrong method for index ${want.name}`);
    if (!sameOrdered(got.columns, want.columns)) {
      reasons.push(`wrong columns for index ${want.name}`);
    }
    if (want.predicateFragments === null) {
      if (got.predicate !== null) reasons.push(`unexpected predicate on index ${want.name}`);
    } else if (got.predicate === null) {
      reasons.push(`missing predicate on index ${want.name}`);
    } else {
      const predicate = got.predicate.toLowerCase();
      for (const fragment of want.predicateFragments) {
        if (!predicate.includes(fragment.toLowerCase())) {
          reasons.push(`index ${want.name} predicate is missing ${fragment}`);
        }
      }
    }
  }

  const expectedNames = new Set(expected.map((want) => want.name));
  for (const row of rows) {
    if (!expectedNames.has(row.name)) reasons.push(`unexpected index: ${row.name}`);
  }

  return reasons;
}

export function evaluateSequence(rows: SequenceDefinition[]): string[] {
  const reasons: string[] = [];
  if (rows.length !== 1) {
    reasons.push("the identity sequence ownership is missing or ambiguous");
    return reasons;
  }
  const row = rows[0];
  if (row === undefined) return reasons;

  if (row.sequence_name !== "review_case_events_event_id_seq") {
    reasons.push("the identity sequence has an unexpected name");
  }
  if (row.table_name !== "review_case_events") {
    reasons.push("the identity sequence is not owned by review_case_events");
  }
  if (row.column_name !== "event_id") {
    reasons.push("the identity sequence is not owned by event_id");
  }
  if (row.deptype !== "i") {
    reasons.push("the identity sequence ownership is not an internal dependency");
  }
  if (row.attidentity !== "a") {
    reasons.push("event_id is not GENERATED ALWAYS AS IDENTITY");
  }
  // pg_get_serial_sequence qualifies the name depending on search_path, so
  // compare the sequence name itself; ownership is proven by pg_depend above.
  const serialName = row.serial_sequence?.split(".").pop() ?? null;
  if (serialName !== "review_case_events_event_id_seq") {
    reasons.push("pg_get_serial_sequence does not resolve the identity sequence");
  }

  return reasons;
}

export function evaluateTriggers(
  rows: TriggerDefinition[],
  expected: readonly TriggerExpectation[] = EXPECTED_0007_TRIGGERS,
): string[] {
  const reasons: string[] = [];

  for (const want of expected) {
    const matches = rows.filter(
      (row) =>
        row.table_schema === "identity" &&
        row.table_name === want.table &&
        row.tgname === want.trigger,
    );
    if (matches.length === 0) {
      reasons.push(`missing trigger: ${want.trigger}`);
      continue;
    }
    if (matches.length > 1) {
      reasons.push(`duplicate or ambiguous trigger: ${want.trigger}`);
      continue;
    }
    const got = matches[0];
    if (got === undefined) continue;
    // BEFORE (2) + DELETE (8) + UPDATE (16) + ROW (1) = 27.
    if (got.tgtype !== 27) reasons.push(`wrong timing or events for trigger ${want.trigger}`);
    if (got.enabled !== "O") reasons.push(`trigger ${want.trigger} is not enabled normally`);
    if (got.function_schema !== "identity" || got.function_name !== "review_history_append_only") {
      reasons.push(`wrong function for trigger ${want.trigger}`);
    }
  }

  for (const row of rows) {
    const isExpected = expected.some(
      (want) =>
        want.trigger === row.tgname &&
        want.table === row.table_name &&
        row.table_schema === "identity",
    );
    if (!isExpected) {
      reasons.push(
        `unexpected trigger association: ${row.table_schema}.${row.table_name}.${row.tgname}`,
      );
    }
  }

  return reasons;
}

export function evaluateRowCounts(
  rows: Array<{ table_name: string; rows: number }>,
): string[] {
  const reasons: string[] = [];
  for (const table of EXPECTED_0007_TABLES) {
    const row = rows.find((candidate) => candidate.table_name === table);
    if (row === undefined) {
      reasons.push(`missing row count for identity.${table}`);
    } else if (row.rows !== 0) {
      reasons.push(`projection table is not empty: identity.${table}`);
    }
  }
  return reasons;
}

export type AbsentArtifactInput = {
  functions: Array<{ name: string; present: boolean }>;
  triggers: string[];
  columnPresent: boolean;
  constraintPresent: boolean;
};

/** Selected artifacts that only 0008, 0010 or 0011 create. */
export function evaluateAbsentArtifacts(input: AbsentArtifactInput): string[] {
  const reasons: string[] = [];
  for (const fn of input.functions) {
    if (fn.present) reasons.push(`unexpected post-0007 function: ${fn.name}`);
  }
  for (const trigger of input.triggers) {
    reasons.push(`unexpected post-0007 trigger: ${trigger}`);
  }
  if (input.columnPresent) {
    reasons.push("unexpected post-0007 column: identity.review_case_sources.entity_type");
  }
  if (input.constraintPresent) {
    reasons.push(
      "unexpected post-0007 constraint: review_case_sources_customer_source_fk",
    );
  }
  return reasons;
}

export function emptyResult(
  expectedDatabase: string = EXPECTED_DATABASE,
): VerificationResult {
  return {
    status: "BLOCKED",
    database: { expected: expectedDatabase, actual: null },
    ledger: { recorded: [], checksumMismatches: [] },
    counts: { tables: 5, indexes: 10, triggers: 2, projectionRows: null },
    reasons: [],
  };
}

/**
 * One read-only transaction. Every statement is a SELECT (or the transaction
 * boundary), and the transaction is rolled back on success and failure.
 */
export async function verify(
  client: VerificationClient,
  options: { database: string; localMigrations: MigrationRecord[] },
): Promise<VerificationResult> {
  const result = emptyResult(options.database);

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
    const ledgerEvaluation = evaluateLedgerThrough0007(
      options.localMigrations,
      ledger.rows.map((row) => ({
        filename: String(row.filename),
        checksum: String(row.checksum),
      })),
    );
    result.ledger = {
      recorded: ledgerEvaluation.recorded,
      checksumMismatches: ledgerEvaluation.checksumMismatches,
    };
    result.reasons.push(...ledgerEvaluation.reasons);

    const columns = await client.query(
      `SELECT table_name, column_name, ordinal_position, data_type,
              is_nullable, column_default, is_identity, identity_generation
       FROM information_schema.columns
       WHERE table_schema = 'identity' AND table_name = ANY($1::text[])
       ORDER BY table_name, ordinal_position`,
      [[...EXPECTED_0007_TABLES]],
    );
    result.reasons.push(
      ...evaluateColumns(
        columns.rows.map((row) => ({
          table: String(row.table_name),
          column: String(row.column_name),
          position: Number(row.ordinal_position),
          data_type: String(row.data_type),
          nullable: row.is_nullable === "YES",
          default: row.column_default === null ? null : String(row.column_default),
          identity:
            row.is_identity === "YES"
              ? row.identity_generation === "ALWAYS"
                ? "ALWAYS"
                : "BY DEFAULT"
              : null,
        })),
      ),
    );

    const constraints = await client.query(
      `SELECT c.conname,
              n.nspname AS table_schema,
              t.relname AS table_name,
              c.contype,
              ARRAY(
                SELECT a.attname::text
                FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a
                  ON a.attrelid = c.conrelid AND a.attnum = k.attnum
                ORDER BY k.ord
              ) AS column_names,
              rn.nspname AS referenced_schema,
              rt.relname AS referenced_table,
              ARRAY(
                SELECT a.attname::text
                FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a
                  ON a.attrelid = c.confrelid AND a.attnum = k.attnum
                ORDER BY k.ord
              ) AS referenced_column_names,
              c.condeferrable,
              c.condeferred,
              c.convalidated,
              pg_get_constraintdef(c.oid) AS definition
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       LEFT JOIN pg_class rt ON rt.oid = c.confrelid
       LEFT JOIN pg_namespace rn ON rn.oid = rt.relnamespace
       WHERE n.nspname = 'identity' AND t.relname = ANY($1::text[])
       ORDER BY t.relname, c.conname`,
      [[...EXPECTED_0007_TABLES]],
    );
    result.reasons.push(
      ...evaluateConstraints(
        constraints.rows.map((row) => ({
          name: String(row.conname),
          schema: String(row.table_schema),
          table: String(row.table_name),
          type: String(row.contype),
          columns: toStringArray(row.column_names),
          referenced_schema:
            row.referenced_schema === null
              ? null
              : String(row.referenced_schema),
          referenced_table:
            row.referenced_table === null ? null : String(row.referenced_table),
          referenced_columns: toStringArray(row.referenced_column_names),
          deferrable: row.condeferrable === true,
          deferred: row.condeferred === true,
          validated: row.convalidated === true,
          definition: String(row.definition),
        })),
      ),
    );

    const indexes = await client.query(
      `SELECT c.relname AS index_name,
              t.relname AS table_name,
              i.indisunique,
              i.indisprimary,
              am.amname AS method,
              pg_get_expr(i.indpred, i.indrelid) AS predicate,
              ARRAY(
                SELECT a.attname::text
                FROM generate_series(0, i.indnkeyatts - 1) AS p(pos)
                JOIN pg_attribute a
                  ON a.attrelid = i.indrelid AND a.attnum = i.indkey[p.pos]
                ORDER BY p.pos
              ) AS column_names
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_class t ON t.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_am am ON am.oid = c.relam
       WHERE n.nspname = 'identity' AND t.relname = ANY($1::text[])
       ORDER BY t.relname, c.relname`,
      [[...EXPECTED_0007_TABLES]],
    );
    result.reasons.push(
      ...evaluateIndexes(
        indexes.rows.map((row) => ({
          name: String(row.index_name),
          table: String(row.table_name),
          unique: row.indisunique === true,
          primary: row.indisprimary === true,
          method: String(row.method),
          columns: toStringArray(row.column_names),
          predicate: row.predicate === null ? null : String(row.predicate),
        })),
      ),
    );

    const sequence = await client.query(
      `SELECT s.relname AS sequence_name,
              t.relname AS table_name,
              a.attname AS column_name,
              d.deptype,
              a.attidentity,
              pg_get_serial_sequence('identity.review_case_events', 'event_id')
                AS serial_sequence
       FROM pg_class s
       JOIN pg_namespace sn ON sn.oid = s.relnamespace
       LEFT JOIN pg_depend d
         ON d.objid = s.oid
        AND d.classid = 'pg_class'::regclass
        AND d.refclassid = 'pg_class'::regclass
       LEFT JOIN pg_class t ON t.oid = d.refobjid
       LEFT JOIN pg_attribute a
         ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
       WHERE sn.nspname = 'identity'
         AND s.relname = 'review_case_events_event_id_seq'`,
    );
    result.reasons.push(
      ...evaluateSequence(
        sequence.rows.map((row) => ({
          sequence_name: String(row.sequence_name),
          table_name: row.table_name === null ? null : String(row.table_name),
          column_name: row.column_name === null ? null : String(row.column_name),
          deptype: row.deptype === null ? null : String(row.deptype),
          attidentity: row.attidentity === null ? null : String(row.attidentity),
          serial_sequence:
            row.serial_sequence === null ? null : String(row.serial_sequence),
        })),
      ),
    );

    const triggers = await client.query(
      `SELECT n.nspname AS table_schema,
              c.relname AS table_name,
              t.tgname,
              t.tgtype,
              t.tgenabled,
              p.proname AS function_name,
              pn.nspname AS function_schema
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid
       JOIN pg_namespace pn ON pn.oid = p.pronamespace
       WHERE c.relname = ANY($1::text[])
         AND NOT t.tgisinternal
         AND n.nspname = 'identity'`,
      [[...EXPECTED_0007_TABLES]],
    );
    result.reasons.push(
      ...evaluateTriggers(
        triggers.rows.map((row) => ({
          table_schema: String(row.table_schema),
          table_name: String(row.table_name),
          tgname: String(row.tgname),
          tgtype: Number(row.tgtype),
          enabled: String(row.tgenabled),
          function_schema: String(row.function_schema),
          function_name: String(row.function_name),
        })),
      ),
    );

    const rowCounts = await client.query(
      `SELECT 'review_case_state' AS table_name, count(*)::int AS row_count
         FROM identity.review_case_state
       UNION ALL
       SELECT 'review_case_events', count(*)::int
         FROM identity.review_case_events
       UNION ALL
       SELECT 'customer_resolutions', count(*)::int
         FROM identity.customer_resolutions
       UNION ALL
       SELECT 'review_open_case_sources', count(*)::int
         FROM identity.review_open_case_sources
       UNION ALL
       SELECT 'review_decision_residuals', count(*)::int
         FROM identity.review_decision_residuals`,
    );
    const countRows = rowCounts.rows.map((row) => ({
      table_name: String(row.table_name),
      rows: Number(row.row_count),
    }));
    const complete = EXPECTED_0007_TABLES.every((table) =>
      countRows.some((row) => row.table_name === table),
    );
    if (complete) {
      result.counts.projectionRows = countRows.reduce(
        (total, row) => total + row.rows,
        0,
      );
    }
    result.reasons.push(...evaluateRowCounts(countRows));

    const absentFunctions = [
      "identity.assert_idempotency_final()",
      "identity.assert_partial_for_org(text)",
      "identity.assert_open_case_guard_for_org(text)",
      "identity.assert_case_state_coverage()",
      "identity.assert_partial_confirmation()",
      "identity.assert_open_case_guard()",
    ];
    const functions = await client.query(
      "SELECT name, to_regprocedure(name) IS NOT NULL AS present FROM unnest($1::text[]) AS name",
      [absentFunctions],
    );
    const absentTriggers = [
      "review_cases_have_state",
      "review_case_state_consistency",
      "review_case_state_coverage",
      "review_partial_from_case_state",
      "review_guard_from_case_state",
      "review_decision_sources_open_reservation",
      "review_decision_cases_open_reservation",
      "review_cases_append_only",
      "review_case_sources_append_only",
      "review_case_sources_open",
    ];
    const triggerRows = await client.query(
      `SELECT t.tgname
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE t.tgname = ANY($1::text[])
         AND NOT t.tgisinternal
         AND n.nspname = 'identity'`,
      [absentTriggers],
    );
    const columnRows = await client.query(
      `SELECT count(*)::int AS n
       FROM information_schema.columns
       WHERE table_schema = 'identity'
         AND table_name = 'review_case_sources'
         AND column_name = 'entity_type'`,
    );
    const constraintRows = await client.query(
      `SELECT c.conname
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE c.conname = ANY($1::text[]) AND n.nspname = 'identity'`,
      [["review_case_sources_customer_source_fk"]],
    );
    result.reasons.push(
      ...evaluateAbsentArtifacts({
        functions: functions.rows.map((row) => ({
          name: String(row.name),
          present: row.present === true,
        })),
        triggers: triggerRows.rows.map((row) => String(row.tgname)),
        columnPresent: Number(columnRows.rows[0]?.n ?? 0) > 0,
        constraintPresent: constraintRows.rows.length > 0,
      }),
    );
  } catch (error) {
    result.reasons.push(databaseFailure("preflight", error).message);
  }

  try {
    await client.query("ROLLBACK");
  } catch (error) {
    result.reasons.push(databaseFailure("rollback", error).message);
  }

  result.status = result.reasons.length === 0 ? "VERIFIED" : "BLOCKED";
  return result;
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

export async function closeClientSafely(
  end: () => Promise<void>,
): Promise<VerifierError | null> {
  try {
    await end();
    return null;
  } catch (error) {
    return databaseFailure("close", error);
  }
}

export async function runVerification(
  client: { connect: () => Promise<void>; end: () => Promise<void> },
  work: () => Promise<VerificationResult>,
): Promise<VerificationResult> {
  let result: VerificationResult;
  let connected = false;

  try {
    await client.connect();
    connected = true;
    result = await work();
  } catch (error) {
    result = emptyResult();
    result.reasons.push(
      error instanceof VerifierError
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
  result: VerificationResult,
  confirmations: Confirmations,
): string {
  const lines = [
    "Migration 0007 post-application verification",
    `Operator-confirmed project: ${confirmations.project}`,
    `Operator-confirmed branch: ${confirmations.branch} (operator-confirmed; not independently verified by this script or PostgreSQL)`,
    `Expected database: ${result.database.expected}`,
    `Actual database: ${result.database.actual ?? "not established"}`,
    `Ledger recorded: ${result.ledger.recorded.join(", ") || "not established"}`,
    `Ledger checksum mismatches: ${result.ledger.checksumMismatches.join(", ") || "none"}`,
    `Expected tables: ${result.counts.tables}`,
    `Expected indexes: ${result.counts.indexes}`,
    `Expected triggers: ${result.counts.triggers}`,
    `Projection rows: ${result.counts.projectionRows ?? "unknown"}`,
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

function assertNormalFile(target: string): void {
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new VerifierError("NOT_A_FILE", "expected a normal file");
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const confirmations = parseConfirmationArgs(argv);

  if (!exists(ENV_FILE)) {
    throw new VerifierError("MISSING_PATH", "the environment file is missing");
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
    application_name: "learn-mcp-step-07-verify-0007",
  });
  client.on("error", (error) => {
    console.error(`[verifier] ${databaseFailure("connection", error).message}`);
  });

  const result = await runVerification(
    {
      connect: async () => {
        await client.connect();
      },
      end: async () => {
        await client.end();
      },
    },
    () =>
      verify(client as unknown as VerificationClient, {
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
      error instanceof VerifierError ? error.message : "verification failed",
    );
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) await runCli();
