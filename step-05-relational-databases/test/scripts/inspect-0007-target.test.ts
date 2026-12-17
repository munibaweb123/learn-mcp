import { describe, expect, it, vi } from "vitest";
import {
  assertTargetDatabase,
  closeClientSafely,
  databaseFailure,
  emptyReport,
  evaluateDependencies,
  evaluateLedger,
  evaluateLocks,
  evaluateMigrationObjects,
  EXPECTED_0007_INDEXES,
  EXPECTED_0007_SEQUENCE,
  EXPECTED_0007_TABLES,
  EXPECTED_0007_TRIGGERS,
  EXPECTED_BRANCH,
  EXPECTED_DATABASE,
  EXPECTED_PROJECT,
  formatReport,
  InspectorError,
  inspect,
  parseConfirmationArgs,
  readTargetUrl,
  REQUIRED_0007_DEPENDENCIES,
  runInspection,
  type ConstraintDefinition,
  type InspectionClient,
  type InspectionResult,
  type MigrationRecord,
  type ObjectPresence,
  type TriggerPresence,
} from "../../scripts/inspect-0007-target.ts";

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

const APPLIED_0006 = LOCAL_MIGRATIONS.slice(0, 6);

/**
 * Independently transcribed from the migration SQL in the P1.146 audit.
 * This fixture is deliberately not derived from the inspector's
 * REQUIRED_0007_CONSTRAINTS constant.
 */
const MIGRATION_DERIVED_CONSTRAINTS: ConstraintDefinition[] = [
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
];

function migrationDerivedConstraintRows(): ConstraintDefinition[] {
  return MIGRATION_DERIVED_CONSTRAINTS.map((constraint) => ({
    ...constraint,
    columns: [...constraint.columns],
    referenced_columns: [...constraint.referenced_columns],
  }));
}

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

  it("rejects a wrong project", () => {
    expect(() =>
      parseConfirmationArgs(confirmationArgs({ project: "another-project" })),
    ).toThrow(/confirmed project does not match/);
  });

  it("rejects an invalid branch shape and a different branch", () => {
    for (const branch of ["not-a-branch", "br-", "BR-test", "br-test_1"]) {
      expect(() => parseConfirmationArgs(confirmationArgs({ branch }))).toThrow(
        /not a valid Neon branch ID/,
      );
    }
    expect(() =>
      parseConfirmationArgs(confirmationArgs({ branch: "br-other-branch-1" })),
    ).toThrow(/confirmed branch does not match/);
  });

  it("rejects a wrong database", () => {
    expect(() =>
      parseConfirmationArgs(confirmationArgs({ database: "other_db" })),
    ).toThrow(/confirmed database does not match/);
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
    expect(
      readTargetUrl(Buffer.from(`DATABASE_URL_TEST=${SECRET_URL}\n`)),
    ).toBe(SECRET_URL);
  });

  it("accepts CRLF line endings", () => {
    expect(
      readTargetUrl(Buffer.from(`DATABASE_URL_TEST=${SECRET_URL}\r\n`)),
    ).toBe(SECRET_URL);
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
    expect(() =>
      readTargetUrl(Buffer.from("DATABASE_URL_STEP05=secret-value\n")),
    ).toThrow(/unexpected database target/);
  });

  it("rejects BOM, empty, padded, malformed and unsafe lines", () => {
    expect(() =>
      readTargetUrl(
        Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from("DATABASE_URL_TEST=x\n"),
        ]),
      ),
    ).toThrow(/BOM/);
    expect(() => readTargetUrl(Buffer.from("DATABASE_URL_TEST=\n"))).toThrow(
      /empty value/,
    );
    expect(() => readTargetUrl(Buffer.from(" DATABASE_URL_TEST=x\n"))).toThrow(
      /surrounding whitespace/,
    );
    expect(() => readTargetUrl(Buffer.from("DATABASE_URL_TEST\n"))).toThrow(
      /malformed/,
    );
    expect(() =>
      readTargetUrl(Buffer.from("DATABASE_URL_TEST=postgres://host/db#frag\n")),
    ).toThrow(/disallowed value character/);
  });

  it("never echoes a value in an error", () => {
    let caught: unknown;
    try {
      readTargetUrl(Buffer.from(`DATABASE_URL_TEST=${SECRET_URL}#bad\n`));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(InspectorError);
    const message = (caught as Error).message;
    for (const forbidden of [
      "postgresql://",
      "url-secret",
      "hidden-host",
      EXPECTED_DATABASE,
      SECRET_URL,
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

  it("decodes a percent-encoded database name", () => {
    const url = `postgresql://user:url-secret@hidden-host.invalid:5432/review%5F0006%5Fvalidation`;
    expect(() => assertTargetDatabase(EXPECTED_DATABASE, url)).not.toThrow();
  });

  it("rejects a mismatch without leaking URL details", () => {
    let caught: unknown;
    try {
      assertTargetDatabase("other_db", SECRET_URL);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(InspectorError);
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

  it("rejects malformed and unsafe database paths", () => {
    expect(() => assertTargetDatabase(EXPECTED_DATABASE, "not a url")).toThrow(
      /not valid/,
    );
    expect(() =>
      assertTargetDatabase(
        EXPECTED_DATABASE,
        "postgresql://user:secret@host.invalid:5432/",
      ),
    ).toThrow(/no database name/);
    expect(() =>
      assertTargetDatabase(
        EXPECTED_DATABASE,
        "postgresql://user:secret@host.invalid:5432/review%2F0006",
      ),
    ).toThrow(/not valid/);
    expect(() =>
      assertTargetDatabase(
        EXPECTED_DATABASE,
        "postgresql://user:secret@host.invalid:5432/review%000006",
      ),
    ).toThrow(/not valid/);
  });
});

describe("ledger evaluation", () => {
  it("accepts exactly 0001-0006 with matching checksums", () => {
    const result = evaluateLedger(LOCAL_MIGRATIONS, APPLIED_0006);

    expect(result.reasons).toEqual([]);
    expect(result.checksumMismatches).toEqual([]);
    expect(result.recorded).toHaveLength(6);
  });

  it("rejects a missing migration", () => {
    const result = evaluateLedger(LOCAL_MIGRATIONS, APPLIED_0006.slice(0, 5));
    expect(result.reasons.join(" ")).toMatch(/exactly 0001-0006/);
    expect(result.reasons.join(" ")).toMatch(/0006_identity_review_decisions/);
  });

  it("rejects migration 0007 or later", () => {
    const result = evaluateLedger(LOCAL_MIGRATIONS, [
      ...APPLIED_0006,
      LOCAL_MIGRATIONS[6] as MigrationRecord,
    ]);
    expect(result.reasons).toContain("the database has a migration after 0006");
  });

  it("reports a checksum mismatch", () => {
    const changed = APPLIED_0006.map((migration, index) =>
      index === 2 ? { ...migration, checksum: "f".repeat(64) } : migration,
    );
    const result = evaluateLedger(LOCAL_MIGRATIONS, changed);

    expect(result.checksumMismatches).toEqual([
      "0003_identity_sources.sql",
    ]);
    expect(result.reasons.join(" ")).toMatch(/recorded checksum does not match/);
  });

  it("rejects a malformed ledger row", () => {
    const result = evaluateLedger(LOCAL_MIGRATIONS, [
      ...APPLIED_0006.slice(0, 5),
      { filename: "bad.sql", checksum: "short" },
    ]);
    expect(result.reasons).toContain("the migration ledger contains an unexpected row");
  });

  it("rejects a local range that is missing 0006", () => {
    const local = LOCAL_MIGRATIONS.filter(
      (migration) => migration.filename.slice(0, 4) !== "0006",
    );
    const result = evaluateLedger(local, APPLIED_0006);
    expect(result.reasons).toContain(
      "local migrations do not contain exactly 0001-0006",
    );
  });
});

describe("dependency evaluation", () => {
  function dependencyRows(): ObjectPresence[] {
    return [
      ...REQUIRED_0007_DEPENDENCIES.schemas.map((name) => ({
        kind: "schema",
        object_name: name,
        present: true,
      })),
      ...REQUIRED_0007_DEPENDENCIES.tables.map((name) => ({
        kind: "table",
        object_name: name,
        present: true,
      })),
      ...REQUIRED_0007_DEPENDENCIES.functions.map((name) => ({
        kind: "function",
        object_name: name,
        present: true,
      })),
    ];
  }

  function constraintRows(): ConstraintDefinition[] {
    return migrationDerivedConstraintRows();
  }

  function evaluate(
    constraints: ConstraintDefinition[] = constraintRows(),
  ): { checked: number; missing: string[] } {
    return evaluateDependencies(
      REQUIRED_0007_DEPENDENCIES,
      dependencyRows(),
      constraints,
    );
  }

  it("accepts all seven exact expected definitions", () => {
    const result = evaluate();

    expect(MIGRATION_DERIVED_CONSTRAINTS).toHaveLength(7);
    expect(result.missing).toEqual([]);
    expect(result.checked).toBe(2 + 10 + 1 + 7);
  });

  it("rejects a wrong local column", () => {
    const rows = constraintRows();
    rows[0] = { ...rows[0]!, columns: ["org_id", "source_id"] };
    expect(evaluate(rows).missing.join(" ")).toContain(
      "constraint identity_sources_org_source_entity_key: unexpected local columns",
    );
  });

  it("rejects a wrong column order", () => {
    const rows = constraintRows();
    rows[0] = {
      ...rows[0]!,
      columns: ["source_id", "org_id", "entity_type"],
    };
    expect(evaluate(rows).missing.join(" ")).toContain(
      "unexpected local columns or order",
    );
  });

  it("rejects a wrong referenced schema", () => {
    const rows = constraintRows();
    rows[0] = { ...rows[0]!, referenced_schema: "public" };
    expect(evaluate(rows).missing.join(" ")).toContain(
      "unexpected referenced schema",
    );
  });

  it("rejects a wrong referenced table", () => {
    const rows = constraintRows();
    rows[0] = { ...rows[0]!, referenced_table: "other_table" };
    expect(evaluate(rows).missing.join(" ")).toContain(
      "unexpected referenced table",
    );
  });

  it("rejects a wrong referenced column", () => {
    const rows = constraintRows();
    rows[0] = { ...rows[0]!, referenced_columns: ["org_id"] };
    expect(evaluate(rows).missing.join(" ")).toContain(
      "unexpected referenced columns or order",
    );
  });

  it("rejects a wrong constraint type", () => {
    const rows = constraintRows();
    rows[0] = { ...rows[0]!, type: "f" };
    expect(evaluate(rows).missing.join(" ")).toContain(
      "unexpected constraint type",
    );
  });

  it("rejects a wrong owning table", () => {
    const rows = constraintRows();
    rows[0] = { ...rows[0]!, table: "review_cases" };
    expect(evaluate(rows).missing.join(" ")).toContain(
      "unexpected owning table",
    );
  });

  it("rejects a missing constraint", () => {
    const rows = constraintRows().filter(
      (constraint) => constraint.name !== "review_decisions_pkey",
    );
    expect(evaluate(rows).missing).toContain("constraint review_decisions_pkey");
  });

  it("rejects a duplicated or ambiguous constraint", () => {
    const rows = constraintRows();
    rows.push({ ...rows[0]! });
    expect(evaluate(rows).missing.join(" ")).toContain(
      "constraint identity_sources_org_source_entity_key is duplicated or ambiguous",
    );
  });

  it("rejects wrong deferrability, deferred state and validation state", () => {
    for (const change of [
      { deferrable: true },
      { deferred: true },
      { validated: false },
    ]) {
      const rows = constraintRows();
      rows[0] = { ...rows[0]!, ...change };
      expect(evaluate(rows).missing.join(" ")).toMatch(
        /constraint identity_sources_org_source_entity_key: unexpected (deferrability|deferred state|validation state)/,
      );
    }
  });

  it("treats a present=false row as missing", () => {
    const rows = dependencyRows().map((row) =>
      row.object_name === "identity" ? { ...row, present: false } : row,
    );
    const result = evaluateDependencies(
      REQUIRED_0007_DEPENDENCIES,
      rows,
      constraintRows(),
    );
    expect(result.missing).toContain("schema identity");
  });
});

describe("0007 object evaluation", () => {
  it("accepts an empty database and counts every expected object", () => {
    const result = evaluateMigrationObjects([], []);

    expect(result.present).toEqual([]);
    expect(result.checked).toBe(5 + 10 + 1 + 2);
  });

  it("reports existing tables, indexes and the identity sequence", () => {
    const result = evaluateMigrationObjects(
      [
        {
          kind: "table",
          object_name: "identity.review_case_state",
          present: true,
        },
        {
          kind: "index",
          object_name: "identity.review_case_state_pkey",
          present: true,
        },
        {
          kind: "sequence",
          object_name: EXPECTED_0007_SEQUENCE,
          present: true,
        },
      ],
      [],
    );

    expect(result.present).toEqual([
      "table identity.review_case_state",
      "index identity.review_case_state_pkey",
      `sequence ${EXPECTED_0007_SEQUENCE}`,
    ]);
  });

  it("counts a trigger only on its exact identity table", () => {
    const correct = evaluateMigrationObjects(
      [],
      [
        {
          table_schema: "identity",
          table_name: "review_case_events",
          tgname: "review_case_events_append_only",
        },
      ],
    );
    expect(correct.present).toEqual([
      "trigger identity.review_case_events.review_case_events_append_only",
    ]);

    const wrong = evaluateMigrationObjects(
      [],
      [
        {
          table_schema: "public",
          table_name: "review_case_events",
          tgname: "review_case_events_append_only",
        },
      ],
    );
    expect(wrong.present).toEqual([]);
  });
});

describe("lock evaluation", () => {
  it("reports no findings for an empty result", () => {
    expect(evaluateLocks([])).toEqual([]);
  });

  it("reports mode and grant state, without connection details", () => {
    expect(
      evaluateLocks([
        { mode: "ExclusiveLock", granted: true },
        { mode: "ExclusiveLock", granted: true },
        { mode: "ShareLock", granted: false },
      ]),
    ).toEqual([
      "advisory lock held (mode=ExclusiveLock, granted=true)",
      "advisory lock held (mode=ShareLock, granted=false)",
    ]);
  });
});

describe("database failure sanitization", () => {
  it("keeps only the error name and SQLSTATE", () => {
    const failure = databaseFailure("connection", syntheticDatabaseError());

    expect(failure).toBeInstanceOf(InspectorError);
    expect(failure.message).toBe(
      "database connection failed (DatabaseError 28P01)",
    );
  });

  it("never includes host, user, database or password details", () => {
    for (const stage of ["connection", "preflight", "rollback", "close"] as const) {
      const message = databaseFailure(stage, syntheticDatabaseError()).message;
      for (const forbidden of [
        "postgresql://",
        "url-secret",
        "hidden-host",
        EXPECTED_DATABASE,
        "failed for user",
        "password",
      ]) {
        expect(message).not.toContain(forbidden);
      }
    }
  });

  it("drops an unexpected error code", () => {
    const failure = databaseFailure(
      "rollback",
      Object.assign(new Error(`cannot roll back ${SECRET_URL}`), {
        code: "not-a-code",
      }),
    );
    expect(failure.message).toBe("database rollback failed (Error)");
  });
});

type FakeOverrides = {
  database?: string;
  ledger?: MigrationRecord[];
  dependencyRows?: ObjectPresence[];
  constraintRows?: ConstraintDefinition[];
  constraintCatalogOverrides?: Array<Record<string, unknown>>;
  objectRows?: ObjectPresence[];
  triggerRows?: TriggerPresence[];
  lockRows?: Array<{ mode: string; granted: boolean }>;
  failOn?: { text: string; error: unknown };
};

function fullDependencyRows(): ObjectPresence[] {
  return [
    ...REQUIRED_0007_DEPENDENCIES.schemas.map((name) => ({
      kind: "schema",
      object_name: name,
      present: true,
    })),
    ...REQUIRED_0007_DEPENDENCIES.tables.map((name) => ({
      kind: "table",
      object_name: name,
      present: true,
    })),
    ...REQUIRED_0007_DEPENDENCIES.functions.map((name) => ({
      kind: "function",
      object_name: name,
      present: true,
    })),
  ];
}

function fullConstraintRows(): ConstraintDefinition[] {
  return migrationDerivedConstraintRows();
}

function constraintCatalogRows(
  constraints: ConstraintDefinition[] = fullConstraintRows(),
): Array<Record<string, unknown>> {
  return constraints.map((constraint) => ({
    table_schema: constraint.schema,
    table_name: constraint.table,
    conname: constraint.name,
    constraint_type: constraint.type,
    columns: constraint.columns,
    referenced_schema: constraint.referenced_schema,
    referenced_table: constraint.referenced_table,
    referenced_columns: constraint.referenced_columns,
    condeferrable: constraint.deferrable,
    condeferred: constraint.deferred,
    convalidated: constraint.validated,
  }));
}

function fakeInspectorClient(overrides: FakeOverrides = {}): {
  client: InspectionClient;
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
      return { rows: overrides.ledger ?? APPLIED_0006 };
    }
    if (text.includes("to_regnamespace")) {
      return { rows: overrides.dependencyRows ?? fullDependencyRows() };
    }
    if (text.includes("pg_constraint")) {
      return {
        rows:
          overrides.constraintCatalogOverrides ??
          constraintCatalogRows(overrides.constraintRows),
      };
    }
    if (text.includes("to_regclass")) {
      return { rows: overrides.objectRows ?? [] };
    }
    if (text.includes("pg_trigger")) {
      return { rows: overrides.triggerRows ?? [] };
    }
    if (text.includes("pg_locks")) {
      return { rows: overrides.lockRows ?? [] };
    }
    throw new Error(`unexpected query: ${text}`);
  });

  return { client: { query }, calls };
}

async function runInspect(
  overrides: FakeOverrides = {},
): Promise<InspectionResult> {
  const { client } = fakeInspectorClient(overrides);
  return inspect(client, {
    database: EXPECTED_DATABASE,
    localMigrations: LOCAL_MIGRATIONS,
  });
}

describe("inspection execution", () => {
  it("returns READY FOR REVIEW and issues only read-only SQL", async () => {
    const { client, calls } = fakeInspectorClient();

    const result = await inspect(client, {
      database: EXPECTED_DATABASE,
      localMigrations: LOCAL_MIGRATIONS,
    });

    expect(result.status).toBe("READY FOR REVIEW");
    expect(result.reasons).toEqual([]);
    expect(result.database.actual).toBe(EXPECTED_DATABASE);
    expect(result.locks.checked).toBe(true);
    expect(calls[0]?.text).toBe("BEGIN READ ONLY");
    expect(calls[calls.length - 1]?.text).toBe("ROLLBACK");
    for (const call of calls) {
      expect(call.text).toMatch(/^(BEGIN READ ONLY|ROLLBACK|SELECT)\b/i);
      expect(call.text).not.toContain("pg_advisory_lock");
    }
  });

  it("blocks on a database mismatch without echoing either name", async () => {
    const result = await runInspect({ database: "other_db" });

    expect(result.status).toBe("BLOCKED");
    expect(result.database.actual).toBe("other_db");
    const reasons = result.reasons.join(" ");
    expect(reasons).toContain("does not match the live database");
    expect(reasons).not.toContain("other_db");
  });

  it("blocks when migration 0007 is recorded", async () => {
    const result = await runInspect({
      ledger: [...APPLIED_0006, LOCAL_MIGRATIONS[6] as MigrationRecord],
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain("after 0006");
  });

  it("blocks on a missing dependency", async () => {
    const result = await runInspect({
      dependencyRows: fullDependencyRows().filter(
        (row) => row.object_name !== "identity.customers",
      ),
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.dependencies.missing).toContain("table identity.customers");
  });

  it("blocks when a parent constraint has the wrong columns", async () => {
    const constraints = fullConstraintRows();
    constraints[0] = {
      ...constraints[0]!,
      columns: ["org_id", "source_id"],
    };

    const result = await runInspect({ constraintRows: constraints });

    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain(
      "constraint identity_sources_org_source_entity_key: unexpected local columns",
    );
  });

  it("blocks when a Migration 0007 object already exists", async () => {
    const result = await runInspect({
      objectRows: [
        {
          kind: "table",
          object_name: "identity.review_case_state",
          present: true,
        },
      ],
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.migrationObjects.present).toContain(
      "table identity.review_case_state",
    );
  });

  it("blocks a correctly associated 0007 trigger but ignores an unrelated one", async () => {
    const correct = await runInspect({
      triggerRows: [
        {
          table_schema: "identity",
          table_name: "review_case_events",
          tgname: "review_case_events_append_only",
        },
      ],
    });
    expect(correct.status).toBe("BLOCKED");

    const unrelated = await runInspect({
      triggerRows: [
        {
          table_schema: "public",
          table_name: "review_case_events",
          tgname: "review_case_events_append_only",
        },
      ],
    });
    expect(unrelated.status).toBe("READY FOR REVIEW");
  });

  it("blocks when a relevant advisory lock is held", async () => {
    const result = await runInspect({
      lockRows: [{ mode: "ExclusiveLock", granted: true }],
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.locks.findings).toEqual([
      "advisory lock held (mode=ExclusiveLock, granted=true)",
    ]);
  });

  it("blocks safely when the lock query fails", async () => {
    const result = await runInspect({
      failOn: { text: "pg_locks", error: syntheticDatabaseError() },
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.locks.checked).toBe(false);
    expect(result.reasons.join(" ")).toContain(
      "database preflight failed (DatabaseError 28P01)",
    );
    expect(result.reasons.join(" ")).not.toContain("hidden-host");
  });

  it("blocks safely when BEGIN READ ONLY fails, without rolling back", async () => {
    const { client, calls } = fakeInspectorClient({
      failOn: { text: "BEGIN READ ONLY", error: syntheticDatabaseError() },
    });

    const result = await inspect(client, {
      database: EXPECTED_DATABASE,
      localMigrations: LOCAL_MIGRATIONS,
    });

    expect(result.status).toBe("BLOCKED");
    expect(calls.map((call) => call.text)).toEqual(["BEGIN READ ONLY"]);
  });

  it("blocks safely when a query fails but still rolls back", async () => {
    const { client, calls } = fakeInspectorClient({
      failOn: { text: "schema_migrations", error: syntheticDatabaseError() },
    });

    const result = await inspect(client, {
      database: EXPECTED_DATABASE,
      localMigrations: LOCAL_MIGRATIONS,
    });

    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain(
      "database preflight failed (DatabaseError 28P01)",
    );
    expect(calls[calls.length - 1]?.text).toBe("ROLLBACK");
  });

  it("preserves the original reason when rollback also fails", async () => {
    const result = await runInspect({
      database: "other_db",
      failOn: { text: "ROLLBACK", error: syntheticDatabaseError() },
    });

    expect(result.status).toBe("BLOCKED");
    expect(result.reasons[0]).toContain("does not match the live database");
    expect(result.reasons.join(" ")).toContain(
      "database rollback failed (DatabaseError 28P01)",
    );
    expect(result.reasons.join(" ")).not.toContain("hidden-host");
  });

  it("blocks when only rollback fails", async () => {
    const result = await runInspect({
      failOn: { text: "ROLLBACK", error: syntheticDatabaseError() },
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.reasons).toEqual([
      "database rollback failed (DatabaseError 28P01)",
    ]);
  });
});

describe("constraint metadata validation", () => {
  async function inspectWith(
    change: Record<string, unknown>,
  ): Promise<InspectionResult> {
    const rows = constraintCatalogRows();
    rows[0] = { ...rows[0]!, ...change };
    return runInspect({ constraintCatalogOverrides: rows });
  }

  it("accepts explicit false deferrability and deferred values", async () => {
    const result = await runInspect({
      constraintCatalogOverrides: constraintCatalogRows(),
    });

    expect(result.status).toBe("READY FOR REVIEW");
    expect(result.dependencies.missing).toEqual([]);
  });

  it("rejects a missing condeferrable", async () => {
    const result = await inspectWith({ condeferrable: undefined });

    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain(
      "constraint identity_sources_org_source_entity_key: unexpected deferrability",
    );
  });

  it("rejects a missing condeferred", async () => {
    const result = await inspectWith({ condeferred: undefined });

    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain(
      "constraint identity_sources_org_source_entity_key: unexpected deferred state",
    );
  });

  it("rejects null boolean metadata", async () => {
    for (const [field, expected] of [
      ["condeferrable", "unexpected deferrability"],
      ["condeferred", "unexpected deferred state"],
    ] as const) {
      const result = await inspectWith({ [field]: null });
      expect(result.status).toBe("BLOCKED");
      expect(result.reasons.join(" ")).toContain(expected);
    }
  });

  it("rejects string boolean metadata", async () => {
    for (const [field, expected] of [
      ["condeferrable", "unexpected deferrability"],
      ["condeferred", "unexpected deferred state"],
    ] as const) {
      for (const value of ["false", "true"]) {
        const result = await inspectWith({ [field]: value });
        expect(result.status).toBe("BLOCKED");
        expect(result.reasons.join(" ")).toContain(expected);
      }
    }
  });

  it("rejects numeric boolean metadata", async () => {
    for (const [field, expected] of [
      ["condeferrable", "unexpected deferrability"],
      ["condeferred", "unexpected deferred state"],
    ] as const) {
      for (const value of [0, 1]) {
        const result = await inspectWith({ [field]: value });
        expect(result.status).toBe("BLOCKED");
        expect(result.reasons.join(" ")).toContain(expected);
      }
    }
  });

  it("rejects a missing convalidated", async () => {
    const result = await inspectWith({ convalidated: undefined });

    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain(
      "constraint identity_sources_org_source_entity_key: unexpected validation state",
    );
  });

  it("rejects null convalidated", async () => {
    const result = await inspectWith({ convalidated: null });

    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain(
      "constraint identity_sources_org_source_entity_key: unexpected validation state",
    );
  });

  it("rejects string convalidated", async () => {
    for (const value of ["true", "false"]) {
      const result = await inspectWith({ convalidated: value });
      expect(result.status).toBe("BLOCKED");
      expect(result.reasons.join(" ")).toContain(
        "constraint identity_sources_org_source_entity_key: unexpected validation state",
      );
    }
  });

  it("rejects numeric convalidated", async () => {
    for (const value of [1, 0]) {
      const result = await inspectWith({ convalidated: value });
      expect(result.status).toBe("BLOCKED");
      expect(result.reasons.join(" ")).toContain(
        "constraint identity_sources_org_source_entity_key: unexpected validation state",
      );
    }
  });

  it("rejects a wrong owning schema", async () => {
    const result = await inspectWith({ table_schema: "public" });

    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain("unexpected owning schema");
  });

  it("rejects a same-name constraint on a different owning table", async () => {
    const rows = constraintCatalogRows();
    rows.push({ ...rows[0]!, table_name: "review_cases" });

    const result = await runInspect({ constraintCatalogOverrides: rows });

    expect(result.status).toBe("BLOCKED");
    expect(result.reasons.join(" ")).toContain(
      "constraint identity_sources_org_source_entity_key is duplicated or ambiguous",
    );
  });
});

describe("client lifecycle", () => {
  function readyReport(): InspectionResult {
    const report = emptyReport();
    report.status = "READY FOR REVIEW";
    return report;
  }

  it("closes the client after a failed connection", async () => {
    const connect = vi.fn(async () => {
      throw syntheticDatabaseError();
    });
    const end = vi.fn(async () => {});

    const result = await runInspection({ connect, end }, async () => readyReport());

    expect(end).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("BLOCKED");
    expect(result.reasons).toEqual([
      "database connection failed (DatabaseError 28P01)",
    ]);
  });

  it("closes the client after the work fails", async () => {
    const connect = vi.fn(async () => {});
    const end = vi.fn(async () => {});

    const result = await runInspection({ connect, end }, async () => {
      throw syntheticDatabaseError();
    });

    expect(end).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("BLOCKED");
    expect(result.reasons).toEqual([
      "database preflight failed (DatabaseError 28P01)",
    ]);
  });

  it("blocks when only the close fails", async () => {
    const connect = vi.fn(async () => {});
    const end = vi.fn(async () => {
      throw syntheticDatabaseError();
    });

    const result = await runInspection({ connect, end }, async () => readyReport());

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

    const result = await runInspection({ connect, end }, async () => {
      throw new InspectorError("CHECK", "safe check failed");
    });

    expect(result.status).toBe("BLOCKED");
    expect(result.reasons[0]).toBe("safe check failed");
    expect(result.reasons.join(" ")).toContain(
      "database close failed (DatabaseError 28P01)",
    );
  });

  it("closeClientSafely returns null or sanitized metadata", async () => {
    await expect(closeClientSafely(async () => {})).resolves.toBeNull();

    const failure = await closeClientSafely(async () => {
      throw syntheticDatabaseError();
    });
    expect(failure).toBeInstanceOf(InspectorError);
    expect(failure?.message).toBe(
      "database close failed (DatabaseError 28P01)",
    );
    expect(failure?.message).not.toContain("hidden-host");
  });
});

describe("report formatting", () => {
  it("prints confirmations, database names and the overall result", () => {
    const report = emptyReport();
    report.database.actual = EXPECTED_DATABASE;
    report.status = "READY FOR REVIEW";

    const output = formatReport(report, {
      project: EXPECTED_PROJECT,
      branch: EXPECTED_BRANCH,
      database: EXPECTED_DATABASE,
    });

    expect(output).toContain(`Operator-confirmed project: ${EXPECTED_PROJECT}`);
    expect(output).toContain(`Operator-confirmed branch: ${EXPECTED_BRANCH}`);
    expect(output).toContain("not independently verified");
    expect(output).toContain(`Expected database: ${EXPECTED_DATABASE}`);
    expect(output).toContain(`Actual database: ${EXPECTED_DATABASE}`);
    expect(output).toContain("Overall result: READY FOR REVIEW");
    expect(output).not.toContain("postgresql://");
    expect(output).not.toContain("url-secret");
  });

  it("lists blocked reasons", () => {
    const report = emptyReport();
    report.status = "BLOCKED";
    report.reasons.push("the confirmed database does not match the live database");

    const output = formatReport(report, {
      project: EXPECTED_PROJECT,
      branch: EXPECTED_BRANCH,
      database: EXPECTED_DATABASE,
    });

    expect(output).toContain("Overall result: BLOCKED");
    expect(output).toContain("- the confirmed database does not match the live database");
  });
});

describe("expected 0007 inventory", () => {
  it("lists five tables, ten indexes, two triggers and one sequence", () => {
    expect(EXPECTED_0007_TABLES).toHaveLength(5);
    expect(EXPECTED_0007_INDEXES).toHaveLength(10);
    expect(EXPECTED_0007_TRIGGERS).toHaveLength(2);
    expect(EXPECTED_0007_SEQUENCE).toBe(
      "identity.review_case_events_event_id_seq",
    );
  });
});
