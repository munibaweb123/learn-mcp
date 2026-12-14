import { describe, expect, it, vi } from "vitest";
import {
  checksumSql,
  main,
  MigrationError,
  parseMigrationArgs,
  planMigrations,
  planMigrationsThrough,
  resolveConnectionString,
  resolveThroughFilename,
  runMigrations,
  selectMigrationEntries,
  selectMigrationFilenames,
  selectMigrationsThrough,
  type MigrationClient,
  type MigrationFile,
} from "../../scripts/migrate.ts";

function migration(filename = "0001_flat_sales.sql", sql = "SELECT 1;"): MigrationFile {
  return { filename, sql, checksum: checksumSql(sql) };
}

function fakeClient(
  applied: Array<{ filename: string; checksum: string }> = [],
): { client: MigrationClient; calls: Array<{ text: string; values?: unknown[] }> } {
  const calls: Array<{ text: string; values?: unknown[] }> = [];
  const query = vi.fn(async (text: string, values?: unknown[]) => {
    calls.push({ text, values });
    if (text.includes('SELECT "filename", "checksum" FROM "schema_migrations"')) {
      return { rows: applied as Array<Record<string, unknown>> };
    }
    return { rows: [] };
  });

  return { client: { query }, calls };
}

describe("migration arguments", () => {
  it("rejects a missing --target", () => {
    expect(() => parseMigrationArgs([])).toThrow(MigrationError);
  });

  it("rejects an unknown target without echoing the supplied value", () => {
    const supplied = "postgresql://should-never-appear";
    let caught: unknown;

    try {
      parseMigrationArgs(["--target", supplied]);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MigrationError);
    const message = (caught as Error).message;
    expect(message).toContain("Unknown migration target");
    expect(message).not.toContain(supplied);
  });

  it("rejects inherited object keys as targets", () => {
    expect(() => parseMigrationArgs(["--target", "toString"])).toThrow(
      "Unknown migration target. Use test, development or step-05.",
    );
  });

  it("does not echo a connection-string-looking positional argument", () => {
    const supplied = "postgresql://should-never-appear";

    expect(() => parseMigrationArgs([supplied])).toThrow(
      "Invalid migration arguments. Use --target test, development or step-05.",
    );

    try {
      parseMigrationArgs([supplied]);
    } catch (error) {
      expect((error as Error).message).not.toContain(supplied);
    }
  });

  it("accepts the documented targets", () => {
    expect(parseMigrationArgs(["--target", "test"]).target).toBe("test");
    expect(parseMigrationArgs(["--target", "development", "--yes"]).target).toBe(
      "development",
    );
    expect(parseMigrationArgs(["--target", "step-05", "--yes"]).target).toBe("step-05");
  });

  it("requires --yes for non-test targets unless this is a dry run", () => {
    expect(() => parseMigrationArgs(["--target", "development"])).toThrow(MigrationError);
    expect(() => parseMigrationArgs(["--target", "step-05"])).toThrow(MigrationError);
    expect(parseMigrationArgs(["--target", "step-05", "--dry-run"]).dryRun).toBe(true);
  });
});

describe("connection-string selection", () => {
  const environment = {
    DATABASE_URL_TEST: "test-only",
    DATABASE_URL: "development-only",
    DATABASE_URL_STEP05: "step-05-only",
  };

  it("uses only DATABASE_URL_TEST for the test target", () => {
    expect(resolveConnectionString("test", environment)).toBe("test-only");
  });

  it("never falls back from the test target", () => {
    expect(() =>
      resolveConnectionString("test", {
        DATABASE_URL: "development-only",
        DATABASE_URL_STEP05: "step-05-only",
      }),
    ).toThrow(MigrationError);
  });

  it("rejects an empty target value", () => {
    expect(() => resolveConnectionString("test", { DATABASE_URL_TEST: "   " })).toThrow(
      MigrationError,
    );
  });
});

describe("migration discovery", () => {
  it("rejects an invalid migration filename", () => {
    expect(() => selectMigrationFilenames(["0001_ok.sql", "bad.sql"])).toThrow(
      MigrationError,
    );
  });

  it("sorts migrations by filename and ignores non-SQL files", () => {
    expect(
      selectMigrationFilenames([
        "0010_third.sql",
        "0002_second.sql",
        "notes.md",
        "0001_first.sql",
      ]),
    ).toEqual(["0001_first.sql", "0002_second.sql", "0010_third.sql"]);
  });

  it("discovers 0003_identity_sources.sql after the 1NF migration", () => {
    expect(
      selectMigrationFilenames([
        "0003_identity_sources.sql",
        "0001_flat_sales.sql",
        "0002_flat_sales_1nf.sql",
      ]),
    ).toEqual([
      "0001_flat_sales.sql",
      "0002_flat_sales_1nf.sql",
      "0003_identity_sources.sql",
    ]);
  });

  it("ignores directories even when their names end in .sql", () => {
    expect(
      selectMigrationEntries([
        { name: "0002_second.sql", isFile: () => true },
        { name: "0001_first.sql", isFile: () => true },
        { name: "0003_not_a_file.sql", isFile: () => false },
      ]),
    ).toEqual(["0001_first.sql", "0002_second.sql"]);
  });
});

describe("migration planning", () => {
  it("skips an applied migration with the same checksum", () => {
    const file = migration();
    const plan = planMigrations(
      [file],
      [{ filename: file.filename, checksum: file.checksum }],
    );

    expect(plan.pending).toEqual([]);
    expect(plan.skipped).toEqual([file]);
  });

  it("rejects an applied migration whose checksum changed", () => {
    const file = migration();
    expect(() =>
      planMigrations([file], [{ filename: file.filename, checksum: "changed" }]),
    ).toThrow(MigrationError);
  });

  it("rejects an applied migration that is missing from disk", () => {
    expect(() =>
      planMigrations(
        [migration("0001_first.sql")],
        [{ filename: "0002_gone.sql", checksum: "recorded" }],
      ),
    ).toThrow(/0002_gone\.sql/);
  });
});

describe("dry run", () => {
  it("does not execute SQL", async () => {
    const query = vi.fn();
    const client: MigrationClient = { query };

    await runMigrations(client, [migration()], { dryRun: true });

    expect(query).not.toHaveBeenCalled();
  });

  it("previews without any target connection string", async () => {
    vi.stubEnv("DATABASE_URL_TEST", "");
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("DATABASE_URL_STEP05", "");

    const output: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args) => {
      output.push(args.join(" "));
    });
    const previousExitCode = process.exitCode;

    try {
      await main(["--target", "test", "--dry-run"]);

      expect(process.exitCode).toBe(previousExitCode);
      expect(output.join("\n")).toContain("Target: test");
      expect(output.join("\n")).toContain("DRY RUN 0001_flat_sales.sql");
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
      process.exitCode = previousExitCode;
    }
  });
});

describe("migration range arguments", () => {
  it("rejects a missing --through value", () => {
    expect(() => parseMigrationArgs(["--target", "test", "--through"])).toThrow(
      MigrationError,
    );
  });

  it("rejects an empty --through value", () => {
    expect(() =>
      parseMigrationArgs(["--target", "test", "--through", ""]),
    ).toThrow(MigrationError);
  });

  it("rejects duplicate --through flags", () => {
    expect(() =>
      parseMigrationArgs([
        "--target",
        "test",
        "--through",
        "0006",
        "--through",
        "0006",
      ]),
    ).toThrow(/Duplicate --through/);
  });

  it("rejects duplicate --through flags in equals form", () => {
    expect(() =>
      parseMigrationArgs([
        "--target",
        "test",
        "--through=0006",
        "--through=0006",
      ]),
    ).toThrow(/Duplicate --through/);
  });

  it("rejects a whitespace-only --through value", () => {
    expect(() =>
      parseMigrationArgs(["--target", "test", "--through", "   "]),
    ).toThrow(MigrationError);
  });

  it("keeps --through out of the result when it is absent", () => {
    expect(parseMigrationArgs(["--target", "test"])).toEqual({
      target: "test",
      yes: false,
      dryRun: false,
    });
  });

  it("accepts --through beside a target", () => {
    expect(
      parseMigrationArgs(["--target", "test", "--through", "0006"]).through,
    ).toBe("0006");
  });
});

describe("migration range resolution and selection", () => {
  const range = [
    migration("0001_first.sql"),
    migration("0002_second.sql"),
    migration("0006_six.sql"),
    migration("0010_ten.sql"),
  ];

  it("resolves an exact migration filename", () => {
    expect(resolveThroughFilename("0006_six.sql", range)).toBe("0006_six.sql");
  });

  it("resolves a unique four-digit prefix", () => {
    expect(resolveThroughFilename("0006", range)).toBe("0006_six.sql");
  });

  it("rejects an invalid --through syntax", () => {
    expect(() => resolveThroughFilename("not-a-migration", range)).toThrow(
      MigrationError,
    );
  });

  it("rejects an unknown migration", () => {
    expect(() => resolveThroughFilename("0099", range)).toThrow(
      /Unknown --through migration/,
    );
  });

  it("rejects an ambiguous prefix", () => {
    const ambiguous = [migration("0001_first.sql"), migration("0001_other.sql")];
    expect(() => resolveThroughFilename("0001", ambiguous)).toThrow(
      /Ambiguous --through prefix/,
    );
  });

  it("resolves an exact filename even when its prefix is ambiguous", () => {
    const ambiguous = [migration("0006_first.sql"), migration("0006_second.sql")];
    expect(() => resolveThroughFilename("0006", ambiguous)).toThrow(
      /Ambiguous --through prefix/,
    );
    expect(resolveThroughFilename("0006_second.sql", ambiguous)).toBe(
      "0006_second.sql",
    );
  });

  it("rejects a connection-string-looking cutoff without echoing it", () => {
    const supplied = "postgresql://should-never-appear";
    let caught: unknown;

    try {
      resolveThroughFilename(supplied, range);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MigrationError);
    expect((caught as Error).message).not.toContain(supplied);
  });

  it("includes the cutoff migration", () => {
    expect(selectMigrationsThrough(range, "0006_six.sql").map((m) => m.filename)).toEqual([
      "0001_first.sql",
      "0002_second.sql",
      "0006_six.sql",
    ]);
  });

  it("excludes every migration after the cutoff", () => {
    expect(
      selectMigrationsThrough(range, "0006_six.sql").map((m) => m.filename),
    ).not.toContain("0010_ten.sql");
  });

  it("returns null when no cutoff is supplied", () => {
    expect(resolveThroughFilename(undefined, range)).toBeNull();
  });
});

describe("migration range planning", () => {
  const range = [
    migration("0001_first.sql", "SELECT 1;"),
    migration("0006_six.sql", "SELECT 6;"),
    migration("0008_eight.sql", "SELECT 8;"),
  ];
  const applied = (...filenames: string[]) =>
    filenames.map((filename) => ({
      filename,
      checksum: range.find((m) => m.filename === filename)?.checksum ?? "unknown",
    }));

  it("plans nothing when the ledger is exactly at the cutoff", () => {
    const plan = planMigrationsThrough(range, applied("0001_first.sql", "0006_six.sql"), "0006_six.sql");
    expect(plan.pending).toEqual([]);
    expect(plan.skipped.map((m) => m.filename)).toEqual([
      "0001_first.sql",
      "0006_six.sql",
    ]);
  });

  it("plans only up to the cutoff when the ledger is below it", () => {
    const plan = planMigrationsThrough(
      range,
      applied("0001_first.sql"),
      "0006_six.sql",
    );
    expect(plan.pending.map((m) => m.filename)).toEqual(["0006_six.sql"]);
    expect(plan.skipped.map((m) => m.filename)).toEqual(["0001_first.sql"]);
  });

  it("rejects a ledger with a migration after the cutoff", () => {
    expect(() =>
      planMigrationsThrough(range, applied("0001_first.sql", "0008_eight.sql"), "0006_six.sql"),
    ).toThrow(/beyond the requested migration level/);
  });

  it("rejects a changed checksum after the cutoff", () => {
    expect(() =>
      planMigrationsThrough(
        range,
        [{ filename: "0008_eight.sql", checksum: "changed" }],
        "0006_six.sql",
      ),
    ).toThrow(/changed after it was applied/);
  });

  it("rejects a changed checksum before the cutoff", () => {
    expect(() =>
      planMigrationsThrough(
        range,
        [{ filename: "0006_six.sql", checksum: "changed" }],
        "0006_six.sql",
      ),
    ).toThrow(/changed after it was applied/);
  });

  it("rejects an applied migration missing from disk", () => {
    expect(() =>
      planMigrationsThrough(
        range,
        [{ filename: "0007_gone.sql", checksum: "recorded" }],
        "0006_six.sql",
      ),
    ).toThrow(/0007_gone\.sql/);
  });

  it("is idempotent when planned twice at the same cutoff", () => {
    const ledger = applied("0001_first.sql", "0006_six.sql");
    const first = planMigrationsThrough(range, ledger, "0006_six.sql");
    const second = planMigrationsThrough(range, ledger, "0006_six.sql");
    expect(first).toEqual(second);
    expect(second.pending).toEqual([]);
  });

  it("plans every migration when no cutoff is supplied", () => {
    const plan = planMigrations(range, []);
    expect(plan.pending.map((m) => m.filename)).toEqual([
      "0001_first.sql",
      "0006_six.sql",
      "0008_eight.sql",
    ]);
  });
});

describe("migration range execution", () => {
  it("rejects an invalid cutoff before any database query", async () => {
    const { client, calls } = fakeClient();
    await expect(
      runMigrations(client, [migration()], { through: "0099" }),
    ).rejects.toThrow(MigrationError);
    expect(calls).toEqual([]);
  });

  it("releases the planning lock when planning rejects a newer ledger", async () => {
    const range = [
      migration("0001_first.sql", "SELECT 1;"),
      migration("0006_six.sql", "SELECT 6;"),
      migration("0008_eight.sql", "SELECT 8;"),
    ];
    const { client, calls } = fakeClient([
      { filename: "0008_eight.sql", checksum: checksumSql("SELECT 8;") },
    ]);

    await expect(
      runMigrations(client, range, { through: "0006" }),
    ).rejects.toThrow(/beyond the requested migration level/);
    expect(calls.map((call) => call.text)).toContain(
      "SELECT pg_advisory_unlock($1)",
    );
  });

  it("does not attempt an unlock when planning-lock acquisition fails", async () => {
    const calls: string[] = [];
    const query = vi.fn(async (text: string) => {
      calls.push(text);
      if (text === "SELECT pg_advisory_lock($1)") throw new Error("lock failed");
      return { rows: [] };
    });

    await expect(runMigrations({ query }, [migration()])).rejects.toThrow(
      "lock failed",
    );
    expect(calls).toEqual(["SELECT pg_advisory_lock($1)"]);
  });

  it("does not mask the original migration error when unlock fails", async () => {
    const calls: string[] = [];
    const query = vi.fn(async (text: string) => {
      calls.push(text);
      if (text === "BOOM;") throw new Error("boom");
      if (text === "SELECT pg_advisory_unlock($1)") {
        throw new Error("unlock failed");
      }
      return { rows: [] };
    });

    await expect(
      runMigrations({ query }, [migration("0001_first.sql", "BOOM;")]),
    ).rejects.toThrow(/0001_first\.sql failed and was rolled back/);
    expect(calls).toContain("SELECT pg_advisory_unlock($1)");
  });

  it("acquires the planning lock before reading the ledger", async () => {
    const { client, calls } = fakeClient();
    await runMigrations(client, [migration()]);
    const texts = calls.map((call) => call.text);
    const lockIndex = texts.indexOf("SELECT pg_advisory_lock($1)");
    const ledgerIndex = texts.findIndex((text) =>
      text.includes('FROM "schema_migrations"'),
    );

    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(ledgerIndex).toBeGreaterThanOrEqual(0);
    expect(lockIndex).toBeLessThan(ledgerIndex);
  });

  it("rolls back a failed migration before releasing the planning lock", async () => {
    const calls: string[] = [];
    const query = vi.fn(async (text: string) => {
      calls.push(text);
      if (text === "BOOM;") throw new Error("boom");
      return { rows: [] };
    });

    await expect(
      runMigrations({ query }, [migration("0001_first.sql", "BOOM;")]),
    ).rejects.toThrow(MigrationError);
    const rollbackIndex = calls.indexOf("ROLLBACK");
    const unlockIndex = calls.indexOf("SELECT pg_advisory_unlock($1)");

    expect(rollbackIndex).toBeGreaterThanOrEqual(0);
    expect(unlockIndex).toBeGreaterThanOrEqual(0);
    expect(rollbackIndex).toBeLessThan(unlockIndex);
  });

  it("keeps per-migration transactions and releases the planning lock", async () => {
    const { client, calls } = fakeClient();
    await runMigrations(client, [migration("0001_first.sql", "SELECT 1;")]);
    const texts = calls.map((call) => call.text);

    expect(texts[0]).toBe("SELECT pg_advisory_lock($1)");
    expect(texts).toContain("BEGIN");
    expect(texts).toContain("COMMIT");
    expect(texts).toContain("SELECT 1;");
    expect(texts.some((text) => text.includes("pg_advisory_xact_lock"))).toBe(true);
    expect(texts).toContain("SELECT pg_advisory_unlock($1)");
    expect(texts.lastIndexOf("COMMIT")).toBeLessThan(
      texts.lastIndexOf("SELECT pg_advisory_unlock($1)"),
    );
  });

  it("takes the same planning lock with and without a cutoff", async () => {
    const normal = fakeClient();
    const ranged = fakeClient();
    await runMigrations(normal.client, [migration("0001_first.sql", "SELECT 1;")]);
    await runMigrations(ranged.client, [migration("0001_first.sql", "SELECT 1;")], {
      through: "0001",
    });

    expect(normal.calls[0]?.text).toBe("SELECT pg_advisory_lock($1)");
    expect(ranged.calls[0]).toEqual(normal.calls[0]);
  });

  it("rolls back a failing migration and still releases the planning lock", async () => {
    const calls: string[] = [];
    const query = vi.fn(async (text: string) => {
      calls.push(text);
      if (text === "BOOM;") throw new Error("boom");
      return { rows: [] };
    });
    const client: MigrationClient = { query };

    await expect(
      runMigrations(client, [
        migration("0001_first.sql", "SELECT 1;"),
        migration("0002_second.sql", "BOOM;"),
      ]),
    ).rejects.toThrow(MigrationError);

    expect(calls).toContain("ROLLBACK");
    expect(calls).toContain("SELECT pg_advisory_unlock($1)");
    expect(calls.filter((text) => text === "COMMIT")).toHaveLength(1);
  });

  it("dry run prints the selected subset and performs no database operation", async () => {
    const { client, calls } = fakeClient();
    const output: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args) => {
      output.push(args.join(" "));
    });

    try {
      await runMigrations(
        client,
        [
          migration("0001_first.sql"),
          migration("0006_six.sql"),
          migration("0010_ten.sql"),
        ],
        { dryRun: true, through: "0006" },
      );

      expect(calls).toEqual([]);
      const text = output.join("\n");
      expect(text).toContain("Through: 0006_six.sql (inclusive)");
      expect(text).toContain("DRY RUN 0001_first.sql");
      expect(text).toContain("DRY RUN 0006_six.sql");
      expect(text).not.toContain("0010_ten.sql");
    } finally {
      log.mockRestore();
    }
  });
});
