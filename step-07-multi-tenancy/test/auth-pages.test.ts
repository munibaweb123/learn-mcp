/**
 * Regression tests for the consent CSRF / session-binding fix.
 *
 * The attack these tests reject: an attacker starts an authorization flow with
 * their own session, then sends the signed consent URL to a victim. Before the
 * fix, the consent endpoint trusted the victim's cookie and recorded consent
 * for the victim while the code went to the attacker's client.
 */
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createAuthFixture, signInCookie, type AuthFixture } from "./helpers/auth-fixtures";

const ORIGIN = "https://example.com";
const REDIRECT_URI = "https://client.example.test/callback";
const AUTH_ORIGIN = env.BETTER_AUTH_URL;

let userA: AuthFixture;
let userB: AuthFixture;
let cookieA: string;
let cookieB: string;
let clientId: string;

beforeAll(async () => {
  userA = await createAuthFixture();
  userB = await createAuthFixture();
  clientId = await registerClient("Runtime test client");
  // One sign-in per user: repeated sign-ins would hit the auth rate limit.
  cookieA = await signInCookie(userA);
  cookieB = await signInCookie(userB);
});

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function pkce(): Promise<string> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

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

async function registerClient(name: string, redirects = [REDIRECT_URI]): Promise<string> {
  const response = await exports.default.fetch(`${ORIGIN}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: AUTH_ORIGIN },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: redirects,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "openid profile",
    }),
  });

  expect(response.status, await response.clone().text()).toBe(201);
  const body = (await response.json()) as { client_id?: string };
  return String(body.client_id);
}

/** Uses one signed-in session and returns the signed consent query. */
async function startFlow(
  cookie: string,
  client = clientId,
  redirect = REDIRECT_URI,
): Promise<{ cookie: string; consentQuery: string }> {
  const challenge = await pkce();

  const authorize = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("client_id", client);
  authorize.searchParams.set("redirect_uri", redirect);
  authorize.searchParams.set("scope", "openid profile");
  authorize.searchParams.set("state", "state-123");
  authorize.searchParams.set("code_challenge", challenge);
  authorize.searchParams.set("code_challenge_method", "S256");
  authorize.searchParams.set("resource", `${env.BETTER_AUTH_URL}/mcp`);

  const response = await exports.default.fetch(authorize.toString(), {
    headers: { cookie },
    redirect: "manual",
  });
  const location = response.headers.get("location") ?? "";
  if (!location.startsWith("/consent?")) {
    throw new Error(`expected a consent redirect, got ${response.status} ${location}`);
  }

  return { cookie, consentQuery: location.slice("/consent?".length) };
}

async function getConsentPage(
  consentQuery: string,
  cookie: string,
): Promise<{ response: Response; fields: Record<string, string>; csrfCookie: string }> {
  const response = await exports.default.fetch(`${ORIGIN}/consent?${consentQuery}`, {
    headers: { cookie },
  });
  const fields = hiddenFields(await response.clone().text());
  return { response, fields, csrfCookie: cookiePair(response.headers.get("set-cookie")) };
}

async function postConsent(
  values: Record<string, string>,
  cookie: string,
): Promise<Response> {
  return exports.default.fetch(`${ORIGIN}/consent`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: AUTH_ORIGIN,
      cookie,
    },
    body: formBody(values),
    redirect: "manual",
  });
}

async function consentCount(): Promise<number> {
  const row = await env.AUTH_DB.prepare('SELECT COUNT(*) AS "count" FROM "oauthConsent"')
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
}

describe("consent session binding and CSRF", () => {
  it("allows only the selected registered HTTPS callback path in CSP, excluding its query", async () => {
    const destination = REDIRECT_URI + "?client=fixture";
    const client = await registerClient("Multiple callbacks", [destination, "https://other.example.test/return"]);
    const { consentQuery } = await startFlow(cookieA, client, destination);
    const { response } = await getConsentPage(consentQuery, cookieA);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(
      `default-src 'none'; frame-ancestors 'none'; form-action 'self' ${REDIRECT_URI}; base-uri 'none'`,
    );
  });

  it("refuses registered paths with policy delimiters or encoded separators", async () => {
    const redirects = [";extra", ",extra", "%2Fextra"].map(suffix => REDIRECT_URI + suffix);
    const client = await registerClient("Unsafe paths", redirects);
    for (const redirect of redirects) {
      const { consentQuery } = await startFlow(cookieA, client, redirect);
      const { response } = await getConsentPage(consentQuery, cookieA);
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("<form");
    }
  });

  it("rejects a consent query from another session on GET", async () => {
    const { consentQuery } = await startFlow(cookieA);
    const otherCookie = cookieB;

    const response = await exports.default.fetch(`${ORIGIN}/consent?${consentQuery}`, {
      headers: { cookie: otherCookie },
    });

    expect(response.status).toBe(403);
    expect(await response.text()).toContain("different sign-in session");
    expect(await consentCount()).toBe(0);
  });

  it("rejects a consent POST carrying another session's cookie", async () => {
    const { cookie, consentQuery } = await startFlow(cookieA);
    const page = await getConsentPage(consentQuery, cookie);
    const otherCookie = cookieB;

    // A's token, B's session: the ba_pl check must stop it before consent.
    const response = await postConsent(
      {
        oauth_query: consentQuery,
        csrf_nonce: page.fields.csrf_nonce ?? "",
        csrf_exp: page.fields.csrf_exp ?? "",
        csrf_sig: page.fields.csrf_sig ?? "",
        decision: "allow",
      },
      `${otherCookie}; ${page.csrfCookie}`,
    );

    expect(response.status).toBe(403);
    expect(await response.text()).toContain("different sign-in session");
    expect(await consentCount()).toBe(0);
  });

  it("rejects missing, tampered, expired and swapped CSRF tokens", async () => {
    const { cookie, consentQuery } = await startFlow(cookieA);
    const page = await getConsentPage(consentQuery, cookie);
    const valid = {
      oauth_query: consentQuery,
      csrf_nonce: page.fields.csrf_nonce ?? "",
      csrf_exp: page.fields.csrf_exp ?? "",
      csrf_sig: page.fields.csrf_sig ?? "",
      decision: "allow",
    };

    const cases: Array<[string, Record<string, string>, string]> = [
      ["no csrf cookie", valid, cookie],
      ["missing fields", { oauth_query: consentQuery, decision: "allow" }, `${cookie}; ${page.csrfCookie}`],
      ["wrong nonce", { ...valid, csrf_nonce: "not-the-cookie" }, `${cookie}; ${page.csrfCookie}`],
      ["tampered signature", { ...valid, csrf_sig: "AAAA" }, `${cookie}; ${page.csrfCookie}`],
      ["changed expiry", { ...valid, csrf_exp: "1" }, `${cookie}; ${page.csrfCookie}`],
    ];

    for (const [label, values, cookieHeader] of cases) {
      const response = await postConsent(values, cookieHeader);
      expect(response.status, label).toBe(403);
      expect(await consentCount(), label).toBe(0);
    }

    // A token issued for one signed query cannot be moved to another.
    const second = await startFlow(cookieA);
    const swapped = await postConsent(
      { ...valid, oauth_query: second.consentQuery },
      `${cookie}; ${page.csrfCookie}`,
    );
    expect(swapped.status).toBe(403);
    expect(await consentCount()).toBe(0);
  });

  it("rejects a tampered or expired signed consent query", async () => {
    const { cookie, consentQuery } = await startFlow(cookieA);

    const tampered = new URLSearchParams(consentQuery);
    tampered.set("state", "attacker-state");
    const tamperedResponse = await exports.default.fetch(`${ORIGIN}/consent?${tampered}`, {
      headers: { cookie },
    });
    expect(tamperedResponse.status).toBe(400);

    const expired = new URLSearchParams(consentQuery);
    expired.set("exp", "1");
    const expiredResponse = await exports.default.fetch(`${ORIGIN}/consent?${expired}`, {
      headers: { cookie },
    });
    expect(expiredResponse.status).toBe(400);
  });

  it("does not redirect a consent request without a session to /login", async () => {
    const { consentQuery } = await startFlow(cookieA);

    const response = await exports.default.fetch(`${ORIGIN}/consent?${consentQuery}`);

    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).toContain("session has expired");
  });

  it("shows the client identity and redirect origin, escaped", async () => {
    const hostileName = "Bad <script>alert(1)</script> client";
    const hostileClient = await registerClient(hostileName);
    const { cookie, consentQuery } = await startFlow(cookieA, hostileClient);

    const page = await getConsentPage(consentQuery, cookie);
    const text = await page.response.text();

    expect(page.response.status).toBe(200);
    expect(text).toContain("https://client.example.test");
    // The name is data: it must never become markup.
    expect(text).not.toContain("<script>alert(1)</script>");
    expect(text).toContain("&lt;script&gt;");
  });

  it("rejects login form posts without a valid CSRF token", async () => {
    const form = await exports.default.fetch(`${ORIGIN}/login?client_id=dummy&state=x`);
    const fields = hiddenFields(await form.text());
    const csrfCookie = cookiePair(form.headers.get("set-cookie"));
    const values = {
      oauth_query: fields.oauth_query ?? "",
      csrf_nonce: fields.csrf_nonce ?? "",
      csrf_exp: fields.csrf_exp ?? "",
      csrf_sig: fields.csrf_sig ?? "",
      email: userA.email,
      password: userA.password,
      mode: "signin",
    };

    const postLogin = (body: Record<string, string>, cookie?: string) =>
      exports.default.fetch(`${ORIGIN}/login`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: AUTH_ORIGIN,
          ...(cookie ? { cookie } : {}),
        },
        body: formBody(body),
        redirect: "manual",
      });

    expect((await postLogin(values)).status).toBe(403);
    expect((await postLogin({ ...values, csrf_sig: "AAAA" }, csrfCookie)).status).toBe(403);

    const otherQuery = await exports.default.fetch(`${ORIGIN}/login?client_id=other&state=y`);
    const otherFields = hiddenFields(await otherQuery.text());
    const swapped = await postLogin(
      { ...values, oauth_query: otherFields.oauth_query ?? "" },
      csrfCookie,
    );
    expect(swapped.status).toBe(403);
  });
});
