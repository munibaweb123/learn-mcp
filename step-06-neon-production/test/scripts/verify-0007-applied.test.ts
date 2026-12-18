import { describe, expect, it, vi } from "vitest";
import {
  assertTargetDatabase,
  checkAstKey,
  closeClientSafely,
  databaseFailure,
  emptyResult,
  evaluateAbsentArtifacts,
  evaluateColumns,
  evaluateConstraints,
  evaluateIndexes,
  evaluateLedgerThrough0007,
  evaluateRowCounts,
  evaluateSequence,
  evaluateTriggers,
  EXPECTED_BRANCH,
  EXPECTED_DATABASE,
  EXPECTED_PROJECT,
  formatReport,
  parseCheckAst,
  parseConfirmationArgs,
  readTargetUrl,
  runVerification,
  verify,
  VerifierError,
  type ColumnDefinition,
  type ConstraintDefinition,
  type IndexDefinition,
  type MigrationRecord,
  type SequenceDefinition,
  type TriggerDefinition,
  type VerificationClient,
  type VerificationResult,
} from "../../scripts/verify-0007-applied.ts";

const SECRET_URL = `postgresql://user:url-secret@hidden-host.invalid:5432/${EXPECTED_DATABASE}?sslmode=require`;

function hex(value: number): string {
  return value.toString(16).padStart(64, "0");
}

const LOCAL_MIGRATIONS: MigrationRecord[] = [
  "0001_flat_sales.sql",
  "0002_flat_sales_1nf.sql",
  "0003_identity_sources.sql",
  "0004_fix_identity_source_check.sql",
  "0005_identity_review_core.sql",
  "0006_identity_review_decisions.sql",
  "0007_identity_review_projections.sql",
  "0008_identity_review_integrity.sql",
  "0009_identity_review_case_sources_trigger_fix.sql",
  "0010_identity_review_declarative_customer_source.sql",
  "0011_identity_review_case_sources_open_immediate.sql",
].map((filename, index) => ({ filename, checksum: hex(index + 1) }));

const APPLIED_0007 = LOCAL_MIGRATIONS.slice(0, 7);

function syntheticDatabaseError(): Error {
  return Object.assign(
    new Error(
      `connection to ${SECRET_URL} failed for user "url-secret" with password "url-secret"`,
    ),
    { name: "DatabaseError", code: "28P01" },
  );
}

function confirmationArgs(
  overrides: { project?: string; branch?: string; database?: string | null } = {},
): string[] {
  const args = [
    "--confirmed-project",
    overrides.project ?? EXPECTED_PROJECT,
    "--confirmed-branch",
    overrides.branch ?? EXPECTED_BRANCH,
  ];
  if (overrides.database !== null) {
    args.push("--confirmed-database", overrides.database ?? EXPECTED_DATABASE);
  }
  return args;
}

function col(
  table: string,
  position: number,
  column: string,
  data_type: string,
  nullable: boolean,
  def: string | null,
  identity: "ALWAYS" | "BY DEFAULT" | null = null,
): ColumnDefinition {
  return { table, column, position, data_type, nullable, default: def, identity };
}

/** Hand-written from Migration 0007, independently of the implementation. */
const INDEPENDENT_COLUMNS: ColumnDefinition[] = [
  col("review_case_state", 1, "org_id", "text", false, null),
  col("review_case_state", 2, "case_id", "bigint", false, null),
  col("review_case_state", 3, "status", "text", false, "'pending'::text"),
  col("review_case_state", 4, "effective_decision_id", "bigint", true, null),
  col("review_case_state", 5, "version", "integer", false, "0"),
  col("review_case_state", 6, "updated_at", "timestamp with time zone", false, "now()"),

  col("review_case_events", 1, "org_id", "text", false, null),
  col("review_case_events", 2, "event_id", "bigint", false, null, "ALWAYS"),
  col("review_case_events", 3, "case_id", "bigint", false, null),
  col("review_case_events", 4, "event_type", "text", false, null),
  col("review_case_events", 5, "actor_user_id", "text", false, null),
  col("review_case_events", 6, "note", "text", true, null),
  col("review_case_events", 7, "created_at", "timestamp with time zone", false, "now()"),

  col("customer_resolutions", 1, "org_id", "text", false, null),
  col("customer_resolutions", 2, "source_id", "bigint", false, null),
  col("customer_resolutions", 3, "customer_id", "bigint", false, null),
  col("customer_resolutions", 4, "entity_type", "text", false, "'customer'::text"),
  col("customer_resolutions", 5, "customer_status", "text", false, "'active'::text"),
  col("customer_resolutions", 6, "decision_id", "bigint", false, null),
  col("customer_resolutions", 7, "resolved_at", "timestamp with time zone", false, "now()"),

  col("review_open_case_sources", 1, "org_id", "text", false, null),
  col("review_open_case_sources", 2, "source_id", "bigint", false, null),
  col("review_open_case_sources", 3, "case_id", "bigint", false, null),
  col("review_open_case_sources", 4, "created_at", "timestamp with time zone", false, "now()"),

  col("review_decision_residuals", 1, "org_id", "text", false, null),
  col("review_decision_residuals", 2, "decision_id", "bigint", false, null),
  col("review_decision_residuals", 3, "source_id", "bigint", false, null),
  col("review_decision_residuals", 4, "child_case_id", "bigint", false, null),
];

function columnRows(): ColumnDefinition[] {
  return INDEPENDENT_COLUMNS.map((column) => ({ ...column }));
}

function pk(name: string, table: string, columns: string[]): ConstraintDefinition {
  return {
    name,
    schema: "identity",
    table,
    type: "p",
    columns,
    referenced_schema: null,
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
    validated: true,
    definition: `PRIMARY KEY (${columns.join(", ")})`,
  };
}

function fk(
  name: string,
  table: string,
  columns: string[],
  referencedTable: string,
  referencedColumns: string[],
  deferrable = false,
  deferred = false,
): ConstraintDefinition {
  return {
    name,
    schema: "identity",
    table,
    type: "f",
    columns,
    referenced_schema: "identity",
    referenced_table: referencedTable,
    referenced_columns: referencedColumns,
    deferrable,
    deferred,
    validated: true,
    definition: `FOREIGN KEY (${columns.join(", ")}) REFERENCES identity.${referencedTable} (${referencedColumns.join(", ")})`,
  };
}

function check(name: string, table: string, definition: string): ConstraintDefinition {
  return {
    name,
    schema: "identity",
    table,
    type: "c",
    columns: [],
    referenced_schema: null,
    referenced_table: null,
    referenced_columns: [],
    deferrable: false,
    deferred: false,
    validated: true,
    definition,
  };
}

/** Hand-written from Migration 0007, independently of the implementation. */
const INDEPENDENT_PK_FK: ConstraintDefinition[] = [
  pk("review_case_state_pkey", "review_case_state", ["org_id", "case_id"]),
  fk(
    "review_case_state_case_fk",
    "review_case_state",
    ["org_id", "case_id"],
    "review_cases",
    ["org_id", "case_id"],
  ),
  fk(
    "review_case_state_effective_fk",
    "review_case_state",
    ["org_id", "case_id", "effective_decision_id"],
    "review_decision_cases",
    ["org_id", "case_id", "decision_id"],
  ),
  pk("review_case_events_pkey", "review_case_events", ["org_id", "event_id"]),
  fk(
    "review_case_events_case_fk",
    "review_case_events",
    ["org_id", "case_id"],
    "review_cases",
    ["org_id", "case_id"],
  ),
  pk("customer_resolutions_pkey", "customer_resolutions", ["org_id", "source_id"]),
  fk(
    "customer_resolutions_source_fk",
    "customer_resolutions",
    ["org_id", "source_id", "entity_type"],
    "identity_sources",
    ["org_id", "source_id", "entity_type"],
  ),
  fk(
    "customer_resolutions_active_customer_fk",
    "customer_resolutions",
    ["org_id", "customer_id", "customer_status"],
    "customers",
    ["org_id", "customer_id", "status"],
    true,
    true,
  ),
  fk(
    "customer_resolutions_evidence_fk",
    "customer_resolutions",
    ["org_id", "decision_id", "source_id", "customer_id"],
    "review_decision_sources",
    ["org_id", "decision_id", "source_id", "target_customer_id"],
  ),
  pk("review_open_case_sources_pkey", "review_open_case_sources", [
    "org_id",
    "source_id",
  ]),
  fk(
    "review_open_case_sources_case_source_fk",
    "review_open_case_sources",
    ["org_id", "case_id", "source_id"],
    "review_case_sources",
    ["org_id", "case_id", "source_id"],
  ),
  pk("review_decision_residuals_pkey", "review_decision_residuals", [
    "org_id",
    "decision_id",
    "source_id",
  ]),
  fk(
    "review_decision_residuals_decision_fk",
    "review_decision_residuals",
    ["org_id", "decision_id"],
    "review_decisions",
    ["org_id", "decision_id"],
  ),
  fk(
    "review_decision_residuals_child_source_fk",
    "review_decision_residuals",
    ["org_id", "child_case_id", "source_id"],
    "review_case_sources",
    ["org_id", "case_id", "source_id"],
  ),
];

/** Hand-written pg_get_constraintdef-shaped CHECK definitions. */
const INDEPENDENT_CHECKS: ConstraintDefinition[] = [
  check(
    "review_case_state_status_check",
    "review_case_state",
    "CHECK ((status = ANY (ARRAY['pending'::text, 'in_review'::text, 'partially_resolved'::text, 'confirmed'::text, 'confirmed_distinct'::text, 'no_merge'::text, 'rejected'::text, 'corrected'::text])))",
  ),
  check(
    "review_case_state_version_check",
    "review_case_state",
    "CHECK ((version >= 0))",
  ),
  check(
    "review_case_state_effective_check",
    "review_case_state",
    "CHECK ((status = ANY (ARRAY['pending'::text, 'in_review'::text]) AND effective_decision_id IS NULL) OR (status <> ALL (ARRAY['pending'::text, 'in_review'::text]) AND effective_decision_id IS NOT NULL))",
  ),
  check(
    "review_case_events_type_check",
    "review_case_events",
    "CHECK ((event_type = ANY (ARRAY['claimed'::text, 'released'::text, 'deferred'::text, 'reopened'::text, 'noted'::text])))",
  ),
  check(
    "review_case_events_note_check",
    "review_case_events",
    "CHECK (((note IS NULL) OR (note ~ '[^[:space:]]'::text)))",
  ),
  check(
    "customer_resolutions_entity_type_check",
    "customer_resolutions",
    "CHECK ((entity_type = 'customer'::text))",
  ),
  check(
    "customer_resolutions_customer_status_check",
    "customer_resolutions",
    "CHECK ((customer_status = 'active'::text))",
  ),
];

function constraintRows(): ConstraintDefinition[] {
  return [...INDEPENDENT_PK_FK, ...INDEPENDENT_CHECKS].map((constraint) => ({
    ...constraint,
    columns: [...constraint.columns],
    referenced_columns: [...constraint.referenced_columns],
  }));
}

function idx(
  name: string,
  table: string,
  unique: boolean,
  primary: boolean,
  columns: string[],
  predicate: string | null = null,
): IndexDefinition {
  return { name, table, unique, primary, method: "btree", columns, predicate };
}

/** Hand-written from Migration 0007, independently of the implementation. */
const INDEPENDENT_INDEXES: IndexDefinition[] = [
  idx("review_case_state_pkey", "review_case_state", true, true, ["org_id", "case_id"]),
  idx(
    "review_case_state_open_idx",
    "review_case_state",
    false,
    false,
    ["org_id", "status"],
    "(status = ANY (ARRAY['pending'::text, 'in_review'::text]))",
  ),
  idx("review_case_events_pkey", "review_case_events", true, true, ["org_id", "event_id"]),
  idx("review_case_events_case_idx", "review_case_events", false, false, [
    "org_id",
    "case_id",
    "created_at",
  ]),
  idx("customer_resolutions_pkey", "customer_resolutions", true, true, ["org_id", "source_id"]),
  idx("customer_resolutions_customer_idx", "customer_resolutions", false, false, [
    "org_id",
    "customer_id",
  ]),
  idx("review_open_case_sources_pkey", "review_open_case_sources", true, true, [
    "org_id",
    "source_id",
  ]),
  idx("review_open_case_sources_case_idx", "review_open_case_sources", false, false, [
    "org_id",
    "case_id",
  ]),
  idx("review_decision_residuals_pkey", "review_decision_residuals", true, true, [
    "org_id",
    "decision_id",
    "source_id",
  ]),
  idx("review_decision_residuals_child_case_idx", "review_decision_residuals", false, false, [
    "org_id",
    "child_case_id",
  ]),
];

function indexRows(): IndexDefinition[] {
  return INDEPENDENT_INDEXES.map((index) => ({
    ...index,
    columns: [...index.columns],
  }));
}

function sequenceRows(): SequenceDefinition[] {
  return [
    {
      sequence_name: "review_case_events_event_id_seq",
      table_name: "review_case_events",
      column_name: "event_id",
      deptype: "i",
      attidentity: "a",
      serial_sequence: "identity.review_case_events_event_id_seq",
    },
  ];
}

function triggerRows(): TriggerDefinition[] {
  return [
    {
      table_schema: "identity",
      table_name: "review_case_events",
      tgname: "review_case_events_append_only",
      tgtype: 27,
      enabled: "O",
      function_schema: "identity",
      function_name: "review_history_append_only",
    },
    {
      table_schema: "identity",
      table_name: "review_decision_residuals",
      tgname: "review_decision_residuals_append_only",
      tgtype: 27,
      enabled: "O",
      function_schema: "identity",
      function_name: "review_history_append_only",
    },
  ];
}

function rowCountRows(): Array<{ table_name: string; rows: number }> {
  return [
    { table_name: "review_case_state", rows: 0 },
    { table_name: "review_case_events", rows: 0 },
    { table_name: "customer_resolutions", rows: 0 },
    { table_name: "review_open_case_sources", rows: 0 },
    { table_name: "review_decision_residuals", rows: 0 },
  ];
}

describe("target arguments", () => {
  it("accepts the expected project, branch and database", () => {
    expect(parseConfirmationArgs(confirmationArgs())).toEqual({
      project: EXPECTED_PROJECT,
      branch: EXPECTED_BRANCH,
      database: EXPECTED_DATABASE,
    });
  });

  it("requires all three confirmations", () => {
    expect(() => parseConfirmationArgs(confirmationArgs({ database: null }))).toThrow(
      /confirm the project, branch and database/,
    );
  });

  it("rejects a wrong project, branch or database", () => {
    expect(() =>
      parseConfirmationArgs(confirmationArgs({ project: "another-project" })),
    ).toThrow(/confirmed project does not match/);
    expect(() =>
      parseConfirmationArgs(confirmationArgs({ branch: "br-other-branch-1" })),
    ).toThrow(/confirmed branch does not match/);
    expect(() =>
      parseConfirmationArgs(confirmationArgs({ database: "other_db" })),
    ).toThrow(/confirmed database does not match/);
  });

  it("rejects an invalid branch shape", () => {
    for (const branch of ["not-a-branch", "br-", "BR-test", "br-test_1"]) {
      expect(() => parseConfirmationArgs(confirmationArgs({ branch }))).toThrow(
        /not a valid Neon branch ID/,
      );
    }
  });

  it("rejects unknown, duplicate and valueless flags", () => {
    expect(() => parseConfirmationArgs(["--unknown", "value"])).toThrow(
      /unknown flag/,
    );
    expect(() =>
      parseConfirmationArgs([...confirmationArgs(), "--confirmed-database", "again"]),
    ).toThrow(/duplicate/);
    expect(() =>
      parseConfirmationArgs([
        "--confirmed-project",
        EXPECTED_PROJECT,
        "--confirmed-branch",
        EXPECTED_BRANCH,
        "--confirmed-database",
      ]),
    ).toThrow(/missing value/);
  });
});

describe("strict environment parsing", () => {
  it("accepts one well-formed DATABASE_URL_TEST line", () => {
    expect(readTargetUrl(Buffer.from(`DATABASE_URL_TEST=${SECRET_URL}\n`))).toBe(
      SECRET_URL,
    );
  });

  it("rejects missing and duplicate values", () => {
    expect(() => readTargetUrl(Buffer.from("OTHER=value\n"))).toThrow(
      /DATABASE_URL_TEST is missing/,
    );
    expect(() =>
      readTargetUrl(
        Buffer.from("DATABASE_URL_TEST=first\nDATABASE_URL_TEST=second\n"),
      ),
    ).toThrow(/duplicates DATABASE_URL_TEST/);
  });

  it("rejects unexpected DATABASE_URL variables", () => {
    expect(() =>
      readTargetUrl(Buffer.from("DATABASE_URL=secret-value\n")),
    ).toThrow(/unexpected database target/);
  });

  it("never echoes a value in an error", () => {
    let caught: unknown;
    try {
      readTargetUrl(Buffer.from(`DATABASE_URL_TEST=${SECRET_URL}#bad\n`));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(VerifierError);
    const message = (caught as Error).message;
    for (const forbidden of [
      "postgresql://",
      "url-secret",
      "hidden-host",
      EXPECTED_DATABASE,
    ]) {
      expect(message).not.toContain(forbidden);
    }
  });
});

describe("target database identity", () => {
  it("accepts a matching database name", () => {
    expect(() =>
      assertTargetDatabase(EXPECTED_DATABASE, SECRET_URL),
    ).not.toThrow();
  });

  it("rejects a mismatch without leaking URL details", () => {
    let caught: unknown;
    try {
      assertTargetDatabase("other_db", SECRET_URL);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(VerifierError);
    const message = (caught as Error).message;
    for (const forbidden of [
      "postgresql://",
      "url-secret",
      "hidden-host",
      EXPECTED_DATABASE,
      "other_db",
    ]) {
      expect(message).not.toContain(forbidden);
    }
  });

  it("rejects malformed URLs", () => {
    expect(() => assertTargetDatabase(EXPECTED_DATABASE, "not a url")).toThrow(
      /not valid/,
    );
  });
});

describe("ledger verification", () => {
  it("accepts exactly 0001-0007 with matching checksums", () => {
    const result = evaluateLedgerThrough0007(LOCAL_MIGRATIONS, APPLIED_0007);
    expect(result.reasons).toEqual([]);
    expect(result.checksumMismatches).toEqual([]);
    expect(result.recorded).toHaveLength(7);
  });

  it("rejects a missing migration", () => {
    const result = evaluateLedgerThrough0007(
      LOCAL_MIGRATIONS,
      APPLIED_0007.slice(0, 6),
    );
    expect(result.reasons.join(" ")).toMatch(/exactly 0001-0007/);
  });

  it("rejects migration 0008 or later", () => {
    const result = evaluateLedgerThrough0007(LOCAL_MIGRATIONS, [
      ...APPLIED_0007,
      LOCAL_MIGRATIONS[7] as MigrationRecord,
    ]);
    expect(result.reasons).toContain("the database has a migration after 0007");
  });

  it("reports a checksum mismatch", () => {
    const changed = APPLIED_0007.map((migration, index) =>
      index === 6 ? { ...migration, checksum: "f".repeat(64) } : migration,
    );
    const result = evaluateLedgerThrough0007(LOCAL_MIGRATIONS, changed);
    expect(result.checksumMismatches).toEqual([
      "0007_identity_review_projections.sql",
    ]);
  });
});

describe("column verification", () => {
  it("accepts the exact expected columns", () => {
    expect(evaluateColumns(columnRows())).toEqual([]);
    expect(columnRows()).toHaveLength(28);
  });

  it("rejects a wrong type, nullability, default or identity", () => {
    const rows = columnRows();
    rows[0] = { ...rows[0]!, data_type: "integer" };
    rows[1] = { ...rows[1]!, nullable: true };
    rows[2] = { ...rows[2]!, default: null };
    const event = rows.findIndex((row) => row.column === "event_id");
    rows[event] = { ...rows[event]!, identity: null };

    const reasons = evaluateColumns(rows);
    expect(reasons.join(" ")).toContain("wrong type for column review_case_state.org_id");
    expect(reasons.join(" ")).toContain("wrong nullability for column review_case_state.case_id");
    expect(reasons.join(" ")).toContain("wrong default for column review_case_state.status");
    expect(reasons.join(" ")).toContain("wrong identity for column review_case_events.event_id");
  });

  it("rejects a missing or unexpected column", () => {
    const rows = columnRows().filter(
      (row) => !(row.table === "review_case_events" && row.column === "note"),
    );
    rows.push({
      table: "review_case_state",
      column: "unexpected",
      position: 7,
      data_type: "text",
      nullable: true,
      default: null,
      identity: null,
    });

    const reasons = evaluateColumns(rows);
    expect(reasons).toContain("missing column: review_case_events.note");
    expect(reasons).toContain("unexpected column: review_case_state.unexpected");
  });

  it("rejects a reordered column", () => {
    const rows = columnRows();
    rows[0] = { ...rows[0]!, position: 2 };

    expect(evaluateColumns(rows).join(" ")).toContain(
      "wrong position for column review_case_state.org_id",
    );
  });
});

describe("constraint verification", () => {
  it("accepts the fourteen PK/FK constraints and seven checks", () => {
    const reasons = evaluateConstraints(constraintRows());
    expect(reasons).toEqual([]);
    expect(INDEPENDENT_PK_FK).toHaveLength(14);
    expect(INDEPENDENT_CHECKS).toHaveLength(7);
  });

  it("rejects a wrong FK column or referenced column", () => {
    const rows = constraintRows();
    const firstFk = rows.findIndex((row) => row.name === "review_case_state_case_fk");
    rows[firstFk] = { ...rows[firstFk]!, columns: ["org_id"] };
    const secondFk = rows.findIndex(
      (row) => row.name === "review_decision_residuals_child_source_fk",
    );
    rows[secondFk] = { ...rows[secondFk]!, referenced_columns: ["org_id", "source_id"] };

    const reasons = evaluateConstraints(rows);
    expect(reasons.join(" ")).toContain("wrong columns for constraint review_case_state_case_fk");
    expect(reasons.join(" ")).toContain(
      "wrong referenced columns for constraint review_decision_residuals_child_source_fk",
    );
  });

  it("rejects wrong deferrability on the active-customer FK", () => {
    const rows = constraintRows();
    const index = rows.findIndex(
      (row) => row.name === "customer_resolutions_active_customer_fk",
    );
    rows[index] = { ...rows[index]!, deferrable: false, deferred: false };
    expect(evaluateConstraints(rows).join(" ")).toContain(
      "wrong deferrability for constraint customer_resolutions_active_customer_fk",
    );
  });

  it("rejects a missing or duplicated constraint", () => {
    const missing = constraintRows().filter(
      (row) => row.name !== "review_case_state_pkey",
    );
    expect(evaluateConstraints(missing)).toContain(
      "missing constraint: review_case_state_pkey",
    );

    const duplicated = constraintRows();
    duplicated.push({ ...duplicated[0]! });
    expect(evaluateConstraints(duplicated).join(" ")).toContain(
      "duplicate or ambiguous constraint",
    );
  });

  it("rejects a check with a wrong table or a changed expression", () => {
    const rows = constraintRows();
    const index = rows.findIndex((row) => row.name === "review_case_state_status_check");
    rows[index] = {
      ...rows[index]!,
      table: "review_case_events",
      definition: "CHECK ((status = 'pending'))",
    };

    const reasons = evaluateConstraints(rows);
    expect(reasons.join(" ")).toContain("wrong table for check review_case_state_status_check");
    expect(reasons.join(" ")).toContain(
      "check review_case_state_status_check does not match the expected expression",
    );
  });

  it("rejects a check with an additional condition", () => {
    const rows = constraintRows();
    const index = rows.findIndex((row) => row.name === "review_case_state_status_check");
    const definition = rows[index]!.definition;
    rows[index] = {
      ...rows[index]!,
      definition: `${definition.slice(0, -1)} OR (status = 'superseded'::text))`,
    };

    const reasons = evaluateConstraints(rows);
    expect(reasons.join(" ")).toContain(
      "check review_case_state_status_check does not match the expected expression",
    );
  });

  it("rejects ANY changed to ALL", () => {
    const rows = constraintRows();
    const index = rows.findIndex((row) => row.name === "review_case_state_status_check");
    rows[index] = {
      ...rows[index]!,
      definition: rows[index]!.definition.replace("= ANY", "= ALL"),
    };

    expect(evaluateConstraints(rows).join(" ")).toContain(
      "check review_case_state_status_check does not match the expected expression",
    );
  });

  it("rejects ALL changed to ANY", () => {
    const rows = constraintRows();
    const index = rows.findIndex((row) => row.name === "review_case_state_effective_check");
    rows[index] = {
      ...rows[index]!,
      definition: rows[index]!.definition.replace("<> ALL", "<> ANY"),
    };

    expect(evaluateConstraints(rows).join(" ")).toContain(
      "check review_case_state_effective_check does not match the expected expression",
    );
  });

  it("rejects swapped IS NULL and IS NOT NULL branches", () => {
    const rows = constraintRows();
    const index = rows.findIndex((row) => row.name === "review_case_state_effective_check");
    const swapped = rows[index]!
      .definition
      .replace("effective_decision_id IS NULL", "effective_decision_id IS SWAPPED")
      .replace("effective_decision_id IS NOT NULL", "effective_decision_id IS NULL")
      .replace("effective_decision_id IS SWAPPED", "effective_decision_id IS NOT NULL");
    rows[index] = { ...rows[index]!, definition: swapped };

    expect(evaluateConstraints(rows).join(" ")).toContain(
      "check review_case_state_effective_check does not match the expected expression",
    );
  });
  it("rejects a case-changed literal", () => {
    const rows = constraintRows();
    const index = rows.findIndex((row) => row.name === "review_case_state_status_check");
    rows[index] = {
      ...rows[index]!,
      definition: rows[index]!.definition.replace("'pending'", "'Pending'"),
    };

    expect(evaluateConstraints(rows).join(" ")).toContain(
      "check review_case_state_status_check does not match the expected expression",
    );
  });

  it("rejects a changed comparison operator", () => {
    const rows = constraintRows();
    const index = rows.findIndex((row) => row.name === "review_case_state_version_check");
    rows[index] = {
      ...rows[index]!,
      definition: rows[index]!.definition.replace(">=", ">"),
    };

    expect(evaluateConstraints(rows).join(" ")).toContain(
      "check review_case_state_version_check does not match the expected expression",
    );
  });
});

describe("CHECK AST parsing", () => {
  it("treats IN and = ANY as the same predicate, and NOT IN and <> ALL as the same", () => {
    expect(checkAstKey(parseCheckAst("status IN ('a'::text)"))).toBe(
      checkAstKey(parseCheckAst("status = ANY (ARRAY['a'::text])")),
    );
    expect(checkAstKey(parseCheckAst("status NOT IN ('a'::text)"))).toBe(
      checkAstKey(parseCheckAst("status <> ALL (ARRAY['a'::text])")),
    );
  });

  it("distinguishes ANY from ALL", () => {
    expect(checkAstKey(parseCheckAst("status = ANY (ARRAY['a'])"))).not.toBe(
      checkAstKey(parseCheckAst("status = ALL (ARRAY['a'])")),
    );
  });

  it("preserves AND/OR grouping", () => {
    const grouped = parseCheckAst(
      "((status = 'a') AND (note IS NULL)) OR (version >= 0)",
    );
    const regrouped = parseCheckAst(
      "(status = 'a') AND ((note IS NULL) OR (version >= 0))",
    );

    expect(checkAstKey(grouped)).not.toBe(checkAstKey(regrouped));
  });

  it("preserves NOT position", () => {
    expect(
      checkAstKey(parseCheckAst("NOT ((status = 'a') AND (note IS NULL))")),
    ).not.toBe(
      checkAstKey(parseCheckAst("(NOT (status = 'a')) AND (note IS NULL)")),
    );
  });

  it("preserves comparison operand association", () => {
    expect(checkAstKey(parseCheckAst("status = note"))).not.toBe(
      checkAstKey(parseCheckAst("note = status")),
    );
  });

  it("normalizes associative AND/OR and sorts commutative children", () => {
    expect(
      checkAstKey(
        parseCheckAst("(status = 'a' AND note IS NULL) AND version >= 0"),
      ),
    ).toBe(
      checkAstKey(
        parseCheckAst("version >= 0 AND (note IS NULL AND status = 'a')"),
      ),
    );
    expect(
      checkAstKey(
        parseCheckAst("(status = 'a' AND note IS NULL) OR version >= 0"),
      ),
    ).toBe(
      checkAstKey(
        parseCheckAst("version >= 0 OR (note IS NULL AND status = 'a')"),
      ),
    );
  });

  it("does not treat regrouping as commutative", () => {
    expect(
      checkAstKey(
        parseCheckAst("(status = 'a' AND note IS NULL) OR version >= 0"),
      ),
    ).not.toBe(
      checkAstKey(
        parseCheckAst("status = 'a' AND (note IS NULL OR version >= 0)"),
      ),
    );
  });

  it("rejects unknown columns, unsupported syntax and trailing tokens", () => {
    expect(() => parseCheckAst("bogus_column = 'a'")).toThrow(/check expression/);
    expect(() => parseCheckAst("status LIKE 'a'")).toThrow(/check expression/);
    expect(() => parseCheckAst("status = 'a')")).toThrow(/trailing tokens/);
    expect(() => parseCheckAst("status = 'a' AND")).toThrow(/check expression/);
    expect(() => parseCheckAst("status = -1")).toThrow(
      /unsupported check expression/,
    );
  });

  it("preserves string literal case", () => {
    expect(checkAstKey(parseCheckAst("status = 'Pending'"))).not.toBe(
      checkAstKey(parseCheckAst("status = 'pending'")),
    );
  });

  it("preserves cast type and which operand is cast", () => {
    expect(checkAstKey(parseCheckAst("status::text = 'pending'"))).not.toBe(
      checkAstKey(parseCheckAst("status::varchar = 'pending'")),
    );
    expect(checkAstKey(parseCheckAst("status = 'pending'::text"))).not.toBe(
      checkAstKey(parseCheckAst("status::text = 'pending'")),
    );
  });

  it("preserves array cast type and dimensions", () => {
    const text = parseCheckAst("status = ANY (ARRAY['a'::text]::text[])");
    const varchar = parseCheckAst("status = ANY (ARRAY['a'::text]::varchar[])");
    const twoDimensional = parseCheckAst(
      "status = ANY (ARRAY['a'::text]::text[][])",
    );

    expect(checkAstKey(text)).not.toBe(checkAstKey(varchar));
    expect(checkAstKey(text)).not.toBe(checkAstKey(twoDimensional));
  });

  it("rejects malformed casts", () => {
    for (const expression of [
      "status = 'pending'::",
      "status = 'pending'::[]",
      "status = 'pending'::text[",
      "status = 'pending'::text[3]",
      "status = 'pending'::mystery",
      "status = ANY (ARRAY['a'::text]::text[)",
    ]) {
      expect(() => parseCheckAst(expression)).toThrow(/check expression/);
    }
  });

  it("distinguishes a changed comparison operator", () => {
    expect(checkAstKey(parseCheckAst("version >= 0"))).not.toBe(
      checkAstKey(parseCheckAst("version > 0")),
    );
  });

  it("decodes escaped quotes in literals", () => {
    const key = checkAstKey(parseCheckAst("status = 'it''s'"));
    expect(key).toContain("literal:it's");
    expect(key).not.toBe(checkAstKey(parseCheckAst("status = 'its'")));
  });

  it("supports multi-word cast types", () => {
    const varying = checkAstKey(parseCheckAst("status = 'a'::character varying"));
    const timestamp = checkAstKey(
      parseCheckAst("created_at = '2026-01-01'::timestamp with time zone"),
    );

    expect(varying).toContain("::character varying");
    expect(timestamp).toContain("::timestamp with time zone");
  });

  it("supports pg_catalog-qualified casts", () => {
    expect(checkAstKey(parseCheckAst("status = 'a'::pg_catalog.text"))).toBe(
      checkAstKey(parseCheckAst("status = 'a'::text")),
    );
  });

  it("rejects invalid combinations of known type words", () => {
    expect(() => parseCheckAst("status = 'a'::text with time zone")).toThrow(
      /unsupported cast type/,
    );
    expect(() => parseCheckAst("status = 'a'::timestamp zone")).toThrow(
      /unsupported cast type/,
    );
  });

  it("stops a multi-word cast before the following expression", () => {
    expect(
      checkAstKey(
        parseCheckAst("status = 'a'::character varying AND version >= 0"),
      ),
    ).toBe(
      checkAstKey(
        parseCheckAst("version >= 0 AND status = 'a'::character varying"),
      ),
    );
  });

  it("supports an array cast on ALL", () => {
    const text = parseCheckAst("status <> ALL (ARRAY['a'::text]::text[])");
    const varchar = parseCheckAst("status <> ALL (ARRAY['a'::text]::varchar[])");

    expect(checkAstKey(text)).toContain("quantified(<>,ALL");
    expect(checkAstKey(text)).toContain("::text[]");
    expect(checkAstKey(text)).not.toBe(checkAstKey(varchar));
  });

  it("preserves casts through AND/OR canonicalization", () => {
    expect(
      checkAstKey(
        parseCheckAst("(status = 'a'::text AND version >= 0) OR note IS NULL"),
      ),
    ).not.toBe(
      checkAstKey(
        parseCheckAst("(status = 'a'::varchar AND version >= 0) OR note IS NULL"),
      ),
    );
  });

  it("stops a multi-word cast before OR", () => {
    const key = checkAstKey(
      parseCheckAst("status::character varying = 'a'::text OR version >= 0"),
    );

    expect(key).toBe(
      "or(compare(=,column:status::character varying,literal:a::text),compare(>=,column:version,number:0))",
    );
    expect(key).toMatch(/^or\(/);
    expect(key).toBe(
      checkAstKey(
        parseCheckAst("version >= 0 OR status::character varying = 'a'::text"),
      ),
    );
  });

  it("stops a multi-word cast before IS", () => {
    const key = checkAstKey(parseCheckAst("status::character varying IS NULL"));

    expect(key).toContain("isNull(column:status::character varying,false)");
  });

  it("stops a multi-word cast before IS NOT NULL", () => {
    expect(
      checkAstKey(parseCheckAst("status::character varying IS NOT NULL")),
    ).toBe("isNull(column:status::character varying,true)");
  });

  it("stops the most ambiguous multi-word cast before IS NULL", () => {
    expect(
      checkAstKey(parseCheckAst("created_at::timestamp with time zone IS NULL")),
    ).toBe("isNull(column:created_at::timestamp with time zone,false)");
  });

  it("stops a multi-word cast before IN", () => {
    expect(
      checkAstKey(parseCheckAst("status::character varying IN ('a'::text)")),
    ).toBe(
      "quantified(=,ANY,column:status::character varying,[literal:a::text],none)",
    );
  });

  it("stops a multi-word cast before a comparison operator", () => {
    const key = checkAstKey(
      parseCheckAst("status::character varying = 'a'::text"),
    );

    expect(key).toContain("compare(=,column:status::character varying");
  });

  it("supports timestamp without time zone", () => {
    const without = checkAstKey(
      parseCheckAst("created_at = '2026-01-01'::timestamp without time zone"),
    );
    const withZone = checkAstKey(
      parseCheckAst("created_at = '2026-01-01'::timestamp with time zone"),
    );

    expect(without).toContain("::timestamp without time zone");
    expect(without).not.toBe(withZone);
  });

  it("supports pg_catalog-qualified multi-word casts", () => {
    expect(
      checkAstKey(parseCheckAst("status = 'a'::pg_catalog.character varying")),
    ).toBe(checkAstKey(parseCheckAst("status = 'a'::character varying")));
  });

  it("rejects an incomplete later array dimension", () => {
    expect(() => parseCheckAst("status = 'a'::text[][")).toThrow(
      /check expression/,
    );
  });

  it("preserves the order of multiple casts on one operand", () => {
    const textThenVarchar = parseCheckAst("status::text::varchar = 'a'");
    const varcharThenText = parseCheckAst("status::varchar::text = 'a'");

    expect(checkAstKey(textThenVarchar)).toContain(
      "column:status::text::varchar",
    );
    expect(checkAstKey(varcharThenText)).toContain(
      "column:status::varchar::text",
    );
    expect(checkAstKey(textThenVarchar)).not.toBe(
      checkAstKey(varcharThenText),
    );
  });

  it("preserves a cast on a numeric operand", () => {
    const cast = parseCheckAst("version::integer >= 0");
    const plain = parseCheckAst("version >= 0");

    expect(checkAstKey(cast)).toContain("column:version::integer");
    expect(checkAstKey(cast)).not.toBe(checkAstKey(plain));
  });
});

describe("index verification", () => {
  it("accepts the ten expected indexes", () => {
    expect(evaluateIndexes(indexRows())).toEqual([]);
    expect(indexRows()).toHaveLength(10);
  });

  it("rejects a wrong column, predicate or unexpected index", () => {
    const rows = indexRows();
    rows[0] = { ...rows[0]!, columns: ["case_id", "org_id"] };
    const partial = rows.findIndex((row) => row.name === "review_case_state_open_idx");
    rows[partial] = { ...rows[partial]!, predicate: "status = 'pending'" };
    rows.push({
      name: "unexpected_idx",
      table: "review_case_state",
      unique: false,
      primary: false,
      method: "btree",
      columns: ["org_id"],
      predicate: null,
    });

    const reasons = evaluateIndexes(rows);
    expect(reasons.join(" ")).toContain("wrong columns for index review_case_state_pkey");
    expect(reasons.join(" ")).toContain(
      "index review_case_state_open_idx predicate is missing in_review",
    );
    expect(reasons).toContain("unexpected index: unexpected_idx");
  });

  it("rejects a missing index", () => {
    const rows = indexRows().filter(
      (row) => row.name !== "review_decision_residuals_child_case_idx",
    );
    expect(evaluateIndexes(rows)).toContain(
      "missing index: review_decision_residuals_child_case_idx",
    );
  });
});

describe("identity sequence verification", () => {
  it("accepts the expected ownership", () => {
    expect(evaluateSequence(sequenceRows())).toEqual([]);
  });

  it("rejects wrong ownership, dependency and identity generation", () => {
    const rows = sequenceRows();
    rows[0] = {
      ...rows[0]!,
      table_name: "review_cases",
      column_name: "case_id",
      deptype: "a",
      attidentity: "d",
      serial_sequence: null,
    };

    const reasons = evaluateSequence(rows);
    expect(reasons.join(" ")).toContain("not owned by review_case_events");
    expect(reasons.join(" ")).toContain("not an internal dependency");
    expect(reasons.join(" ")).toContain("not GENERATED ALWAYS AS IDENTITY");
    expect(reasons.join(" ")).toContain("pg_get_serial_sequence does not resolve");
  });

  it("accepts an unqualified serial sequence name", () => {
    const rows = sequenceRows();
    rows[0] = { ...rows[0]!, serial_sequence: "review_case_events_event_id_seq" };

    expect(evaluateSequence(rows)).toEqual([]);
  });

  it("rejects a missing sequence row", () => {
    expect(evaluateSequence([])).toContain(
      "the identity sequence ownership is missing or ambiguous",
    );
  });
});

describe("trigger verification", () => {
  it("accepts the two expected append-only triggers", () => {
    expect(evaluateTriggers(triggerRows())).toEqual([]);
  });

  it("rejects a wrong function, timing or association", () => {
    const rows = triggerRows();
    rows[0] = { ...rows[0]!, function_name: "other_function", tgtype: 7 };
    rows[1] = { ...rows[1]!, table_schema: "public" };

    const reasons = evaluateTriggers(rows);
    expect(reasons.join(" ")).toContain(
      "wrong timing or events for trigger review_case_events_append_only",
    );
    expect(reasons.join(" ")).toContain(
      "wrong function for trigger review_case_events_append_only",
    );
    expect(reasons.join(" ")).toContain("unexpected trigger association: public.");
  });

  it("rejects an unexpected trigger on a 0007 table", () => {
    const rows = [
      ...triggerRows(),
      {
        ...triggerRows()[0]!,
        table_name: "review_case_state",
        tgname: "review_case_state_consistency",
      },
    ];

    expect(evaluateTriggers(rows).join(" ")).toContain(
      "unexpected trigger association: identity.review_case_state.review_case_state_consistency",
    );
  });
});

describe("row count verification", () => {
  it("accepts empty projection tables and rejects any row", () => {
    expect(evaluateRowCounts(rowCountRows())).toEqual([]);

    const rows = rowCountRows();
    rows[0] = { ...rows[0]!, rows: 3 };
    expect(evaluateRowCounts(rows)).toContain(
      "projection table is not empty: identity.review_case_state",
    );
  });

  it("rejects a missing count", () => {
    expect(evaluateRowCounts([])).toHaveLength(5);
  });
});

describe("post-0007 artifact absence", () => {
  it("accepts a clean 0007 database", () => {
    expect(
      evaluateAbsentArtifacts({
        functions: [{ name: "identity.assert_idempotency_final()", present: false }],
        triggers: [],
        columnPresent: false,
        constraintPresent: false,
      }),
    ).toEqual([]);
  });

  it("rejects 0008, 0010 and 0011 artifacts", () => {
    const reasons = evaluateAbsentArtifacts({
      functions: [{ name: "identity.assert_idempotency_final()", present: true }],
      triggers: ["review_case_sources_open"],
      columnPresent: true,
      constraintPresent: true,
    });

    expect(reasons.join(" ")).toContain("unexpected post-0007 function");
    expect(reasons.join(" ")).toContain("unexpected post-0007 trigger");
    expect(reasons.join(" ")).toContain("unexpected post-0007 column");
    expect(reasons.join(" ")).toContain("unexpected post-0007 constraint");
  });
});

describe("database failure sanitization", () => {
  it("keeps only the error name and SQLSTATE", () => {
    const failure = databaseFailure("preflight", syntheticDatabaseError());
    expect(failure).toBeInstanceOf(VerifierError);
    expect(failure.message).toBe("database preflight failed (DatabaseError 28P01)");
  });

  it("never includes host, user, database or password details", () => {
    const message = databaseFailure("connection", syntheticDatabaseError()).message;
    for (const forbidden of [
      "postgresql://",
      "url-secret",
      "hidden-host",
      EXPECTED_DATABASE,
      "password",
    ]) {
      expect(message).not.toContain(forbidden);
    }
  });
});

type FakeOverrides = {
  database?: string;
  ledger?: MigrationRecord[];
  columns?: ColumnDefinition[];
  constraints?: ConstraintDefinition[];
  indexes?: IndexDefinition[];
  sequence?: SequenceDefinition[];
  triggers?: TriggerDefinition[];
  rowCounts?: Array<{ table_name: string; rows: number }>;
  presentFunctions?: string[];
  absentTriggers?: string[];
  absentColumn?: boolean;
  absentConstraint?: boolean;
  failOn?: { text: string; error: unknown };
};

function fakeVerificationClient(overrides: FakeOverrides = {}): {
  client: VerificationClient;
  calls: Array<{ text: string; values?: unknown[] }>;
} {
  const calls: Array<{ text: string; values?: unknown[] }> = [];
  const query = vi.fn(async (text: string, values?: unknown[]) => {
    calls.push({ text, values });
    const injected = overrides.failOn;
    if (injected && text.includes(injected.text)) throw injected.error;
    if (text === "BEGIN READ ONLY" || text === "ROLLBACK") return { rows: [] };
    if (text.includes("current_database")) {
      return { rows: [{ database: overrides.database ?? EXPECTED_DATABASE }] };
    }
    if (text.includes("schema_migrations")) {
      return { rows: overrides.ledger ?? APPLIED_0007 };
    }
    if (text.includes("information_schema.columns")) {
      if (text.includes("entity_type")) {
        return { rows: [{ n: overrides.absentColumn ? 1 : 0 }] };
      }
      return {
        rows: (overrides.columns ?? columnRows()).map((column) => ({
          table_name: column.table,
          column_name: column.column,
          ordinal_position: column.position,
          data_type: column.data_type,
          is_nullable: column.nullable ? "YES" : "NO",
          column_default: column.default,
          is_identity: column.identity === null ? "NO" : "YES",
          identity_generation: column.identity,
        })),
      };
    }
    if (text.includes("pg_constraint")) {
      if (text.includes("pg_get_constraintdef")) {
        return {
          rows: (overrides.constraints ?? constraintRows()).map((constraint) => ({
            conname: constraint.name,
            table_schema: constraint.schema,
            table_name: constraint.table,
            contype: constraint.type,
            column_names: constraint.columns,
            referenced_schema: constraint.referenced_schema,
            referenced_table: constraint.referenced_table,
            referenced_column_names: constraint.referenced_columns,
            condeferrable: constraint.deferrable,
            condeferred: constraint.deferred,
            convalidated: constraint.validated,
            definition: constraint.definition,
          })),
        };
      }
      return {
        rows: overrides.absentConstraint
          ? [{ conname: "review_case_sources_customer_source_fk" }]
          : [],
      };
    }
    if (text.includes("pg_index")) {
      return {
        rows: (overrides.indexes ?? indexRows()).map((index) => ({
          index_name: index.name,
          table_name: index.table,
          indisunique: index.unique,
          indisprimary: index.primary,
          method: index.method,
          predicate: index.predicate,
          column_names: index.columns,
        })),
      };
    }
    if (text.includes("pg_depend")) {
      return { rows: overrides.sequence ?? sequenceRows() };
    }
    if (text.includes("pg_trigger")) {
      if (text.includes("tgtype")) {
        return {
          rows: (overrides.triggers ?? triggerRows()).map((trigger) => ({
            table_schema: trigger.table_schema,
            table_name: trigger.table_name,
            tgname: trigger.tgname,
            tgtype: trigger.tgtype,
            tgenabled: trigger.enabled,
            function_name: trigger.function_name,
            function_schema: trigger.function_schema,
          })),
        };
      }
      return {
        rows: (overrides.absentTriggers ?? []).map((tgname) => ({ tgname })),
      };
    }
    if (text.includes("count(*)::int")) {
      return {
        rows: (overrides.rowCounts ?? rowCountRows()).map((row) => ({
          table_name: row.table_name,
          row_count: row.rows,
        })),
      };
    }
    if (text.includes("to_regprocedure")) {
      const requested = Array.isArray(values?.[0])
        ? (values[0] as string[])
        : [];
      return {
        rows: requested.map((name) => ({
          name,
          present: (overrides.presentFunctions ?? []).includes(name),
        })),
      };
    }
    throw new Error(`unexpected query: ${text}`);
  });

  return { client: { query }, calls };
}

describe("read-only verification execution", () => {
  it("returns VERIFIED and issues only read-only SQL", async () => {
    const { client, calls } = fakeVerificationClient();

    const result = await verify(client, {
      database: EXPECTED_DATABASE,
      localMigrations: LOCAL_MIGRATIONS,
    });

    expect(result.status).toBe("VERIFIED");
    expect(result.reasons).toEqual([]);
    expect(result.database.actual).toBe(EXPECTED_DATABASE);
    expect(result.counts.projectionRows).toBe(0);
    expect(calls[0]?.text).toBe("BEGIN READ ONLY");
    expect(calls[calls.length - 1]?.text).toBe("ROLLBACK");
    for (const call of calls) {
      expect(call.text).toMatch(/^(BEGIN READ ONLY|ROLLBACK|SELECT)\b/i);
      expect(call.text).not.toContain("pg_advisory_lock");
    }
  });

  it("blocks on a database mismatch", async () => {
    const { client } = fakeVerificationClient({ database: "other_db" });
    const result = await verify(client, {
      database: EXPECTED_DATABASE,
      localMigrations: LOCAL_MIGRATIONS,
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain("does not match the live database");
  });

  it("blocks when a later migration is recorded", async () => {
    const { client } = fakeVerificationClient({
      ledger: [...APPLIED_0007, LOCAL_MIGRATIONS[7] as MigrationRecord],
    });
    const result = await verify(client, {
      database: EXPECTED_DATABASE,
      localMigrations: LOCAL_MIGRATIONS,
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain("after 0007");
  });

  it("blocks on a missing 0007 table", async () => {
    const { client } = fakeVerificationClient({
      columns: columnRows().filter(
        (column) =>
          !(column.table === "review_case_state" && column.column === "status"),
      ),
    });
    const result = await verify(client, {
      database: EXPECTED_DATABASE,
      localMigrations: LOCAL_MIGRATIONS,
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain(
      "missing column: review_case_state.status",
    );
  });

  it("blocks when a post-0007 artifact exists", async () => {
    const { client } = fakeVerificationClient({
      absentTriggers: ["review_case_sources_open"],
    });
    const result = await verify(client, {
      database: EXPECTED_DATABASE,
      localMigrations: LOCAL_MIGRATIONS,
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain("unexpected post-0007 trigger");
  });

  it("blocks an unexpected trigger on a 0007 table", async () => {
    const { client } = fakeVerificationClient({
      triggers: [
        ...triggerRows(),
        {
          ...triggerRows()[0]!,
          table_name: "review_case_state",
          tgname: "review_case_state_consistency",
        },
      ],
    });
    const result = await verify(client, {
      database: EXPECTED_DATABASE,
      localMigrations: LOCAL_MIGRATIONS,
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain("unexpected trigger association");
  });

  it("blocks safely when BEGIN READ ONLY fails", async () => {
    const { client, calls } = fakeVerificationClient({
      failOn: { text: "BEGIN READ ONLY", error: syntheticDatabaseError() },
    });
    const result = await verify(client, {
      database: EXPECTED_DATABASE,
      localMigrations: LOCAL_MIGRATIONS,
    });
    expect(result.status).toBe("BLOCKED");
    expect(calls.map((call) => call.text)).toEqual(["BEGIN READ ONLY"]);
  });

  it("blocks safely when a query fails but still rolls back", async () => {
    const { client, calls } = fakeVerificationClient({
      failOn: { text: "schema_migrations", error: syntheticDatabaseError() },
    });
    const result = await verify(client, {
      database: EXPECTED_DATABASE,
      localMigrations: LOCAL_MIGRATIONS,
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain(
      "database preflight failed (DatabaseError 28P01)",
    );
    expect(calls[calls.length - 1]?.text).toBe("ROLLBACK");
  });

  it("reports unknown projection rows when the count query fails", async () => {
    const { client } = fakeVerificationClient({
      failOn: { text: "count(*)::int", error: syntheticDatabaseError() },
    });

    const result = await verify(client, {
      database: EXPECTED_DATABASE,
      localMigrations: LOCAL_MIGRATIONS,
    });

    expect(result.status).toBe("BLOCKED");
    expect(result.counts.projectionRows).toBeNull();

    const output = formatReport(result, {
      project: EXPECTED_PROJECT,
      branch: EXPECTED_BRANCH,
      database: EXPECTED_DATABASE,
    });
    expect(output).toContain("Projection rows: unknown");
    expect(output).not.toContain("Projection rows: 0");
  });

  it("reports a rollback failure without hiding an earlier reason", async () => {
    const { client } = fakeVerificationClient({
      database: "other_db",
      failOn: { text: "ROLLBACK", error: syntheticDatabaseError() },
    });
    const result = await verify(client, {
      database: EXPECTED_DATABASE,
      localMigrations: LOCAL_MIGRATIONS,
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.reasons[0]).toContain("does not match the live database");
    expect(result.reasons.join(" ")).toContain(
      "database rollback failed (DatabaseError 28P01)",
    );
    expect(result.reasons.join(" ")).not.toContain("hidden-host");
  });
});

describe("client lifecycle", () => {
  function verifiedReport(): VerificationResult {
    const report = emptyResult();
    report.status = "VERIFIED";
    return report;
  }

  it("closes the client after a failed connection", async () => {
    const connect = vi.fn(async () => {
      throw syntheticDatabaseError();
    });
    const end = vi.fn(async () => {});

    const result = await runVerification({ connect, end }, async () => verifiedReport());

    expect(end).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("BLOCKED");
    expect(result.reasons).toEqual([
      "database connection failed (DatabaseError 28P01)",
    ]);
  });

  it("blocks when only the close fails", async () => {
    const connect = vi.fn(async () => {});
    const end = vi.fn(async () => {
      throw syntheticDatabaseError();
    });

    const result = await runVerification({ connect, end }, async () => verifiedReport());

    expect(result.status).toBe("BLOCKED");
    expect(result.reasons).toEqual([
      "database close failed (DatabaseError 28P01)",
    ]);
  });

  it("keeps the original reason when close also fails", async () => {
    const connect = vi.fn(async () => {});
    const end = vi.fn(async () => {
      throw syntheticDatabaseError();
    });

    const result = await runVerification({ connect, end }, async () => {
      throw new VerifierError("CHECK", "safe check failed");
    });

    expect(result.reasons[0]).toBe("safe check failed");
    expect(result.reasons.join(" ")).toContain("database close failed");
  });

  it("closeClientSafely returns null or sanitized metadata", async () => {
    await expect(closeClientSafely(async () => {})).resolves.toBeNull();
    const failure = await closeClientSafely(async () => {
      throw syntheticDatabaseError();
    });
    expect(failure?.message).toBe("database close failed (DatabaseError 28P01)");
    expect(failure?.message).not.toContain("hidden-host");
  });
});

describe("report formatting", () => {
  it("labels the branch as operator-confirmed and prints the result", () => {
    const report = emptyResult();
    report.database.actual = EXPECTED_DATABASE;
    report.status = "VERIFIED";

    const output = formatReport(report, {
      project: EXPECTED_PROJECT,
      branch: EXPECTED_BRANCH,
      database: EXPECTED_DATABASE,
    });

    expect(output).toContain(`Operator-confirmed project: ${EXPECTED_PROJECT}`);
    expect(output).toContain(`Operator-confirmed branch: ${EXPECTED_BRANCH}`);
    expect(output).toContain("not independently verified");
    expect(output).toContain(`Actual database: ${EXPECTED_DATABASE}`);
    expect(output).toContain("Overall result: VERIFIED");
    expect(output).not.toContain("postgresql://");
  });
});
