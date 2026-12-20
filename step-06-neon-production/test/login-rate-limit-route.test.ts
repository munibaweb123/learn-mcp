/**
 * Route-level tests for the /login limiter, through the real Worker handler.
 *
 * The counters are seeded in D1 instead of being filled by dozens of real
 * sign-in calls. That is deliberate: in this Workers test pool, a long Better
 * Auth sign-in sequence stalls the isolate when it is not the first thing the
 * isolate runs. The counting itself (N+1 attempts, both counters, concurrency)
 * is covered against real D1 in login-rate-limit.test.ts; these tests cover
 * the route's decision: 503 without a trustworthy IP, 429 with Retry-After,
 * and one generic body for every email.
 */
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  accountKey,
  ipKey,
  SIGNIN_ACCOUNT_MAX,
  SIGNIN_IP_MAX,
  SIGNUP_IP_MAX,
} from "../src/login-rate-limit";
import { migrateDatabase } from "./helpers/auth-fixtures";

// Test-only key: the Vitest config supplies the same value as the Worker secret.
const SECRET = "test-only-better-auth-secret-for-the-bootcamp-tests";
const ORIGIN = "https://example.com";

beforeAll(async () => {
  await migrateDatabase();
});

function formBody(values: Record<string, string>): string {
  return new URLSearchParams(values).toString();
}

function decodeHtml(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function hiddenFields(page: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const match of page.matchAll(/name="([^"]+)" value="([^"]*)"/g)) {
    fields[decodeHtml(match[1] ?? "")] = decodeHtml(match[2] ?? "");
  }
  return fields;
}

function cookiePair(setCookie: string | null): string {
  return (setCookie ?? "").split(";")[0] ?? "";
}

/** A denied request must never issue a session cookie. */
function expectNoSessionCookie(response: Response, label = ""): void {
  const sessionCookies = response.headers
    .getSetCookie()
    .filter((cookie) => cookie.toLowerCase().includes("session_token"));
  expect(sessionCookies, label).toHaveLength(0);
}

async function loginForm(): Promise<{ fields: Record<string, string>; cookie: string }> {
  const response = await exports.default.fetch(`${ORIGIN}/login?client_id=dummy&state=x`);
  return {
    fields: hiddenFields(await response.text()),
    cookie: cookiePair(response.headers.get("set-cookie")),
  };
}

function postLogin(
  values: Record<string, string>,
  options: { cookie: string; ip?: string },
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    origin: env.BETTER_AUTH_URL,
    cookie: options.cookie,
  };
  if (options.ip !== undefined) headers["cf-connecting-ip"] = options.ip;

  return exports.default.fetch(`${ORIGIN}/login`, {
    method: "POST",
    headers,
    body: formBody(values),
    redirect: "manual",
  });
}

function attempt(
  fields: Record<string, string>,
  cookie: string,
  options: { email: string; mode?: string; ip?: string },
): Promise<Response> {
  return postLogin(
    {
      ...fields,
      email: options.email,
      password: "wrong-password",
      mode: options.mode ?? "signin",
    },
    { cookie, ip: options.ip },
  );
}

/** Puts one counter at a given count for the current window. */
async function seedCounter(key: string, count: number): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await env.AUTH_DB.prepare(
    `INSERT INTO "login_rate_limit" ("key", "count", "window_start") VALUES (?, ?, ?)
     ON CONFLICT("key") DO UPDATE SET "count" = excluded."count", "window_start" = excluded."window_start"`,
  )
    .bind(key, count, now)
    .run();
}

describe("login route enforcement", () => {
  it("returns 503 without a client IP and does not echo the email", async () => {
    const { fields, cookie } = await loginForm();
    const response = await attempt(fields, cookie, { email: "nobody@example.test" });
    expect(response.status).toBe(503);
    expectNoSessionCookie(response, "missing ip");
    expect(await response.text()).not.toContain("nobody@example.test");
  });

  it("returns 503 for a malformed, multi-value or empty IP", async () => {
    const { fields, cookie } = await loginForm();
    for (const ip of ["1.2.3.4, 5.6.7.8", "not-an-ip", ""]) {
      const response = await attempt(fields, cookie, { email: "nobody@example.test", ip });
      expect(response.status, ip).toBe(503);
      expectNoSessionCookie(response, `invalid ip: ${ip}`);
      await response.arrayBuffer();
    }
  });

  it("returns 429 with Retry-After when the IP counter is at its limit", async () => {
    const ip = "203.0.113.201";
    await seedCounter(`signin:ip:${await ipKey(SECRET, ip)}`, SIGNIN_IP_MAX);

    const { fields, cookie } = await loginForm();
    const response = await attempt(fields, cookie, {
      email: `unknown-${crypto.randomUUID()}@example.test`,
      ip,
    });

    expect(response.status).toBe(429);
    expectNoSessionCookie(response, "ip 429");
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  });

  it("returns one generic 429 body for different emails, without echoing them", async () => {
    const emailA = `a-${crypto.randomUUID()}@example.test`;
    const emailB = `b-${crypto.randomUUID()}@example.test`;
    await seedCounter(`signin:acct:${await accountKey(SECRET, emailA)}`, SIGNIN_ACCOUNT_MAX);
    await seedCounter(`signin:acct:${await accountKey(SECRET, emailB)}`, SIGNIN_ACCOUNT_MAX);

    const formA = await loginForm();
    const formB = await loginForm();
    const first = await attempt(formA.fields, formA.cookie, { email: emailA, ip: "203.0.113.210" });
    const second = await attempt(formB.fields, formB.cookie, { email: emailB, ip: "203.0.113.211" });

    expect(first.status).toBe(429);
    expect(second.status).toBe(429);
    expectNoSessionCookie(first, "account 429 a");
    expectNoSessionCookie(second, "account 429 b");
    const firstBody = await first.text();
    const secondBody = await second.text();
    expect(firstBody).toBe(secondBody);
    expect(firstBody).not.toContain(emailA);
    expect(firstBody).not.toContain(emailB);
  });

  it("returns 429 for sign-up when the sign-up IP counter is at its limit", async () => {
    const ip = "203.0.113.220";
    await seedCounter(`signup:ip:${await ipKey(SECRET, ip)}`, SIGNUP_IP_MAX);

    const { fields, cookie } = await loginForm();
    const response = await attempt(fields, cookie, {
      email: `signup-${crypto.randomUUID()}@example.test`,
      mode: "signup",
      ip,
    });

    expect(response.status).toBe(429);
    expectNoSessionCookie(response, "signup 429");
  });

  it("returns a generic 503 when the limiter's D1 operation fails", async () => {
    const leakMarker = "LEAK-MARKER-internal-d1-detail";
    const spy = vi
      .spyOn(env.AUTH_DB, "batch")
      .mockRejectedValueOnce(new Error(leakMarker));

    try {
      const { fields, cookie } = await loginForm();
      const response = await attempt(fields, cookie, {
        email: "nobody@example.test",
        ip: "203.0.113.230",
      });

      expect(response.status).toBe(503);
      expectNoSessionCookie(response, "limiter failure 503");
      const body = await response.text();
      expect(body).not.toContain(leakMarker);
      expect(body).not.toContain("Error");
      expect(body).not.toContain("d1");
      // The failing D1 batch really was the limiter's, so the 503 came from it.
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});
