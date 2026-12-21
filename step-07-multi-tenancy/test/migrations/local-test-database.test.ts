import { describe, expect, it } from "vitest";
import {
  LOCAL_TEST_DATABASE,
  LocalTestDatabaseError,
  localTestConnectionString,
} from "../helpers/local-test-database";

const DATABASE = LOCAL_TEST_DATABASE;

function environment(value?: string): Record<string, string | undefined> {
  return value === undefined ? {} : { DATABASE_URL_LOCAL_TEST: value };
}

describe("localTestConnectionString", () => {
  it.each([undefined, "", "   "])("returns undefined for a missing value: %s", (value) => {
    expect(localTestConnectionString(environment(value))).toBeUndefined();
  });

  it("accepts an IPv4 loopback URL and returns it trimmed", () => {
    const url = `postgresql://tester@127.0.0.1:55432/${DATABASE}`;
    expect(localTestConnectionString(environment(`  ${url}  `))).toBe(url);
  });

  it("accepts an IPv6 loopback URL", () => {
    const url = `postgresql://tester@[::1]:55432/${DATABASE}`;
    expect(localTestConnectionString(environment(url))).toBe(url);
  });

  it("accepts a localhost URL", () => {
    const url = `postgresql://tester@localhost:55432/${DATABASE}`;
    expect(localTestConnectionString(environment(url))).toBe(url);
  });

  it.each([
    `postgresql://tester@example.com:5432/${DATABASE}`,
    `postgresql://tester@127.0.0.1.neon.tech:5432/${DATABASE}`,
    `postgresql://tester@10.0.0.5:5432/${DATABASE}`,
  ])("rejects a non-loopback host without echoing it: %s", (url) => {
    let message = "";
    try {
      localTestConnectionString(environment(url));
    } catch (error) {
      expect(error).toBeInstanceOf(LocalTestDatabaseError);
      message = (error as Error).message;
    }

    expect(message).toContain("loopback PostgreSQL URL");
    expect(message).not.toContain(url);
    expect(message).not.toContain("example.com");
    expect(message).not.toContain("neon.tech");
    expect(message).not.toContain("tester");
  });

  it("rejects a loopback URL for another database", () => {
    expect(() =>
      localTestConnectionString(
        environment("postgresql://tester@127.0.0.1:55432/another_database"),
      ),
    ).toThrow(LocalTestDatabaseError);
  });

  it.each([
    "not a url",
    "https://127.0.0.1/step07",
    "postgresql://tester@127.0.0.1:55432/",
  ])("rejects a malformed or non-PostgreSQL value: %s", (value) => {
    expect(() => localTestConnectionString(environment(value))).toThrow(
      LocalTestDatabaseError,
    );
  });

  it("never falls back to DATABASE_URL_TEST", () => {
    expect(
      localTestConnectionString({
        DATABASE_URL_TEST: `postgresql://tester@127.0.0.1:55432/${DATABASE}`,
      }),
    ).toBeUndefined();
  });

  it("never reads development or production variables", () => {
    expect(
      localTestConnectionString({
        DATABASE_URL_STEP07_DEVELOPMENT: `postgresql://tester@127.0.0.1:55432/${DATABASE}`,
        DATABASE_URL_STEP07_PRODUCTION: `postgresql://tester@127.0.0.1:55432/${DATABASE}`,
      }),
    ).toBeUndefined();
  });

  it("does not echo credentials in an error", () => {
    const url = "postgresql://user:secret@example.com:5432/db";
    let message = "";
    try {
      localTestConnectionString(environment(url));
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).not.toContain("secret");
    expect(message).not.toContain("user");
    expect(message).not.toContain("example.com");
  });
});
