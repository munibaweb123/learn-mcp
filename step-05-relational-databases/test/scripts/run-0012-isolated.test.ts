import { describe, expect, it } from "vitest";
import {
  REQUIRED_0012_APPEND_ONLY_TRIGGERS,
  REQUIRED_0012_BEFORE_INSERT_TRIGGERS,
  REQUIRED_0012_DEFERRED_TRIGGERS,
  REQUIRED_0012_FUNCTIONS,
  REQUIRED_0012_TABLES,
  REQUIRED_0012_TRIGGERS,
  assertConfirmedDatabase,
  assertDirectEndpoint,
  assertLedgerAt0012,
  assertNoPgEnvironment,
  buildChildEnvironment,
  countSkipMarkers,
  databaseFailure,
  databaseNameFromUrl,
  decodeTriggerType,
  evaluateDeclarative0010,
  evaluateFunctionPresence,
  evaluatePublicExecute,
  evaluateTablePresence,
  evaluateTriggerConfiguration,
  evaluateTriggerIdentity,
  exitCodeFor,
  expectedTreeNames,
  ownsTempDirectory,
  parseConfirmationArgs,
  parseDatabaseUrlTest,
  planTempCleanup,
  safeMessage,
  transformSource,
  EXPECTED_DATABASE,
  EXPECTED_PROJECT,
  type MigrationRecord,
  type TablePresenceRow,
  type TriggerExpectation,
  type TriggerIdentityRow,
  type TriggerRow,
} from "../../scripts/harness/run-0012-isolated.ts";

const SECRET_URL = `postgresql://user:url-secret@ep-hidden-host.us-east-2.aws.neon.tech:5432/${EXPECTED_DATABASE}?sslmode=require`;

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
  "0012_identity_review_integrity_alias_and_lock.sql",
  "0013_synthetic_later_migration.sql",
].map((filename, index) => ({ filename, checksum: hex(index + 1) }));

const APPLIED_0012 = LOCAL_MIGRATIONS.slice(0, 12);

function confirmationArgs(
  overrides: { project?: string; branch?: string; database?: string | null } = {},
): string[] {
  const args = [
    "--confirmed-project",
    overrides.project ?? EXPECTED_PROJECT,
    "--confirmed-branch",
    overrides.branch ?? "br-withered-dust-bifj7lt4",
  ];
  if (overrides.database !== null) {
    args.push("--confirmed-database", overrides.database ?? EXPECTED_DATABASE);
  }
  return args;
}

/** Encode an expectation into the tgtype bitmask PostgreSQL stores. */
function triggerRow(expectation: TriggerExpectation): TriggerRow {
  let tgtype = 1; // row-level
  if (expectation.timing === "BEFORE") tgtype |= 2;
  for (const event of expectation.events) {
    tgtype |= event === "INSERT" ? 4 : event === "UPDATE" ? 16 : 8;
  }
  return {
    tgname: expectation.name,
    table_name: expectation.table,
    tgtype,
    tgdeferrable: expectation.deferrable,
    tginitdeferred: expectation.initiallyDeferred,
  };
}

function identityRow(expectation: TriggerExpectation): TriggerIdentityRow {
  return {
    tgname: expectation.name,
    function_schema: "identity",
    function_name: expectation.function_name,
    function_args: 0,
    enabled: "O",
  };
}

function tableRows(): TablePresenceRow[] {
  return REQUIRED_0012_TABLES.map((name) => ({
    name,
    present: true,
    relkind: "r",
  }));
}

describe("argument validation", () => {
  it("accepts the expected project, branch and database", () => {
    expect(parseConfirmationArgs(confirmationArgs())).toEqual({
      project: EXPECTED_PROJECT,
      branch: "br-withered-dust-bifj7lt4",
      database: EXPECTED_DATABASE,
    });
  });

  it("requires all three confirmations", () => {
    expect(() => parseConfirmationArgs(confirmationArgs({ database: null }))).toThrow(
      /confirm the project, branch and database/,
    );
  });

  it("rejects a wrong project or database", () => {
    expect(() =>
      parseConfirmationArgs(confirmationArgs({ project: "another-project" })),
    ).toThrow(/confirmed project does not match/);
    expect(() =>
      parseConfirmationArgs(confirmationArgs({ database: "review_0008_validation" })),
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
    expect(() => parseConfirmationArgs(["--unknown", "value"])).toThrow(/unknown flag/);
    expect(() =>
      parseConfirmationArgs([...confirmationArgs(), "--confirmed-database", "again"]),
    ).toThrow(/duplicate/);
    expect(() =>
      parseConfirmationArgs([
        "--confirmed-project",
        EXPECTED_PROJECT,
        "--confirmed-branch",
        "br-withered-dust-bifj7lt4",
        "--confirmed-database",
      ]),
    ).toThrow(/missing value/);
  });
});

describe("target database identity", () => {
  it("accepts a matching database name, including percent-encoding", () => {
    expect(() => assertConfirmedDatabase(EXPECTED_DATABASE, SECRET_URL)).not.toThrow();
    expect(
      databaseNameFromUrl(
        "postgresql://user:pass@host:5432/review%5F0012%5Fvalidation",
      ),
    ).toBe(EXPECTED_DATABASE);
  });

  it("rejects a mismatch without leaking URL details", () => {
    let caught: unknown;
    try {
      assertConfirmedDatabase("other_db", SECRET_URL);
    } catch (error) {
      caught = error;
    }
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

  it("rejects malformed URLs and missing database names", () => {
    expect(() => databaseNameFromUrl("not a url")).toThrow(/not valid/);
    expect(() => databaseNameFromUrl("postgresql://user:pass@host:5432")).toThrow(
      /no database name/,
    );
  });

  it("accepts a direct endpoint and rejects a pooled one", () => {
    expect(() => assertDirectEndpoint(SECRET_URL)).not.toThrow();
    const pooled = SECRET_URL.replace("ep-hidden-host", "ep-hidden-host-pooler");
    expect(() => assertDirectEndpoint(pooled)).toThrow(/pooled endpoint/);
  });
});

describe("strict environment parsing", () => {
  it("accepts one well-formed DATABASE_URL_TEST line", () => {
    expect(parseDatabaseUrlTest(Buffer.from(`DATABASE_URL_TEST=${SECRET_URL}\n`))).toBe(
      SECRET_URL,
    );
  });

  it("rejects missing, duplicate and empty values", () => {
    expect(() => parseDatabaseUrlTest(Buffer.from("OTHER=value\n"))).toThrow(
      /DATABASE_URL_TEST is missing/,
    );
    expect(() =>
      parseDatabaseUrlTest(
        Buffer.from("DATABASE_URL_TEST=first\nDATABASE_URL_TEST=second\n"),
      ),
    ).toThrow(/duplicates DATABASE_URL_TEST/);
    expect(() => parseDatabaseUrlTest(Buffer.from("DATABASE_URL_TEST=\n"))).toThrow(
      /empty value/,
    );
  });

  it("rejects other DATABASE_URL targets and export syntax", () => {
    expect(() =>
      parseDatabaseUrlTest(Buffer.from("DATABASE_URL=secret-value\n")),
    ).toThrow(/unexpected database target/);
    expect(() =>
      parseDatabaseUrlTest(Buffer.from(`export DATABASE_URL_TEST=${SECRET_URL}\n`)),
    ).toThrow(/exports a database target/);
  });

  it("rejects BOM, whitespace and quotes", () => {
    expect(() =>
      parseDatabaseUrlTest(
        Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from(`DATABASE_URL_TEST=${SECRET_URL}\n`),
        ]),
      ),
    ).toThrow(/BOM/);
    expect(() =>
      parseDatabaseUrlTest(Buffer.from(`  DATABASE_URL_TEST=${SECRET_URL}\n`)),
    ).toThrow(/whitespace/);
    expect(() =>
      parseDatabaseUrlTest(Buffer.from(`DATABASE_URL_TEST="${SECRET_URL}"\n`)),
    ).toThrow(/disallowed value character/);
  });

  it("never echoes a value in an error", () => {
    let caught: unknown;
    try {
      parseDatabaseUrlTest(Buffer.from(`DATABASE_URL_TEST=${SECRET_URL}#bad\n`));
    } catch (error) {
      caught = error;
    }
    const message = (caught as Error).message;
    for (const forbidden of ["postgresql://", "url-secret", "hidden-host", EXPECTED_DATABASE]) {
      expect(message).not.toContain(forbidden);
    }
  });
});

describe("PG environment rejection", () => {
  it("accepts an environment without PG variables", () => {
    expect(() => assertNoPgEnvironment({ PATH: "keep", DATABASE_URL_TEST: SECRET_URL })).not.toThrow();
  });

  it("rejects PG variables by name without printing values", () => {
    for (const name of ["PGHOST", "PGPASSWORD", "PGDATABASE"]) {
      let caught: unknown;
      try {
        assertNoPgEnvironment({ [name]: "secret-value" });
      } catch (error) {
        caught = error;
      }
      const message = (caught as Error).message;
      expect(message).toContain(name);
      expect(message).not.toContain("secret-value");
    }
  });
});

describe("sanitized diagnostics", () => {
  it("redacts a connection string from a message", () => {
    const message = safeMessage(
      new Error(`connection to ${SECRET_URL} failed for user "url-secret"`),
    );
    expect(message).toContain("[redacted connection string]");
    expect(message).not.toContain(SECRET_URL);
    expect(message).not.toContain("postgresql://");
  });

  it("keeps only the error name and SQLSTATE", () => {
    const error = Object.assign(new Error(`connection to ${SECRET_URL} failed`), {
      name: "DatabaseError",
      code: "28P01",
    });
    expect(databaseFailure("connection", error).message).toBe(
      "database connection failed (DatabaseError 28P01)",
    );
  });
});

describe("migration ledger", () => {
  it("accepts exactly 0001-0012 with matching checksums", () => {
    expect(() => assertLedgerAt0012(LOCAL_MIGRATIONS, APPLIED_0012)).not.toThrow();
  });

  it("rejects a missing migration", () => {
    expect(() =>
      assertLedgerAt0012(LOCAL_MIGRATIONS, APPLIED_0012.slice(0, 11)),
    ).toThrow(/exactly 0001-0012/);
  });

  it("rejects any migration after 0012", () => {
    expect(() =>
      assertLedgerAt0012(LOCAL_MIGRATIONS, [
        ...APPLIED_0012,
        LOCAL_MIGRATIONS[12] as MigrationRecord,
      ]),
    ).toThrow(/after 0012/);
  });

  it("rejects a checksum mismatch", () => {
    const changed = APPLIED_0012.map((migration, index) =>
      index === 11 ? { ...migration, checksum: "f".repeat(64) } : migration,
    );
    expect(() => assertLedgerAt0012(LOCAL_MIGRATIONS, changed)).toThrow(
      /checksum does not match/,
    );
  });

  it("rejects an unexpected filename or checksum shape", () => {
    expect(() =>
      assertLedgerAt0012(LOCAL_MIGRATIONS, [
        ...APPLIED_0012.slice(0, 11),
        { filename: "0012_Other.sql", checksum: hex(12) },
      ]),
    ).toThrow(/unexpected filename|checksum/);
  });
});

describe("required objects", () => {
  it("accepts all required functions", () => {
    expect(
      evaluateFunctionPresence(
        REQUIRED_0012_FUNCTIONS,
        REQUIRED_0012_FUNCTIONS.map((name) => ({ name, present: true })),
      ),
    ).toEqual([]);
  });

  it("rejects a missing function", () => {
    const rows = REQUIRED_0012_FUNCTIONS.map((name) => ({ name, present: true }));
    expect(evaluateFunctionPresence(REQUIRED_0012_FUNCTIONS, rows.slice(1))).toContain(
      `function was not checked: ${REQUIRED_0012_FUNCTIONS[0]}`,
    );
  });

  it("accepts the expected trigger configuration", () => {
    expect(
      evaluateTriggerConfiguration(REQUIRED_0012_TRIGGERS, REQUIRED_0012_TRIGGERS.map(triggerRow)),
    ).toEqual([]);
    expect(REQUIRED_0012_DEFERRED_TRIGGERS).toHaveLength(18);
    expect(REQUIRED_0012_BEFORE_INSERT_TRIGGERS).toHaveLength(3);
    expect(REQUIRED_0012_APPEND_ONLY_TRIGGERS).toHaveLength(2);
    expect(REQUIRED_0012_TRIGGERS).toHaveLength(23);
  });

  it("rejects a wrong trigger table, timing or deferrability", () => {
    const rows = REQUIRED_0012_TRIGGERS.map(triggerRow);
    rows[0] = { ...rows[0]!, table_name: "wrong_table" };
    rows[1] = { ...rows[1]!, tgtype: rows[1]!.tgtype | 2 };
    rows[2] = { ...rows[2]!, tgdeferrable: false };

    const reasons = evaluateTriggerConfiguration(REQUIRED_0012_TRIGGERS, rows).join(" ");
    expect(reasons).toContain("wrong table");
    expect(reasons).toContain("wrong timing");
    expect(reasons).toContain("wrong deferrability");
  });

  it("accepts the expected trigger identities and rejects wrong or disabled ones", () => {
    expect(
      evaluateTriggerIdentity(REQUIRED_0012_TRIGGERS, REQUIRED_0012_TRIGGERS.map(identityRow)),
    ).toEqual([]);

    const wrongFunction = REQUIRED_0012_TRIGGERS.map(identityRow);
    wrongFunction[0] = { ...wrongFunction[0]!, function_name: "wrong_function" };
    expect(evaluateTriggerIdentity(REQUIRED_0012_TRIGGERS, wrongFunction).join(" ")).toContain(
      "wrong function",
    );

    const wrongSchema = REQUIRED_0012_TRIGGERS.map(identityRow);
    wrongSchema[0] = { ...wrongSchema[0]!, function_schema: "public" };
    expect(evaluateTriggerIdentity(REQUIRED_0012_TRIGGERS, wrongSchema).join(" ")).toContain(
      "wrong function schema",
    );

    const disabled = REQUIRED_0012_TRIGGERS.map(identityRow);
    disabled[0] = { ...disabled[0]!, enabled: "D" };
    expect(evaluateTriggerIdentity(REQUIRED_0012_TRIGGERS, disabled).join(" ")).toContain(
      "tgenabled=D",
    );
  });

  it("accepts the expected tables and rejects wrong kinds or extra rows", () => {
    expect(evaluateTablePresence(REQUIRED_0012_TABLES, tableRows())).toEqual([]);
    expect(REQUIRED_0012_TABLES).toHaveLength(12);

    const view = tableRows();
    view[0] = { ...view[0]!, relkind: "v" };
    expect(evaluateTablePresence(REQUIRED_0012_TABLES, view).join(" ")).toContain(
      "is not an ordinary or partitioned table",
    );

    expect(
      evaluateTablePresence(REQUIRED_0012_TABLES, [
        ...tableRows(),
        { name: "identity.unexpected_table", present: true, relkind: "r" },
      ]),
    ).toContain("unexpected table result: identity.unexpected_table");
  });

  it("rejects PUBLIC EXECUTE on a required function", () => {
    const rows = REQUIRED_0012_FUNCTIONS.map((name) => ({
      name,
      public_execute: false,
    }));
    expect(evaluatePublicExecute(REQUIRED_0012_FUNCTIONS, rows)).toEqual([]);
    expect(
      evaluatePublicExecute(REQUIRED_0012_FUNCTIONS, [
        { name: REQUIRED_0012_FUNCTIONS[0] as string, public_execute: true },
        ...rows.slice(1),
      ]),
    ).toContain(`PUBLIC can execute ${REQUIRED_0012_FUNCTIONS[0]}`);
  });

  it("checks the 0010 declarative customer-source objects", () => {
    expect(
      evaluateDeclarative0010({
        column_present: true,
        new_fk_present: true,
        old_fk_present: false,
        old_trigger_present: false,
        old_function_present: false,
      }),
    ).toEqual([]);

    const reasons = evaluateDeclarative0010({
      column_present: false,
      new_fk_present: false,
      old_fk_present: true,
      old_trigger_present: true,
      old_function_present: true,
    }).join(" ");
    expect(reasons).toContain("missing column");
    expect(reasons).toContain("missing constraint");
    expect(reasons).toContain("obsolete constraint");
    expect(reasons).toContain("obsolete trigger");
    expect(reasons).toContain("obsolete function");
  });

  it("decodes AFTER and INSTEAD OF distinctly", () => {
    expect(decodeTriggerType(5).timing).toBe("AFTER");
    expect(decodeTriggerType(69).timing).toBe("INSTEAD");
    expect(decodeTriggerType(7).timing).toBe("BEFORE");
  });
});

describe("source transformation", () => {
  const source = Buffer.from(
    'import x from "y";\n\ndescribe.skip("suite", () => {\n  it("works", () => {});\n});\n',
    "utf8",
  );

  it("counts the activation markers", () => {
    expect(countSkipMarkers(source)).toBe(1);
    expect(countSkipMarkers(Buffer.from("describe(", "utf8"))).toBe(0);
  });

  it("removes exactly the one marker and preserves every other byte", () => {
    const copy = transformSource(source);
    expect(copy).toBe(source.toString("utf8").replace("describe.skip(", "describe("));
  });

  it("rejects zero or two markers", () => {
    expect(() => transformSource(Buffer.from("describe(", "utf8"))).toThrow(
      /exactly one describe\.skip/,
    );
    expect(() =>
      transformSource(Buffer.from("describe.skip( describe.skip(", "utf8")),
    ).toThrow(/exactly one describe\.skip/);
  });
});

describe("temporary tree policy", () => {
  it("plans cleanup without weakening ownership", () => {
    expect(
      planTempCleanup({ treeExists: false, ownershipVerified: false, hasUnsafeFailure: false })
        .action,
    ).toBe("ALREADY_ABSENT");
    expect(
      planTempCleanup({ treeExists: true, ownershipVerified: true, hasUnsafeFailure: true })
        .action,
    ).toBe("PRESERVE");
    expect(
      planTempCleanup({ treeExists: true, ownershipVerified: false, hasUnsafeFailure: false })
        .action,
    ).toBe("PRESERVE");
    expect(
      planTempCleanup({ treeExists: true, ownershipVerified: true, hasUnsafeFailure: false })
        .action,
    ).toBe("DELETE");
  });

  it("requires the exact ownership marker", () => {
    expect(ownsTempDirectory("owner", "owner")).toBe(true);
    expect(ownsTempDirectory("owner ", "owner")).toBe(false);
    expect(ownsTempDirectory(null, "owner")).toBe(false);
  });

  it("lists the exact allowed tree entries", () => {
    expect(expectedTreeNames(true)).toEqual([
      ".harness-owner",
      "package.json",
      "test",
      "node_modules",
    ]);
    expect(expectedTreeNames(false)).toEqual([".harness-owner", "package.json", "test"]);
  });
});

describe("child environment", () => {
  it("strips DATABASE_URL* and PG* and supplies only the test target", () => {
    const parent = {
      PATH: "keep",
      DATABASE_URL: "secret",
      DATABASE_URL_STEP05: "secret",
      PGHOST: "secret",
      PGPASSWORD: "secret",
    };
    const child = buildChildEnvironment(SECRET_URL, parent);
    expect(child.DATABASE_URL).toBeUndefined();
    expect(child.DATABASE_URL_STEP05).toBeUndefined();
    expect(child.PGHOST).toBeUndefined();
    expect(child.PGPASSWORD).toBeUndefined();
    expect(child.DATABASE_URL_TEST).toBe(SECRET_URL);
    expect(child.PATH).toBe("keep");
    expect(parent.DATABASE_URL).toBe("secret");
  });
});

describe("exit codes and postflight after a failing Vitest process", () => {
  it("fails on harness failures or a missing Vitest code", () => {
    expect(exitCodeFor({ failures: 1, vitestExitCode: 0 })).toBe(1);
    expect(exitCodeFor({ failures: 0, vitestExitCode: null })).toBe(1);
  });

  it("keeps a failing Vitest exit code even when postflight finds nothing", () => {
    expect(exitCodeFor({ failures: 0, vitestExitCode: 1 })).toBe(1);
    expect(exitCodeFor({ failures: 0, vitestExitCode: 0 })).toBe(0);
  });
});
