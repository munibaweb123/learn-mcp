import { describe, expect, it } from "vitest";
import {
  REQUIRED_0008_APPEND_ONLY_TRIGGERS,
  REQUIRED_0008_BEFORE_INSERT_GUARDS,
  REQUIRED_0008_DEFERRED_TRIGGERS,
  REQUIRED_0008_FUNCTIONS,
  REQUIRED_0008_TABLES,
  REQUIRED_0008_TRIGGERS,
  assertConfirmedDatabase,
  assertDirectEndpoint,
  assertLedgerAt0008,
  buildChildEnvironment,
  countSkipMarkers,
  databaseFailure,
  databaseNameFromUrl,
  decodeTriggerType,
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
  type TriggerEvent,
  type TriggerExpectation,
  type TriggerIdentityRow,
  type TriggerRow,
  type TriggerTiming,
} from "../../scripts/harness/run-0008-isolated.ts";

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
].map((filename, index) => ({ filename, checksum: hex(index + 1) }));

const APPLIED_0008 = LOCAL_MIGRATIONS.slice(0, 8);

function confirmationArgs(
  overrides: { project?: string; branch?: string; database?: string | null } = {},
): string[] {
  const args = [
    "--confirmed-project",
    overrides.project ?? EXPECTED_PROJECT,
    "--confirmed-branch",
    overrides.branch ?? "br-soft-thunder-bivtmwd0",
  ];
  if (overrides.database !== null) {
    args.push("--confirmed-database", overrides.database ?? EXPECTED_DATABASE);
  }
  return args;
}

/**
 * Encode a timing and event set into the tgtype bitmask PostgreSQL stores.
 * AFTER is the absence of BEFORE and INSTEAD, so it sets no timing bit.
 */
function encodeTriggerType(
  timing: TriggerTiming | "INSTEAD",
  events: readonly TriggerEvent[],
): number {
  let tgtype = 1; // row-level
  if (timing === "BEFORE") tgtype |= 2;
  else if (timing === "INSTEAD") tgtype |= 64;
  for (const event of events) {
    tgtype |= event === "INSERT" ? 4 : event === "UPDATE" ? 16 : 8;
  }
  return tgtype;
}

/** Encode an expectation into the tgtype bitmask PostgreSQL stores. */
function triggerRow(expectation: TriggerExpectation): TriggerRow {
  return {
    tgname: expectation.name,
    table_name: expectation.table,
    tgtype: encodeTriggerType(expectation.timing, expectation.events),
    tgdeferrable: expectation.deferrable,
    tginitdeferred: expectation.initiallyDeferred,
  };
}

function allTriggerRows(): TriggerRow[] {
  return REQUIRED_0008_TRIGGERS.map(triggerRow);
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
  return REQUIRED_0008_TABLES.map((name) => ({
    name,
    present: true,
    relkind: "r",
  }));
}

describe("argument validation", () => {
  it("accepts the expected project, branch and database", () => {
    expect(parseConfirmationArgs(confirmationArgs())).toEqual({
      project: EXPECTED_PROJECT,
      branch: "br-soft-thunder-bivtmwd0",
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
      parseConfirmationArgs(confirmationArgs({ database: "review_0007_validation" })),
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
        "br-soft-thunder-bivtmwd0",
        "--confirmed-database",
      ]),
    ).toThrow(/missing value/);
  });
});

describe("target database identity", () => {
  it("accepts a matching database name, including percent-encoding", () => {
    expect(() => assertConfirmedDatabase(EXPECTED_DATABASE, SECRET_URL)).not.toThrow();
    expect(databaseNameFromUrl(`postgresql://user:pass@host:5432/review%5F0008%5Fvalidation`)).toBe(
      EXPECTED_DATABASE,
    );
  });

  it("rejects a mismatch without leaking URL details", () => {
    let caught: unknown;
    try {
      assertConfirmedDatabase("other_db", SECRET_URL);
    } catch (error) {
      caught = error;
    }
    const message = (caught as Error).message;
    for (const forbidden of ["postgresql://", "url-secret", "hidden-host", EXPECTED_DATABASE, "other_db"]) {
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
      parseDatabaseUrlTest(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`DATABASE_URL_TEST=${SECRET_URL}\n`)])),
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

describe("sanitized diagnostics", () => {
  it("redacts a connection string from a message", () => {
    const message = safeMessage(
      new Error(`connection to ${SECRET_URL} failed for user "url-secret"`),
    );
    expect(message).toContain("[redacted connection string]");
    // The helper redacts URL-shaped values, not every loose occurrence of a
    // component such as the username outside the URL.
    expect(message).not.toContain(SECRET_URL);
    expect(message).not.toContain("postgresql://");
  });

  it("keeps only the error name and SQLSTATE", () => {
    const error = Object.assign(new Error(`connection to ${SECRET_URL} failed`), {
      name: "DatabaseError",
      code: "28P01",
    });
    const failure = databaseFailure("connection", error);
    expect(failure.message).toBe("database connection failed (DatabaseError 28P01)");
    expect(failure.message).not.toContain("hidden-host");
  });
});

describe("migration ledger", () => {
  it("accepts exactly 0001-0008 with matching checksums", () => {
    expect(() => assertLedgerAt0008(LOCAL_MIGRATIONS, APPLIED_0008)).not.toThrow();
  });

  it("rejects a missing migration", () => {
    expect(() =>
      assertLedgerAt0008(LOCAL_MIGRATIONS, APPLIED_0008.slice(0, 7)),
    ).toThrow(/exactly 0001-0008/);
  });

  it("rejects 0009, 0010 and 0011", () => {
    for (const index of [8, 9, 10]) {
      expect(() =>
        assertLedgerAt0008(LOCAL_MIGRATIONS, [
          ...APPLIED_0008,
          LOCAL_MIGRATIONS[index] as MigrationRecord,
        ]),
      ).toThrow(/after 0008/);
    }
  });

  it("rejects a checksum mismatch", () => {
    const changed = APPLIED_0008.map((migration, index) =>
      index === 7 ? { ...migration, checksum: "f".repeat(64) } : migration,
    );
    expect(() => assertLedgerAt0008(LOCAL_MIGRATIONS, changed)).toThrow(
      /checksum does not match/,
    );
  });

  it("rejects an unexpected filename or checksum shape", () => {
    expect(() =>
      assertLedgerAt0008(LOCAL_MIGRATIONS, [
        ...APPLIED_0008.slice(0, 7),
        { filename: "0008_Other.sql", checksum: hex(8) },
      ]),
    ).toThrow(/unexpected filename|checksum/);
    expect(() =>
      assertLedgerAt0008(LOCAL_MIGRATIONS, [
        ...APPLIED_0008.slice(0, 7),
        { filename: "0008_identity_review_integrity.sql", checksum: "not-a-checksum" },
      ]),
    ).toThrow(/unexpected checksum/);
  });
});

describe("required 0008 objects", () => {
  it("accepts all required functions", () => {
    expect(
      evaluateFunctionPresence(
        REQUIRED_0008_FUNCTIONS,
        REQUIRED_0008_FUNCTIONS.map((name) => ({ name, present: true })),
      ),
    ).toEqual([]);
  });

  it("rejects a missing or duplicated function result", () => {
    const rows = REQUIRED_0008_FUNCTIONS.map((name) => ({ name, present: true }));
    expect(
      evaluateFunctionPresence(REQUIRED_0008_FUNCTIONS, rows.slice(1)),
    ).toContain(`function was not checked: ${REQUIRED_0008_FUNCTIONS[0]}`);
    expect(
      evaluateFunctionPresence(REQUIRED_0008_FUNCTIONS, [
        ...rows,
        { name: REQUIRED_0008_FUNCTIONS[0] as string, present: true },
      ]),
    ).toContain(`duplicate function result: ${REQUIRED_0008_FUNCTIONS[0]}`);
  });

  it("accepts the expected trigger configuration", () => {
    expect(evaluateTriggerConfiguration(REQUIRED_0008_TRIGGERS, allTriggerRows())).toEqual([]);
    expect(REQUIRED_0008_DEFERRED_TRIGGERS).toHaveLength(19);
    expect(REQUIRED_0008_BEFORE_INSERT_GUARDS).toHaveLength(2);
    expect(REQUIRED_0008_APPEND_ONLY_TRIGGERS).toHaveLength(2);
  });

  it("rejects a wrong table, timing, events, deferrability or initial state", () => {
    const rows = allTriggerRows();
    rows[0] = { ...rows[0]!, table_name: "wrong_table" };
    rows[1] = { ...rows[1]!, tgtype: rows[1]!.tgtype | 2 };
    rows[2] = { ...rows[2]!, tgtype: rows[2]!.tgtype ^ 4 };
    rows[3] = { ...rows[3]!, tgdeferrable: false };
    rows[4] = { ...rows[4]!, tginitdeferred: false };

    const reasons = evaluateTriggerConfiguration(REQUIRED_0008_TRIGGERS, rows).join(" ");
    expect(reasons).toContain("wrong table");
    expect(reasons).toContain("wrong timing");
    expect(reasons).toContain("wrong events");
    expect(reasons).toContain("wrong deferrability");
    expect(reasons).toContain("wrong initially-deferred state");
  });

  it("rejects a missing or duplicated trigger", () => {
    expect(
      evaluateTriggerConfiguration(REQUIRED_0008_TRIGGERS, allTriggerRows().slice(1)),
    ).toContain(`missing trigger: ${REQUIRED_0008_TRIGGERS[0]?.name}`);
    expect(
      evaluateTriggerConfiguration(REQUIRED_0008_TRIGGERS, [
        ...allTriggerRows(),
        triggerRow(REQUIRED_0008_TRIGGERS[0]!),
      ]),
    ).toContain(`duplicate or ambiguous trigger: ${REQUIRED_0008_TRIGGERS[0]?.name}`);
  });

  it("rejects PUBLIC EXECUTE and missing privilege results", () => {
    const rows = REQUIRED_0008_FUNCTIONS.map((name) => ({ name, public_execute: false }));
    expect(evaluatePublicExecute(REQUIRED_0008_FUNCTIONS, rows)).toEqual([]);
    expect(
      evaluatePublicExecute(REQUIRED_0008_FUNCTIONS, [
        { name: REQUIRED_0008_FUNCTIONS[0] as string, public_execute: true },
        ...rows.slice(1),
      ]),
    ).toContain(`PUBLIC can execute ${REQUIRED_0008_FUNCTIONS[0]}`);
    expect(evaluatePublicExecute(REQUIRED_0008_FUNCTIONS, rows.slice(1))).toContain(
      `EXECUTE privilege was not checked: ${REQUIRED_0008_FUNCTIONS[0]}`,
    );
  });

  it("decodes known tgtype bitmasks", () => {
    expect(decodeTriggerType(7)).toEqual({
      timing: "BEFORE",
      events: ["INSERT"],
      row: true,
    });
    expect(decodeTriggerType(27)).toEqual({
      timing: "BEFORE",
      events: ["UPDATE", "DELETE"],
      row: true,
    });
    expect(decodeTriggerType(5)).toEqual({
      timing: "AFTER",
      events: ["INSERT"],
      row: true,
    });
    expect(decodeTriggerType(21)).toEqual({
      timing: "AFTER",
      events: ["INSERT", "UPDATE"],
      row: true,
    });
    expect(decodeTriggerType(25)).toEqual({
      timing: "AFTER",
      events: ["UPDATE", "DELETE"],
      row: true,
    });
    expect(decodeTriggerType(29)).toEqual({
      timing: "AFTER",
      events: ["INSERT", "UPDATE", "DELETE"],
      row: true,
    });
  });

  it("decodes AFTER and INSTEAD OF distinctly", () => {
    expect(decodeTriggerType(5).timing).toBe("AFTER");
    expect(decodeTriggerType(69).timing).toBe("INSTEAD");
    expect(decodeTriggerType(69).timing).not.toBe(decodeTriggerType(5).timing);
  });

  it("encodes AFTER and INSTEAD OF distinctly", () => {
    expect(encodeTriggerType("AFTER", ["INSERT"])).toBe(5);
    expect(encodeTriggerType("BEFORE", ["INSERT"])).toBe(7);
    expect(encodeTriggerType("INSTEAD", ["INSERT"])).toBe(69);
  });
});

describe("trigger function identity", () => {
  it("accepts all 23 correct trigger identities", () => {
    expect(REQUIRED_0008_TRIGGERS).toHaveLength(23);
    expect(
      evaluateTriggerIdentity(
        REQUIRED_0008_TRIGGERS,
        REQUIRED_0008_TRIGGERS.map(identityRow),
      ),
    ).toEqual([]);
  });

  it("rejects a wrong function name", () => {
    const rows = REQUIRED_0008_TRIGGERS.map(identityRow);
    rows[0] = {
      ...rows[0]!,
      function_name: "wrong_function",
    };
    expect(evaluateTriggerIdentity(REQUIRED_0008_TRIGGERS, rows).join(" ")).toContain(
      "wrong function for trigger",
    );
  });

  it("rejects a wrong function schema", () => {
    const rows = REQUIRED_0008_TRIGGERS.map(identityRow);
    rows[0] = { ...rows[0]!, function_schema: "public" };
    expect(evaluateTriggerIdentity(REQUIRED_0008_TRIGGERS, rows).join(" ")).toContain(
      "wrong function schema for trigger",
    );
  });

  it("rejects a wrong function signature", () => {
    const rows = REQUIRED_0008_TRIGGERS.map(identityRow);
    rows[0] = {
      ...rows[0]!,
      function_args: 1,
    };
    expect(evaluateTriggerIdentity(REQUIRED_0008_TRIGGERS, rows).join(" ")).toContain(
      "wrong function signature for trigger",
    );
  });

  it("rejects a missing identity row", () => {
    expect(
      evaluateTriggerIdentity(
        REQUIRED_0008_TRIGGERS,
        REQUIRED_0008_TRIGGERS.slice(1).map(identityRow),
      ),
    ).toContain(`missing trigger identity: ${REQUIRED_0008_TRIGGERS[0]!.name}`);
  });

  it("rejects a duplicate identity row", () => {
    const rows = REQUIRED_0008_TRIGGERS.map(identityRow);
    rows.push(identityRow(REQUIRED_0008_TRIGGERS[0]!));
    expect(evaluateTriggerIdentity(REQUIRED_0008_TRIGGERS, rows)).toContain(
      `duplicate or ambiguous trigger identity: ${REQUIRED_0008_TRIGGERS[0]!.name}`,
    );
  });

  it("rejects disabled, replica-only and always-enabled triggers", () => {
    for (const state of ["D", "R", "A"]) {
      const rows = REQUIRED_0008_TRIGGERS.map(identityRow);
      rows[0] = { ...rows[0]!, enabled: state };
      expect(evaluateTriggerIdentity(REQUIRED_0008_TRIGGERS, rows).join(" ")).toContain(
        `tgenabled=${state}`,
      );
    }
  });
});

describe("required table presence", () => {
  it("accepts all 13 expected tables", () => {
    expect(REQUIRED_0008_TABLES).toHaveLength(13);
    expect(evaluateTablePresence(REQUIRED_0008_TABLES, tableRows())).toEqual([]);
  });

  it("rejects a missing row", () => {
    expect(
      evaluateTablePresence(REQUIRED_0008_TABLES, tableRows().slice(1)),
    ).toContain(`table was not checked: ${REQUIRED_0008_TABLES[0]}`);
  });

  it("rejects a table with false presence", () => {
    const rows = tableRows();
    rows[0] = { ...rows[0]!, present: false, relkind: null };
    expect(evaluateTablePresence(REQUIRED_0008_TABLES, rows)).toContain(
      `missing table: ${REQUIRED_0008_TABLES[0]}`,
    );
  });

  it("rejects a duplicate row", () => {
    const rows = tableRows();
    rows.push({ ...rows[0]! });
    expect(evaluateTablePresence(REQUIRED_0008_TABLES, rows)).toContain(
      `duplicate table result: ${REQUIRED_0008_TABLES[0]}`,
    );
  });

  it("rejects an unexpected row name", () => {
    expect(
      evaluateTablePresence(REQUIRED_0008_TABLES, [
        ...tableRows(),
        { name: "identity.unexpected_table", present: true, relkind: "r" },
      ]),
    ).toContain("unexpected table result: identity.unexpected_table");
  });

  it("accepts a partitioned table and rejects other relation kinds", () => {
    const partitioned = tableRows();
    partitioned[0] = { ...partitioned[0]!, relkind: "p" };
    expect(evaluateTablePresence(REQUIRED_0008_TABLES, partitioned)).toEqual([]);

    for (const relkind of ["v", "m", "S", "i", null]) {
      const rows = tableRows();
      rows[0] = { ...rows[0]!, relkind };
      expect(evaluateTablePresence(REQUIRED_0008_TABLES, rows).join(" ")).toContain(
        "is not an ordinary or partitioned table",
      );
    }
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
    expect(countSkipMarkers(Buffer.from(copy, "utf8"))).toBe(0);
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

describe("exit codes", () => {
  it("fails on harness failures or a missing Vitest code", () => {
    expect(exitCodeFor({ failures: 1, vitestExitCode: 0 })).toBe(1);
    expect(exitCodeFor({ failures: 0, vitestExitCode: null })).toBe(1);
  });

  it("returns the Vitest exit code otherwise", () => {
    expect(exitCodeFor({ failures: 0, vitestExitCode: 0 })).toBe(0);
    expect(exitCodeFor({ failures: 0, vitestExitCode: 3 })).toBe(3);
  });
});
