import { describe, expect, it } from "vitest";
import { LOCAL_AUTH_URL, resolveAuthUrl } from "../src/auth-url";

const WORKERS_ORIGIN =
  "https://learn-mcp-step-07.shonni-munni.workers.dev";

describe("resolveAuthUrl in production", () => {
  it("accepts a workers.dev HTTPS origin", () => {
    expect(resolveAuthUrl(WORKERS_ORIGIN, true)).toBe(WORKERS_ORIGIN);
  });

  it("accepts a custom domain HTTPS origin", () => {
    expect(resolveAuthUrl("https://sales.example.com", true)).toBe(
      "https://sales.example.com",
    );
  });

  it("normalizes a trailing slash, a default port and host case to the origin", () => {
    expect(resolveAuthUrl("HTTPS://Sales.Example.COM:443/", true)).toBe(
      "https://sales.example.com",
    );
  });

  it("rejects a missing, empty or whitespace-only value", () => {
    for (const value of [undefined, "", "   ", "\t\n"]) {
      expect(() => resolveAuthUrl(value, true)).toThrow(/required/);
    }
  });

  it("rejects invalid URL syntax", () => {
    expect(() => resolveAuthUrl("not a url", true)).toThrow(
      /not a safe production origin/,
    );
  });

  it("rejects HTTP", () => {
    expect(() => resolveAuthUrl("http://sales.example.com", true)).toThrow(
      /not a safe production origin/,
    );
  });

  it("rejects localhost and its subdomains", () => {
    for (const value of [
      "https://localhost",
      "https://app.localhost",
      "https://app.localhost.",
    ]) {
      expect(() => resolveAuthUrl(value, true)).toThrow(
        /not a safe production origin/,
      );
    }
  });

  it("rejects IPv4 loopback, including normalized forms", () => {
    for (const value of [
      "https://127.0.0.1",
      "https://127.1",
      "https://2130706433",
    ]) {
      expect(() => resolveAuthUrl(value, true)).toThrow(
        /not a safe production origin/,
      );
    }
  });

  it("rejects IPv6 loopback and unspecified addresses", () => {
    for (const value of [
      "https://[::1]",
      "https://[0:0:0:0:0:0:0:1]",
      "https://[::]",
    ]) {
      expect(() => resolveAuthUrl(value, true)).toThrow(
        /not a safe production origin/,
      );
    }
  });

  it("rejects 0.0.0.0", () => {
    expect(() => resolveAuthUrl("https://0.0.0.0", true)).toThrow(
      /not a safe production origin/,
    );
  });

  it("rejects IPv4-mapped IPv6 loopback in compressed and expanded forms", () => {
    for (const value of [
      "https://[::ffff:127.0.0.1]",
      "https://[::ffff:7f00:1]",
      "https://[0:0:0:0:0:ffff:7f00:1]",
    ]) {
      expect(() => resolveAuthUrl(value, true)).toThrow(
        /not a safe production origin/,
      );
    }
  });

  it("rejects IPv4-mapped unspecified addresses", () => {
    for (const value of [
      "https://[::ffff:0.0.0.0]",
      "https://[::ffff:0:0]",
    ]) {
      expect(() => resolveAuthUrl(value, true)).toThrow(
        /not a safe production origin/,
      );
    }
  });

  it("rejects the deprecated IPv4-compatible loopback form", () => {
    expect(() => resolveAuthUrl("https://[::127.0.0.1]", true)).toThrow(
      /not a safe production origin/,
    );
  });

  it("accepts a public IPv4-mapped IPv6 address", () => {
    expect(resolveAuthUrl("https://[::ffff:8.8.8.8]", true)).toBe(
      "https://[::ffff:808:808]",
    );
  });

  it("rejects embedded credentials", () => {
    expect(() => resolveAuthUrl("https://user:pass@example.com", true)).toThrow(
      /not a safe production origin/,
    );
  });

  it("rejects a non-root path", () => {
    expect(() => resolveAuthUrl("https://example.com/mcp", true)).toThrow(
      /not a safe production origin/,
    );
  });

  it("rejects a query string", () => {
    expect(() => resolveAuthUrl("https://example.com?x=1", true)).toThrow(
      /not a safe production origin/,
    );
  });

  it("rejects a fragment", () => {
    expect(() => resolveAuthUrl("https://example.com#frag", true)).toThrow(
      /not a safe production origin/,
    );
  });

  it("never includes the supplied value in the error", () => {
    const supplied = "https://user:sup3r-secret@localhost/mcp?q=marker#zzfragzz";

    let message = "";
    try {
      resolveAuthUrl(supplied, true);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message.length).toBeGreaterThan(0);
    for (const part of ["sup3r-secret", "user", "localhost", "marker", "zzfragzz"]) {
      expect(message).not.toContain(part);
    }
  });
});

describe("resolveAuthUrl in local development", () => {
  it("falls back to the local auth URL", () => {
    expect(resolveAuthUrl(undefined, false)).toBe(LOCAL_AUTH_URL);
    expect(resolveAuthUrl("   ", false)).toBe(LOCAL_AUTH_URL);
    expect(LOCAL_AUTH_URL).toBe("http://localhost:8787");
  });

  it("keeps a configured local URL unchanged", () => {
    expect(resolveAuthUrl("http://localhost:8787", false)).toBe(
      "http://localhost:8787",
    );
  });

  it("does not enforce HTTPS outside production", () => {
    expect(resolveAuthUrl("http://127.0.0.1:8787", false)).toBe(
      "http://127.0.0.1:8787",
    );
  });
});
