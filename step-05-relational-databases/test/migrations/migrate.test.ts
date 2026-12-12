import { describe, expect, it, vi } from "vitest";
import {
  checksumSql,
  main,
  MigrationError,
  parseMigrationArgs,
  planMigrations,
  resolveConnectionString,
  runMigrations,
  selectMigrationEntries,
  selectMigrationFilenames,
  type MigrationClient,
  type MigrationFile,
} from "../../scripts/migrate.ts";

function migration(filename = "0001_flat_sales.sql", sql = "SELECT 1;"): MigrationFile {
  return { filename, sql, checksum: checksumSql(sql) };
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
