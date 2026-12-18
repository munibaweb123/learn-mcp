import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertConfirmedDatabase,
  buildVitestArgs,
  databaseNameFromUrl,
  HarnessError,
  parseConfirmationArgs,
} from "../../scripts/harness/run-0006-isolated.ts";

const PROJECT = "gentle-wave-30714092";

function confirmationArgs(
  overrides: { project?: string; branch?: string; database?: string | null } = {},
): string[] {
  const args = [
    "--confirmed-project",
    overrides.project ?? PROJECT,
    "--confirmed-branch",
    overrides.branch ?? "br-test-123",
  ];
  if (overrides.database !== null) {
    args.push("--confirmed-database", overrides.database ?? "neondb");
  }
  return args;
}

describe("harness confirmation arguments", () => {
  it("accepts the expected project, a valid branch and a database", () => {
    expect(parseConfirmationArgs(confirmationArgs())).toEqual({
      project: PROJECT,
      branch: "br-test-123",
      database: "neondb",
    });
  });

  it("requires the database confirmation", () => {
    expect(() =>
      parseConfirmationArgs(confirmationArgs({ database: null })),
    ).toThrow(/confirm the project, branch and database/);
  });

  it("keeps the project confirmation", () => {
    expect(() =>
      parseConfirmationArgs(confirmationArgs({ project: "another-project" })),
    ).toThrow(/confirmed project does not match/);
  });

  it("keeps the branch shape check", () => {
    expect(() =>
      parseConfirmationArgs(confirmationArgs({ branch: "not-a-branch" })),
    ).toThrow(/confirmed branch is not a valid Neon branch ID/);
  });
});

describe("confirmed database identity", () => {
  const databaseUrl =
    "postgresql://user:url-secret@hidden-host.invalid:5432/neondb?sslmode=require";

  it("accepts a matching database name", () => {
    expect(databaseNameFromUrl(databaseUrl)).toBe("neondb");
    expect(() => assertConfirmedDatabase("neondb", databaseUrl)).not.toThrow();
  });

  it("rejects a mismatched database name", () => {
    expect(() => assertConfirmedDatabase("other-db", databaseUrl)).toThrow(
      HarnessError,
    );
  });

  it("decodes a percent-encoded database name", () => {
    const encoded =
      "postgresql://user:url-secret@hidden-host.invalid:5432/review%2D0006";
    expect(databaseNameFromUrl(encoded)).toBe("review-0006");
    expect(() => assertConfirmedDatabase("review-0006", encoded)).not.toThrow();
  });

  it("rejects a malformed URL", () => {
    expect(() => databaseNameFromUrl("not a url")).toThrow(HarnessError);
  });

  it("rejects an empty database path", () => {
    expect(() =>
      databaseNameFromUrl("postgresql://user:url-secret@hidden-host.invalid:5432/"),
    ).toThrow(HarnessError);
  });

  it("rejects invalid percent-encoding without leaking the URL", () => {
    const databaseUrl =
      "postgresql://user:url-secret@hidden-host.invalid:5432/review%zz";
    let caught: unknown;

    try {
      databaseNameFromUrl(databaseUrl);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HarnessError);
    expect((caught as HarnessError).code).toBe("DATABASE_NAME");
    const message = (caught as Error).message;
    for (const forbidden of [
      "postgresql://",
      "url-secret",
      "hidden-host",
      "review",
    ]) {
      expect(message).not.toContain(forbidden);
    }
  });

  it("rejects a percent-encoded slash in the database name", () => {
    const databaseUrl =
      "postgresql://user:url-secret@hidden-host.invalid:5432/review%2F0006";
    let caught: unknown;

    try {
      databaseNameFromUrl(databaseUrl);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HarnessError);
    expect((caught as HarnessError).code).toBe("DATABASE_NAME");
    expect((caught as Error).message).not.toContain("review");
  });

  it("rejects a percent-encoded NUL in the database name", () => {
    const databaseUrl =
      "postgresql://user:url-secret@hidden-host.invalid:5432/review%0006";
    let caught: unknown;

    try {
      databaseNameFromUrl(databaseUrl);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HarnessError);
    expect((caught as HarnessError).code).toBe("DATABASE_NAME");
    expect((caught as Error).message).not.toContain("review");
  });

  it("does not leak the URL, credentials, host or database names", () => {
    let caught: unknown;

    try {
      assertConfirmedDatabase("other-db", databaseUrl);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HarnessError);
    const message = (caught as Error).message;
    for (const forbidden of [
      "postgresql://",
      "url-secret",
      "hidden-host",
      "neondb",
      "other-db",
    ]) {
      expect(message).not.toContain(forbidden);
    }
  });
});

describe("vitest launch arguments", () => {
  it("passes the repository migration config and keeps root and test path", () => {
    const tempDir = path.join("tmp", "learn-mcp-0006-test");
    const args = buildVitestArgs(tempDir);
    const configIndex = args.indexOf("--config");
    const rootIndex = args.indexOf("--root");

    expect(configIndex).toBeGreaterThanOrEqual(0);
    expect(args[configIndex + 1]).toBe(
      path.join(
        path.resolve(import.meta.dirname, "..", ".."),
        "vitest.migrations.config.ts",
      ),
    );
    expect(rootIndex).toBeGreaterThanOrEqual(0);
    expect(args[rootIndex + 1]).toBe(tempDir);
    expect(args[args.length - 1]).toBe(
      "test/migrations/0006.integration.test.ts",
    );
  });
});
