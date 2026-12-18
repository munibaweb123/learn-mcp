import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  assertConfirmedDatabase,
  assertExactNames,
  assertLedgerAt0007,
  assertNormalFileStat,
  assertRequired0007Tables,
  assertRequired0007Triggers,
  buildChildEnvironment,
  buildVitestArgs,
  closeClientSafely,
  countSkipMarkers,
  databaseFailure,
  databaseNameFromUrl,
  expectedTreeNames,
  HarnessError,
  ownsTempDirectory,
  parseConfirmationArgs,
  parseDatabaseUrlTest,
  planTempCleanup,
  preflight,
  REQUIRED_0007_TABLES,
  REQUIRED_0007_TRIGGERS,
  sha256,
  shouldPreserveTempTree,
  transformSource,
  withDatabaseClient,
  type MigrationRecord,
  type PreflightClient,
  type TablePresence,
  type TriggerPresence,
} from "../../scripts/harness/run-0007-isolated.ts";

const SECRET_URL =
  "postgresql://user:url-secret@hidden-host.invalid:5432/review-db?sslmode=require";

/** A synthetic pg-like error: raw details must never reach a report. */
function syntheticDatabaseError(): Error {
  return Object.assign(
    new Error(
      `connection to ${SECRET_URL} failed for user "url-secret" on database "review-db"`,
    ),
    { name: "DatabaseError", code: "28P01" },
  );
}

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

function confirmationArgs(
  overrides: { project?: string; branch?: string; database?: string | null } = {},
): string[] {
  const args = [
    "--confirmed-project",
    overrides.project ?? "gentle-wave-30714092",
    "--confirmed-branch",
    overrides.branch ?? "br-test-123",
  ];
  if (overrides.database !== null) {
    args.push("--confirmed-database", overrides.database ?? "review-db");
  }
  return args;
}

describe("harness confirmation arguments", () => {
  it("accepts the expected project, a valid branch and a database", () => {
    expect(parseConfirmationArgs(confirmationArgs())).toEqual({
      project: "gentle-wave-30714092",
      branch: "br-test-123",
      database: "review-db",
    });
  });

  it("requires all three confirmations", () => {
    expect(() => parseConfirmationArgs(confirmationArgs({ database: null }))).toThrow(
      /confirm the project, branch and database/,
    );
    expect(() =>
      parseConfirmationArgs([
        "--confirmed-project",
        "gentle-wave-30714092",
        "--confirmed-database",
        "review-db",
      ]),
    ).toThrow(/confirm the project, branch and database/);
  });

  it("keeps the project confirmation", () => {
    expect(() =>
      parseConfirmationArgs(confirmationArgs({ project: "another-project" })),
    ).toThrow(/confirmed project does not match/);
  });

  it("validates the branch shape without inferring it from a URL", () => {
    for (const branch of ["not-a-branch", "br-", "BR-test", "br-test_1"]) {
      expect(() => parseConfirmationArgs(confirmationArgs({ branch }))).toThrow(
        /confirmed branch is not a valid Neon branch ID/,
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
        "gentle-wave-30714092",
        "--confirmed-branch",
        "br-test-123",
        "--confirmed-database",
      ]),
    ).toThrow(/missing value/);
  });
});

describe("strict environment parsing", () => {
  it("accepts one well-formed DATABASE_URL_TEST line", () => {
    const value = "postgresql://user:pass@host.invalid:5432/review-db";
    expect(parseDatabaseUrlTest(Buffer.from(`DATABASE_URL_TEST=${value}\n`))).toBe(
      value,
    );
  });

  it("rejects a BOM", () => {
    const bytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("DATABASE_URL_TEST=x\n"),
    ]);
    expect(() => parseDatabaseUrlTest(bytes)).toThrow(/BOM/);
  });

  it("rejects duplicate keys", () => {
    expect(() =>
      parseDatabaseUrlTest(
        Buffer.from("DATABASE_URL_TEST=first\nDATABASE_URL_TEST=second\n"),
      ),
    ).toThrow(/duplicates DATABASE_URL_TEST/);
  });

  it("rejects unexpected database targets", () => {
    expect(() =>
      parseDatabaseUrlTest(Buffer.from("DATABASE_URL=secret-value\n")),
    ).toThrow(/unexpected database target/);
    expect(() =>
      parseDatabaseUrlTest(Buffer.from("DATABASE_URL_STEP06=secret-value\n")),
    ).toThrow(/unexpected database target/);
  });

  it("rejects exported, empty, whitespace-padded, malformed and unsafe lines", () => {
    expect(() =>
      parseDatabaseUrlTest(Buffer.from("export DATABASE_URL_TEST=x\n")),
    ).toThrow(/exports a database target/);
    expect(() => parseDatabaseUrlTest(Buffer.from("DATABASE_URL_TEST=\n"))).toThrow(
      /empty value/,
    );
    expect(() =>
      parseDatabaseUrlTest(Buffer.from(" DATABASE_URL_TEST=x\n")),
    ).toThrow(/surrounding whitespace/);
    expect(() => parseDatabaseUrlTest(Buffer.from("DATABASE_URL_TEST\n"))).toThrow(
      /malformed/,
    );
    expect(() =>
      parseDatabaseUrlTest(Buffer.from("DATABASE_URL_TEST=postgres://host/db#frag\n")),
    ).toThrow(/disallowed value character/);
  });

  it("rejects a missing target", () => {
    expect(() => parseDatabaseUrlTest(Buffer.from("OTHER=value\n"))).toThrow(
      /DATABASE_URL_TEST is missing/,
    );
  });

  it("never echoes a value in an error", () => {
    let caught: unknown;
    try {
      parseDatabaseUrlTest(Buffer.from(`DATABASE_URL_TEST=${SECRET_URL}#bad\n`));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HarnessError);
    const message = (caught as Error).message;
    for (const forbidden of [
      "postgresql://",
      "url-secret",
      "hidden-host",
      "review-db",
      SECRET_URL,
    ]) {
      expect(message).not.toContain(forbidden);
    }
  });
});

describe("child environment isolation", () => {
  it("keeps only the permitted test target and does not mutate the parent", () => {
    const parent = {
      PATH: "path-value",
      DATABASE_URL: "development-value",
      DATABASE_URL_STEP06: "step-value",
      KEEP: "kept",
    };

    const child = buildChildEnvironment("test-only", parent);

    expect(child).toEqual({
      PATH: "path-value",
      KEEP: "kept",
      DATABASE_URL_TEST: "test-only",
    });
    expect(parent).toEqual({
      PATH: "path-value",
      DATABASE_URL: "development-value",
      DATABASE_URL_STEP06: "step-value",
      KEEP: "kept",
    });
  });
});

describe("confirmed database identity", () => {
  it("accepts a matching database name", () => {
    expect(databaseNameFromUrl(SECRET_URL)).toBe("review-db");
    expect(() => assertConfirmedDatabase("review-db", SECRET_URL)).not.toThrow();
  });

  it("decodes a percent-encoded database name", () => {
    const url =
      "postgresql://user:url-secret@hidden-host.invalid:5432/review%2Ddb";
    expect(databaseNameFromUrl(url)).toBe("review-db");
    expect(() => assertConfirmedDatabase("review-db", url)).not.toThrow();
  });

  it("rejects a mismatched database without leaking URL details", () => {
    let caught: unknown;
    try {
      assertConfirmedDatabase("other-db", SECRET_URL);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HarnessError);
    const message = (caught as Error).message;
    for (const forbidden of [
      "postgresql://",
      "url-secret",
      "hidden-host",
      "review-db",
      "other-db",
    ]) {
      expect(message).not.toContain(forbidden);
    }
  });

  it("rejects malformed, empty and unsafe database paths", () => {
    expect(() => databaseNameFromUrl("not a url")).toThrow(/not valid/);
    expect(() =>
      databaseNameFromUrl("postgresql://user:secret@host.invalid:5432/"),
    ).toThrow(/no database name/);
    expect(() =>
      databaseNameFromUrl("postgresql://user:secret@host.invalid:5432/review%2Fdb"),
    ).toThrow(/not valid/);
    expect(() =>
      databaseNameFromUrl("postgresql://user:secret@host.invalid:5432/review%00db"),
    ).toThrow(/not valid/);
    expect(() =>
      databaseNameFromUrl("postgresql://user:secret@host.invalid:5432/review%zz"),
    ).toThrow(/not valid/);
  });
});

describe("database failure sanitization", () => {
  it("keeps only the error name and SQLSTATE", () => {
    const failure = databaseFailure("connection", syntheticDatabaseError());

    expect(failure).toBeInstanceOf(HarnessError);
    expect(failure.message).toBe(
      "database connection failed (DatabaseError 28P01)",
    );
  });

  it("never includes host, user, database or the raw message", () => {
    for (const stage of ["connection", "preflight", "rollback", "close"] as const) {
      const message = databaseFailure(stage, syntheticDatabaseError()).message;
      for (const forbidden of [
        "postgresql://",
        "url-secret",
        "hidden-host",
        "review-db",
        "failed for user",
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
    expect(failure.message).not.toContain("url-secret");
  });
});

describe("exact .skip removal", () => {
  it("removes only the single marker", () => {
    const source = Buffer.from(
      'const note = "keep .skip here";\ndescribe.skip("suite", () => {});\n',
    );
    const copy = transformSource(source);

    expect(copy).toBe(
      'const note = "keep .skip here";\ndescribe("suite", () => {});\n',
    );
    expect(Buffer.byteLength(copy)).toBe(source.length - 5);
    expect(copy.replace("describe(", "describe.skip(")).toBe(source.toString("utf8"));
  });

  it("rejects a missing marker", () => {
    expect(() => transformSource(Buffer.from('describe("suite", () => {});\n'))).toThrow(
      /exactly one describe\.skip/,
    );
  });

  it("rejects more than one marker", () => {
    const source = Buffer.from(
      'describe.skip("one", () => {});\ndescribe.skip("two", () => {});\n',
    );
    expect(() => transformSource(source)).toThrow(/exactly one describe\.skip/);
  });

  it("rejects a source with a BOM", () => {
    const bytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('describe.skip("suite", () => {});\n'),
    ]);
    expect(() => transformSource(bytes)).toThrow(/BOM/);
  });

  it("counts markers without changing the source", () => {
    const none = Buffer.from('describe("suite", () => {});\n');
    const one = Buffer.from('describe.skip("suite", () => {});\n');
    const two = Buffer.from(
      'describe.skip("one", () => {});\ndescribe.skip("two", () => {});\n',
    );

    expect(countSkipMarkers(none)).toBe(0);
    expect(countSkipMarkers(one)).toBe(1);
    expect(countSkipMarkers(two)).toBe(2);
    expect(one.toString("utf8")).toBe('describe.skip("suite", () => {});\n');
  });
});

describe("source hashing", () => {
  it("matches the known SHA-256 vector for abc", () => {
    expect(sha256(Buffer.from("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("is deterministic and changes with the input", () => {
    expect(sha256(Buffer.from("same"))).toBe(sha256(Buffer.from("same")));
    expect(sha256(Buffer.from("same"))).not.toBe(sha256(Buffer.from("other")));
  });
});

describe("vitest invocation", () => {
  it("targets only the temporary 0007 test copy", () => {
    const tempDir = path.join("tmp", "learn-mcp-0007-test");
    const args = buildVitestArgs(tempDir);
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");

    expect(args[0]).toBe(path.join(repoRoot, "node_modules", "vitest", "vitest.mjs"));
    expect(args[args.indexOf("--config") + 1]).toBe(
      path.join(repoRoot, "vitest.migrations.config.ts"),
    );
    expect(args[args.indexOf("--root") + 1]).toBe(tempDir);
    expect(args[args.length - 1]).toBe("test/migrations/0007.integration.test.ts");
    expect(args.join(" ")).not.toContain("0006");
  });
});

describe("temporary directory inventory", () => {
  it("declares the exact entries with and without the junction", () => {
    expect(expectedTreeNames(true)).toEqual([
      ".harness-owner",
      "package.json",
      "test",
      "node_modules",
    ]);
    expect(expectedTreeNames(false)).toEqual([
      ".harness-owner",
      "package.json",
      "test",
    ]);
  });

  it("accepts exactly the expected names, case-insensitively", () => {
    expect(() =>
      assertExactNames(
        ["NODE_MODULES", "Test", "package.JSON", ".harness-owner"],
        expectedTreeNames(true),
      ),
    ).not.toThrow();
  });

  it("rejects missing or extra entries", () => {
    expect(() =>
      assertExactNames(
        ["package.json", "test"],
        expectedTreeNames(false),
      ),
    ).toThrow(/unexpected entries/);
    expect(() =>
      assertExactNames(
        [".harness-owner", "package.json", "test", "extra"],
        expectedTreeNames(false),
      ),
    ).toThrow(/unexpected entries/);
  });
});

describe("cleanup safety", () => {
  it("preserves the tree when junction or tree state is uncertain", () => {
    expect(shouldPreserveTempTree([])).toBe(false);
    expect(shouldPreserveTempTree(["RUN"])).toBe(false);
    expect(shouldPreserveTempTree(["TREE"])).toBe(true);
    expect(shouldPreserveTempTree(["JUNCTION"])).toBe(true);
    expect(shouldPreserveTempTree(["RUN", "TREE"])).toBe(true);
  });

  it("deletes only when the ownership marker matches exactly", () => {
    expect(ownsTempDirectory("owner-token", "owner-token")).toBe(true);
    expect(ownsTempDirectory("owner-token", "different-token")).toBe(false);
    expect(ownsTempDirectory(null, "owner-token")).toBe(false);
  });

  it("reports an already absent directory as absent, not preserved", () => {
    expect(
      planTempCleanup({
        treeExists: false,
        ownershipVerified: false,
        hasUnsafeFailure: true,
      }),
    ).toEqual({
      action: "ALREADY_ABSENT",
      reason: "temporary directory is already absent",
    });
  });

  it("preserves a tree with unsafe state or unverified ownership", () => {
    expect(
      planTempCleanup({
        treeExists: true,
        ownershipVerified: true,
        hasUnsafeFailure: true,
      }).action,
    ).toBe("PRESERVE");
    expect(
      planTempCleanup({
        treeExists: true,
        ownershipVerified: false,
        hasUnsafeFailure: false,
      }).action,
    ).toBe("PRESERVE");
  });

  it("deletes only an owned, verified tree with no unsafe failure", () => {
    expect(
      planTempCleanup({
        treeExists: true,
        ownershipVerified: true,
        hasUnsafeFailure: false,
      }).action,
    ).toBe("DELETE");
  });
});

describe("repository input file validation", () => {
  it("accepts a normal file", () => {
    expect(() =>
      assertNormalFileStat({
        isFile: () => true,
        isSymbolicLink: () => false,
      }),
    ).not.toThrow();
  });

  it("rejects symlinks, junctions and directories", () => {
    for (const stat of [
      { isFile: () => true, isSymbolicLink: () => true },
      { isFile: () => false, isSymbolicLink: () => false },
      { isFile: () => false, isSymbolicLink: () => true },
    ]) {
      expect(() => assertNormalFileStat(stat)).toThrow(/normal file/);
    }
  });
});

describe("migration ledger preflight", () => {
  it("accepts exactly 0001-0007 with matching checksums", () => {
    expect(() => assertLedgerAt0007(LOCAL_MIGRATIONS, APPLIED_0007)).not.toThrow();
  });

  it("rejects a ledger with fewer than seven migrations", () => {
    expect(() =>
      assertLedgerAt0007(LOCAL_MIGRATIONS, APPLIED_0007.slice(0, 6)),
    ).toThrow(/exactly 0001-0007/);
  });

  it("rejects any migration after 0007", () => {
    expect(() =>
      assertLedgerAt0007(LOCAL_MIGRATIONS, [
        ...APPLIED_0007,
        LOCAL_MIGRATIONS[7] as MigrationRecord,
      ]),
    ).toThrow(/after 0007/);
  });

  it("rejects a changed checksum", () => {
    const changed = APPLIED_0007.map((migration, index) =>
      index === 3 ? { ...migration, checksum: "f".repeat(64) } : migration,
    );
    expect(() => assertLedgerAt0007(LOCAL_MIGRATIONS, changed)).toThrow(
      /checksum does not match/,
    );
  });

  it("rejects a ledger row that replaces an expected migration", () => {
    const replaced = [
      ...APPLIED_0007.slice(0, 6),
      LOCAL_MIGRATIONS[8] as MigrationRecord,
    ];
    expect(() => assertLedgerAt0007(LOCAL_MIGRATIONS, replaced)).toThrow(
      /after 0007/,
    );
  });

  it("rejects a local range that is missing 0007", () => {
    const without0007 = LOCAL_MIGRATIONS.filter(
      (migration) => migration.filename.slice(0, 4) !== "0007",
    );
    expect(() => assertLedgerAt0007(without0007, APPLIED_0007)).toThrow(
      /local migrations do not contain exactly 0001-0007/,
    );
  });

  it("rejects unexpected filename or checksum shapes", () => {
    expect(() =>
      assertLedgerAt0007(LOCAL_MIGRATIONS, [
        ...APPLIED_0007.slice(0, 6),
        { filename: "bad.sql", checksum: hex(1) },
      ]),
    ).toThrow(/unexpected filename/);
    expect(() =>
      assertLedgerAt0007(LOCAL_MIGRATIONS, [
        ...APPLIED_0007.slice(0, 6),
        { filename: "0007_identity_review_projections.sql", checksum: "short" },
      ]),
    ).toThrow(/unexpected checksum/);
  });
});

describe("required 0007 catalog objects", () => {
  it("accepts all required tables and triggers", () => {
    expect(() =>
      assertRequired0007Tables(
        REQUIRED_0007_TABLES.map((name) => ({ name, present: true })),
      ),
    ).not.toThrow();
    expect(() =>
      assertRequired0007Triggers(
        REQUIRED_0007_TRIGGERS.map((trigger) => ({
          table_schema: "identity",
          table_name: trigger.table,
          tgname: trigger.trigger,
        })),
      ),
    ).not.toThrow();
  });

  it("rejects a missing table", () => {
    const rows: TablePresence[] = REQUIRED_0007_TABLES.slice(1).map((name) => ({
      name,
      present: true,
    }));
    expect(() => assertRequired0007Tables(rows)).toThrow(/table is missing/);
    expect(() =>
      assertRequired0007Tables(
        REQUIRED_0007_TABLES.map((name) => ({ name, present: false })),
      ),
    ).toThrow(/table is missing/);
  });

  it("rejects a missing or misplaced trigger", () => {
    const rows: TriggerPresence[] = REQUIRED_0007_TRIGGERS.slice(1).map(
      (trigger) => ({
        table_schema: "identity",
        table_name: trigger.table,
        tgname: trigger.trigger,
      }),
    );
    expect(() => assertRequired0007Triggers(rows)).toThrow(/trigger is missing/);
    expect(() =>
      assertRequired0007Triggers([
        {
          table_schema: "identity",
          table_name: "wrong_table",
          tgname: REQUIRED_0007_TRIGGERS[0].trigger,
        },
        {
          table_schema: "identity",
          table_name: REQUIRED_0007_TRIGGERS[1].table,
          tgname: REQUIRED_0007_TRIGGERS[1].trigger,
        },
      ]),
    ).toThrow(/trigger is missing/);
  });

  it("rejects same-named triggers outside the identity schema", () => {
    expect(() =>
      assertRequired0007Triggers(
        REQUIRED_0007_TRIGGERS.map((trigger) => ({
          table_schema: "public",
          table_name: trigger.table,
          tgname: trigger.trigger,
        })),
      ),
    ).toThrow(/trigger is missing/);
  });
});

type FakeOverrides = {
  database?: string;
  ledger?: MigrationRecord[];
  tables?: TablePresence[];
  triggers?: TriggerPresence[];
  failOn?: { text: string; error: unknown };
};

function fakePreflightClient(overrides: FakeOverrides = {}): {
  client: PreflightClient;
  calls: Array<{ text: string; values?: unknown[] }>;
} {
  const calls: Array<{ text: string; values?: unknown[] }> = [];
  const query = vi.fn(async (text: string, values?: unknown[]) => {
    calls.push({ text, values });
    const injectedFailure = overrides.failOn;
    if (injectedFailure && text.includes(injectedFailure.text)) {
      throw injectedFailure.error;
    }
    if (text === "BEGIN READ ONLY" || text === "ROLLBACK") return { rows: [] };
    if (text.includes("current_database")) {
      return { rows: [{ database: overrides.database ?? "review-db" }] };
    }
    if (text.includes("schema_migrations")) {
      return { rows: overrides.ledger ?? APPLIED_0007 };
    }
    if (text.includes("to_regclass")) {
      return {
        rows:
          overrides.tables ??
          REQUIRED_0007_TABLES.map((name) => ({ name, present: true })),
      };
    }
    if (text.includes("pg_trigger")) {
      return {
        rows:
          overrides.triggers ??
          REQUIRED_0007_TRIGGERS.map((trigger) => ({
            table_schema: "identity",
            table_name: trigger.table,
            tgname: trigger.trigger,
          })),
      };
    }
    throw new Error(`unexpected query: ${text}`);
  });

  return { client: { query }, calls };
}

describe("read-only preflight execution", () => {
  it("runs inside a read-only transaction and always rolls back", async () => {
    const { client, calls } = fakePreflightClient();

    await preflight(client, {
      database: "review-db",
      localMigrations: LOCAL_MIGRATIONS,
    });

    expect(calls[0]?.text).toBe("BEGIN READ ONLY");
    expect(calls[calls.length - 1]?.text).toBe("ROLLBACK");
    for (const call of calls) {
      expect(call.text).toMatch(/^(BEGIN READ ONLY|ROLLBACK|SELECT)\b/i);
    }
  });

  it("queries the five tables and the two trigger names", async () => {
    const { client, calls } = fakePreflightClient();

    await preflight(client, {
      database: "review-db",
      localMigrations: LOCAL_MIGRATIONS,
    });

    const tableCall = calls.find((call) => call.text.includes("to_regclass"));
    expect(tableCall?.values?.[0]).toEqual([...REQUIRED_0007_TABLES]);

    const triggerCall = calls.find((call) => call.text.includes("pg_trigger"));
    expect(triggerCall?.text).toContain("pg_namespace");
    expect(triggerCall?.text).toContain("n.nspname = 'identity'");
    expect(triggerCall?.values?.[0]).toEqual(
      REQUIRED_0007_TRIGGERS.map((trigger) => trigger.trigger),
    );
  });

  it("rejects a database mismatch without echoing either name", async () => {
    const { client, calls } = fakePreflightClient({ database: "other-db" });
    let caught: unknown;
    try {
      await preflight(client, {
        database: "review-db",
        localMigrations: LOCAL_MIGRATIONS,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HarnessError);
    const message = (caught as Error).message;
    expect(message).not.toContain("review-db");
    expect(message).not.toContain("other-db");
    expect(calls[calls.length - 1]?.text).toBe("ROLLBACK");
  });

  it("rejects a ledger beyond 0007 before checking objects", async () => {
    const { client } = fakePreflightClient({
      ledger: [...APPLIED_0007, LOCAL_MIGRATIONS[7] as MigrationRecord],
    });

    await expect(
      preflight(client, {
        database: "review-db",
        localMigrations: LOCAL_MIGRATIONS,
      }),
    ).rejects.toThrow(/after 0007/);
  });

  it("rejects a changed checksum", async () => {
    const { client } = fakePreflightClient({
      ledger: APPLIED_0007.map((migration, index) =>
        index === 2 ? { ...migration, checksum: "f".repeat(64) } : migration,
      ),
    });

    await expect(
      preflight(client, {
        database: "review-db",
        localMigrations: LOCAL_MIGRATIONS,
      }),
    ).rejects.toThrow(/checksum does not match/);
  });

  it("rejects a missing table", async () => {
    const { client } = fakePreflightClient({
      tables: REQUIRED_0007_TABLES.slice(1).map((name) => ({
        name,
        present: true,
      })),
    });

    await expect(
      preflight(client, {
        database: "review-db",
        localMigrations: LOCAL_MIGRATIONS,
      }),
    ).rejects.toThrow(/table is missing/);
  });

  it("rejects a missing trigger", async () => {
    const { client } = fakePreflightClient({
      triggers: REQUIRED_0007_TRIGGERS.slice(1).map((trigger) => ({
        table_schema: "identity",
        table_name: trigger.table,
        tgname: trigger.trigger,
      })),
    });

    await expect(
      preflight(client, {
        database: "review-db",
        localMigrations: LOCAL_MIGRATIONS,
      }),
    ).rejects.toThrow(/trigger is missing/);
  });

  it("rejects a same-named trigger outside identity", async () => {
    const { client } = fakePreflightClient({
      triggers: REQUIRED_0007_TRIGGERS.map((trigger) => ({
        table_schema: "public",
        table_name: trigger.table,
        tgname: trigger.trigger,
      })),
    });

    await expect(
      preflight(client, {
        database: "review-db",
        localMigrations: LOCAL_MIGRATIONS,
      }),
    ).rejects.toThrow(/trigger is missing/);
  });

  it("sanitizes a failed BEGIN and does not issue a rollback", async () => {
    const { client, calls } = fakePreflightClient({
      failOn: { text: "BEGIN READ ONLY", error: syntheticDatabaseError() },
    });

    await expect(
      preflight(client, {
        database: "review-db",
        localMigrations: LOCAL_MIGRATIONS,
      }),
    ).rejects.toThrow("database preflight failed (DatabaseError 28P01)");
    expect(calls.map((call) => call.text)).toEqual(["BEGIN READ ONLY"]);
  });

  it("sanitizes a failed preflight query", async () => {
    const { client } = fakePreflightClient({
      failOn: { text: "to_regclass", error: syntheticDatabaseError() },
    });

    let caught: unknown;
    try {
      await preflight(client, {
        database: "review-db",
        localMigrations: LOCAL_MIGRATIONS,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HarnessError);
    expect((caught as Error).message).toBe(
      "database preflight failed (DatabaseError 28P01)",
    );
    for (const forbidden of ["postgresql://", "url-secret", "hidden-host", "review-db"]) {
      expect((caught as Error).message).not.toContain(forbidden);
    }
  });

  it("preserves the original failure when rollback also fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client } = fakePreflightClient({
      database: "other-db",
      failOn: { text: "ROLLBACK", error: syntheticDatabaseError() },
    });

    let caught: unknown;
    try {
      await preflight(client, {
        database: "review-db",
        localMigrations: LOCAL_MIGRATIONS,
      });
    } catch (error) {
      caught = error;
    }

    const logged = log.mock.calls.flat().join(" ");
    log.mockRestore();

    expect(caught).toBeInstanceOf(HarnessError);
    expect((caught as HarnessError).code).toBe("DATABASE_MISMATCH");
    expect((caught as Error).message).not.toContain("hidden-host");

    expect(logged).toContain("database rollback failed (DatabaseError 28P01)");
    expect(logged).not.toContain("hidden-host");
    expect(logged).not.toContain("url-secret");
  });

  it("reports a rollback-only failure safely", async () => {
    const { client } = fakePreflightClient({
      failOn: { text: "ROLLBACK", error: syntheticDatabaseError() },
    });

    await expect(
      preflight(client, {
        database: "review-db",
        localMigrations: LOCAL_MIGRATIONS,
      }),
    ).rejects.toThrow("database rollback failed (DatabaseError 28P01)");
  });
});

describe("database client lifecycle", () => {
  it("closes the client after a failed connection and reports a safe error", async () => {
    const connect = vi.fn(async () => {
      throw syntheticDatabaseError();
    });
    const end = vi.fn(async () => {});
    const work = vi.fn(async () => "unused");

    let caught: unknown;
    try {
      await withDatabaseClient({ connect, end }, work);
    } catch (error) {
      caught = error;
    }

    expect(connect).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(work).not.toHaveBeenCalled();
    expect(caught).toBeInstanceOf(HarnessError);
    expect((caught as Error).message).toBe(
      "database connection failed (DatabaseError 28P01)",
    );
    expect((caught as Error).message).not.toContain("hidden-host");
  });

  it("closes the client after the work fails", async () => {
    const connect = vi.fn(async () => {});
    const end = vi.fn(async () => {});
    const work = vi.fn(async () => {
      throw new HarnessError("CHECK", "safe check failed");
    });

    await expect(withDatabaseClient({ connect, end }, work)).rejects.toThrow(
      "safe check failed",
    );
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("sanitizes a raw work failure", async () => {
    const connect = vi.fn(async () => {});
    const end = vi.fn(async () => {});
    const work = vi.fn(async () => {
      throw syntheticDatabaseError();
    });

    await expect(withDatabaseClient({ connect, end }, work)).rejects.toThrow(
      "database preflight failed (DatabaseError 28P01)",
    );
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("keeps the original failure when the close also fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const connect = vi.fn(async () => {
      throw syntheticDatabaseError();
    });
    const end = vi.fn(async () => {
      throw syntheticDatabaseError();
    });

    let caught: unknown;
    try {
      await withDatabaseClient({ connect, end }, async () => "unused");
    } catch (error) {
      caught = error;
    }

    const logged = log.mock.calls.flat().join(" ");
    log.mockRestore();

    expect((caught as Error).message).toBe(
      "database connection failed (DatabaseError 28P01)",
    );
    expect(logged).toContain("database close failed (DatabaseError 28P01)");
    expect(logged).not.toContain("hidden-host");
    expect(logged).not.toContain("url-secret");
  });

  it("fails safely when only the close fails", async () => {
    const connect = vi.fn(async () => {});
    const end = vi.fn(async () => {
      throw syntheticDatabaseError();
    });

    await expect(
      withDatabaseClient({ connect, end }, async () => "ok"),
    ).rejects.toThrow("database close failed (DatabaseError 28P01)");
  });

  it("closeClientSafely always awaits end", async () => {
    const end = vi.fn(async () => {});

    await expect(closeClientSafely(end)).resolves.toBeNull();
    expect(end).toHaveBeenCalledTimes(1);
  });
});
