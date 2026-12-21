import { describe, expect, it } from "vitest";
import {
  LocalTestConnectionError,
  parseLocalTestConnection,
} from "../../src/db/local-test-connection.ts";

describe("local test connection guard", () => {
  it.each([
    "postgresql://step06_test@127.0.0.1:55432/step06_migration_test",
    "postgresql://step06_test@localhost:55432/step06_migration_test",
    "postgresql://step06_test@[::1]:55432/step06_migration_test",
  ])("accepts a loopback URL: %s", (url) => {
    expect(parseLocalTestConnection(url).hostname).toBeTruthy();
  });

  it("accepts credentials on a loopback URL without inspecting them", () => {
    const url = "postgresql://user:secret@127.0.0.1:5432/learn_mcp_step07_test";
    expect(parseLocalTestConnection(url).port).toBe("5432");
  });

  it.each([undefined, "", "   "])("rejects a missing value: %s", (value) => {
    expect(() => parseLocalTestConnection(value)).toThrow(LocalTestConnectionError);
  });

  it("rejects a malformed URL", () => {
    expect(() => parseLocalTestConnection("not a url")).toThrow(
      LocalTestConnectionError,
    );
  });

  it("rejects a non-PostgreSQL protocol", () => {
    expect(() =>
      parseLocalTestConnection("https://127.0.0.1/db"),
    ).toThrow(LocalTestConnectionError);
  });

  it.each([
    "postgresql://user@example.com:5432/db",
    "postgresql://user@ep-hidden-host.us-east-2.aws.neon.tech:5432/db",
    "postgresql://user@hyperdrive.example.com:5432/db",
    "postgresql://user@10.0.0.5:5432/db",
    "postgresql://user@127.0.0.1.neon.tech:5432/db",
    "postgresql://user@0.0.0.0:5432/db",
    "postgresql://user@localhost.evil.com:5432/db",
  ])("rejects a non-loopback host: %s", (url) => {
    expect(() => parseLocalTestConnection(url)).toThrow(
      /non-local database host/,
    );
  });

  it("rejects a URL without a database name", () => {
    expect(() =>
      parseLocalTestConnection("postgresql://step06_test@127.0.0.1:55432/"),
    ).toThrow(LocalTestConnectionError);
  });

  it("does not echo the URL in its error", () => {
    const url = "postgresql://user:secret@example.com:5432/db";
    let message = "";
    try {
      parseLocalTestConnection(url);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain("secret");
    expect(message).not.toContain("user");
    expect(message).not.toContain("example.com");
  });
});
