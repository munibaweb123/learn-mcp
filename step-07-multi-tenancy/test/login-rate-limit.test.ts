/**
 * Unit tests for the D1-backed limiter on the custom /login form.
 *
 * The limiter exists because auth.api calls skip Better Auth's HTTP rate
 * limiter (C4.69). These tests use the real local D1 from cloudflare.config.ts.
 * The route-level tests live in login-rate-limit-route.test.ts.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  accountKey,
  consumeSignInLimits,
  consumeSignUpLimit,
  ipKey,
  normalizeClientIp,
  SIGNIN_ACCOUNT_MAX,
} from "../src/login-rate-limit";
import { migrateDatabase } from "./helpers/auth-fixtures";

// Test-only key: the Vitest config supplies the same value as the Worker secret.
const SECRET = "test-only-better-auth-secret-for-the-bootcamp-tests";

beforeAll(async () => {
  await migrateDatabase();
});

function uniqueKey(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

async function counterRow(
  key: string,
): Promise<{ count: number; window_start: number } | undefined> {
  const row = await env.AUTH_DB.prepare(
    'SELECT "count", "window_start" FROM "login_rate_limit" WHERE "key" = ?',
  )
    .bind(key)
    .first<{ count: number; window_start: number }>();
  return row ?? undefined;
}

describe("normalizeClientIp", () => {
  it("canonicalizes IPv4", () => {
    expect(normalizeClientIp("203.0.113.7")).toBe("203.0.113.7");
  });

  it("converts IPv4-mapped IPv6 to IPv4", () => {
    expect(normalizeClientIp("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  it("groups IPv6 addresses by /64", () => {
    const a = normalizeClientIp("2001:db8:1:2:3:4:5:6");
    const b = normalizeClientIp("2001:db8:1:2:ffff:eeee:dddd:cccc");
    const other = normalizeClientIp("2001:db8:1:3::1");
    expect(a).toBeDefined();
    expect(a).toBe(b);
    expect(a).not.toBe(other);
  });

  it("rejects missing, empty, malformed and multi-value values", () => {
    for (const value of [
      undefined,
      null,
      "",
      "   ",
      "1.2.3.4, 5.6.7.8",
      "1.2.3.4 5.6.7.8",
      "not-an-ip",
      "999.1.1.1",
    ]) {
      expect(normalizeClientIp(value), String(value)).toBeUndefined();
    }
  });
});

describe("HMAC identifiers", () => {
  const email = "User@Example.com ";

  it("normalizes the email like Better Auth and is deterministic", async () => {
    expect(await accountKey(SECRET, email)).toBe(await accountKey(SECRET, "user@example.com"));
  });

  it("gives different accounts different keys", async () => {
    expect(await accountKey(SECRET, "a@example.com")).not.toBe(
      await accountKey(SECRET, "b@example.com"),
    );
  });

  it("keeps IP and account domains separate", async () => {
    const sameInput = "203.0.113.7";
    expect(await ipKey(SECRET, sameInput)).not.toBe(await accountKey(SECRET, sameInput));
  });

  it("changes when the secret rotates", async () => {
    expect(await accountKey("another-secret", "user@example.com")).not.toBe(
      await accountKey(SECRET, "user@example.com"),
    );
  });

  it("contains no raw email or IP", async () => {
    const emailValue = "person@example.com";
    const ipValue = "203.0.113.7";
    const account = await accountKey(SECRET, emailValue);
    const address = await ipKey(SECRET, ipValue);
    for (const key of [account, address]) {
      expect(key).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(key).not.toContain("person");
      expect(key).not.toContain("example.com");
      expect(key).not.toContain("203.0.113.7");
    }
  });

  it("validates and normalizes inside ipKey", async () => {
    expect(await ipKey(SECRET, "::ffff:203.0.113.7")).toBe(
      await ipKey(SECRET, "203.0.113.7"),
    );
    expect(await ipKey(SECRET, "2001:db8:1:2:3:4:5:6")).toBe(
      await ipKey(SECRET, "2001:db8:1:2:ffff:eeee:dddd:cccc"),
    );
  });

  it("rejects an invalid IP inside ipKey without echoing it", async () => {
    for (const value of ["", "   ", "not-an-ip", "1.2.3.4, 5.6.7.8"]) {
      await expect(ipKey(SECRET, value)).rejects.toThrow(/valid client IP/);
    }
  });
});

describe("counter consumption", () => {
  it("stores and returns a counter through UPSERT with RETURNING", async () => {
    const ip = uniqueKey("ip");
    const account = uniqueKey("acct");
    const decision = await consumeSignInLimits(env.AUTH_DB, { ip, account });
    expect(decision.allowed).toBe(true);
    expect((await counterRow(`signin:ip:${ip}`))?.count).toBe(1);
    expect((await counterRow(`signin:acct:${account}`))?.count).toBe(1);
  });

  it("increments both sign-in counters when one is over its limit", async () => {
    const ip = uniqueKey("ip");
    const account = uniqueKey("acct");

    for (let attempt = 0; attempt < SIGNIN_ACCOUNT_MAX; attempt += 1) {
      expect((await consumeSignInLimits(env.AUTH_DB, { ip, account })).allowed).toBe(true);
    }

    const denied = await consumeSignInLimits(env.AUTH_DB, { ip, account });
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) expect(denied.retryAfter).toBeGreaterThanOrEqual(1);

    // The IP counter is far from its own maximum, but it still incremented.
    expect((await counterRow(`signin:ip:${ip}`))?.count).toBe(SIGNIN_ACCOUNT_MAX + 1);
    expect((await counterRow(`signin:acct:${account}`))?.count).toBe(SIGNIN_ACCOUNT_MAX + 1);
  });

  it("resets a counter after its fixed window expires", async () => {
    const ip = uniqueKey("ip");
    const account = uniqueKey("acct");
    await consumeSignInLimits(env.AUTH_DB, { ip, account });

    const now = Math.floor(Date.now() / 1000);
    await env.AUTH_DB.prepare(
      'UPDATE "login_rate_limit" SET "window_start" = ?, "count" = 9 WHERE "key" = ?',
    )
      .bind(now - 601, `signin:ip:${ip}`)
      .run();

    expect((await consumeSignInLimits(env.AUTH_DB, { ip, account })).allowed).toBe(true);
    const row = await counterRow(`signin:ip:${ip}`);
    expect(row?.count).toBe(1);
    expect(row?.window_start).toBeGreaterThan(now - 601);
  });

  it("does not extend an active window when requests are blocked", async () => {
    const ip = uniqueKey("ip");
    const account = uniqueKey("acct");
    await consumeSignInLimits(env.AUTH_DB, { ip, account });

    const before = await counterRow(`signin:acct:${account}`);
    await env.AUTH_DB.prepare(
      'UPDATE "login_rate_limit" SET "count" = ? WHERE "key" = ?',
    )
      .bind(SIGNIN_ACCOUNT_MAX + 1, `signin:acct:${account}`)
      .run();

    const denied = await consumeSignInLimits(env.AUTH_DB, { ip, account });
    expect(denied.allowed).toBe(false);
    expect((await counterRow(`signin:acct:${account}`))?.window_start).toBe(before?.window_start);
  });

  it("never loses an update under concurrent consumption", async () => {
    const ip = uniqueKey("ip");
    const account = uniqueKey("acct");
    const total = 12;

    const results = await Promise.all(
      Array.from({ length: total }, () => consumeSignInLimits(env.AUTH_DB, { ip, account })),
    );

    expect(results.filter((result) => result.allowed).length).toBe(SIGNIN_ACCOUNT_MAX);
    expect((await counterRow(`signin:acct:${account}`))?.count).toBe(total);
    expect((await counterRow(`signin:ip:${ip}`))?.count).toBe(total);
  });

  it("rejects when the D1 batch fails, so the route can refuse to authenticate", async () => {
    const broken = {
      prepare: () => ({ bind: () => ({}) }),
      batch: async () => {
        throw new Error("d1 down");
      },
    } as unknown as D1Database;
    await expect(consumeSignInLimits(broken, { ip: "x", account: "y" })).rejects.toThrow(
      "d1 down",
    );
  });

  it("prunes counters older than two windows", async () => {
    const oldKey = `signin:ip:${uniqueKey("old")}`;
    const now = Math.floor(Date.now() / 1000);
    await env.AUTH_DB.prepare(
      'INSERT INTO "login_rate_limit" ("key", "count", "window_start") VALUES (?, ?, ?)',
    )
      .bind(oldKey, 3, now - 3 * 3600)
      .run();

    // A first consume starts a window, which triggers the best-effort prune.
    await consumeSignInLimits(env.AUTH_DB, { ip: uniqueKey("ip"), account: uniqueKey("acct") });

    expect(await counterRow(oldKey)).toBeUndefined();
  });

  it("uses its own counter for sign-up", async () => {
    const ip = uniqueKey("ip");
    expect((await consumeSignUpLimit(env.AUTH_DB, ip)).allowed).toBe(true);
    expect((await counterRow(`signup:ip:${ip}`))?.count).toBe(1);
  });
});
