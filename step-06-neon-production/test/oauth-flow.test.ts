/**
 * Task 5 runtime check: the pages the OAuth client is sent to actually work.
 *
 * This drives the whole browser-shaped flow through the Worker: dynamic client
 * registration, the authorize redirect to /login, our sign-in form, the
 * consent redirect and form, the authorization code, the token exchange, and
 * finally /mcp with the issued access token.
 */
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createAuthFixture, type AuthFixture } from "./helpers/auth-fixtures";

const ORIGIN = "https://example.com";
const REDIRECT_URI = "https://client.example.test/callback";

// The auth instance trusts its configured origin, not the in-process test URL.
const AUTH_ORIGIN = env.BETTER_AUTH_URL;

let fixture: AuthFixture;

beforeAll(async () => {
  fixture = await createAuthFixture();
});

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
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

/** Reads the hidden inputs of a rendered form back into name/value pairs. */
function hiddenFields(page: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const match of page.matchAll(/name="([^"]+)" value="([^"]*)"/g)) {
    fields[decodeHtml(match[1] ?? "")] = decodeHtml(match[2] ?? "");
  }
  return fields;
}

/** The cookie pair from a single Set-Cookie header. */
function cookiePair(setCookie: string | null): string {
  return (setCookie ?? "").split(";")[0] ?? "";
}

async function registerClient(): Promise<string> {
  const response = await exports.default.fetch(`${ORIGIN}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: AUTH_ORIGIN },
    body: JSON.stringify({
      client_name: "Runtime test client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "openid profile",
    }),
  });

  expect(response.status, await response.clone().text()).toBe(201);
  const body = (await response.json()) as { client_id?: string };
  expect(body.client_id).toBeTruthy();
  return String(body.client_id);
}

describe("task 5: login and consent runtime flow", () => {
  it("issues an org-bound access token through /login and /consent", async () => {
    const clientId = await registerClient();
    const { verifier, challenge } = await pkce();
    const resource = `${env.BETTER_AUTH_URL}/mcp`;

    const authorize = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", clientId);
    authorize.searchParams.set("redirect_uri", REDIRECT_URI);
    authorize.searchParams.set("scope", "openid profile");
    authorize.searchParams.set("state", "state-123");
    authorize.searchParams.set("code_challenge", challenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("resource", resource);

    // 1. No session yet: the authorize endpoint sends the browser to /login.
    const first = await exports.default.fetch(authorize.toString(), { redirect: "manual" });
    expect(first.status).toBe(302);
    const loginLocation = first.headers.get("location") ?? "";
    expect(loginLocation.startsWith("/login?")).toBe(true);
    const loginQuery = loginLocation.slice("/login?".length);

    // 2. Our sign-in form posts the signed query back with the credentials.
    //    The form GET first, because its CSRF token and cookie are required.
    const loginForm = await exports.default.fetch(`${ORIGIN}/login?${loginQuery}`);
    expect(loginForm.status).toBe(200);
    const loginFields = hiddenFields(await loginForm.text());
    const loginCsrfCookie = cookiePair(loginForm.headers.get("set-cookie"));

    const login = await exports.default.fetch(`${ORIGIN}/login`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: AUTH_ORIGIN,
        cookie: loginCsrfCookie,
        // The login limiter trusts only Cloudflare's client-IP header.
        "cf-connecting-ip": "203.0.113.10",
      },
      body: formBody({
        oauth_query: loginFields.oauth_query ?? "",
        csrf_nonce: loginFields.csrf_nonce ?? "",
        csrf_exp: loginFields.csrf_exp ?? "",
        csrf_sig: loginFields.csrf_sig ?? "",
        email: fixture.email,
        password: fixture.password,
        mode: "signin",
      }),
      redirect: "manual",
    });
    expect(login.status).toBe(302);
    expect(login.headers.get("location") ?? "").toContain("/api/auth/oauth2/authorize?");
    expect(login.status).toBe(302);
    expect(login.headers.get("location") ?? "").toContain("/api/auth/oauth2/authorize?");
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(";")[0] ?? "")
      .filter((value) => value.includes("better-auth.session_token"))
      .join("; ");
    expect(cookie).toContain("better-auth.session_token");

    // 3. Signed in: authorize now sends the browser to /consent.
    const second = await exports.default.fetch(login.headers.get("location") ?? "", {
      headers: { cookie },
      redirect: "manual",
    });
    expect(second.status).toBe(302);
    const consentLocation = second.headers.get("location") ?? "";
    expect(consentLocation.startsWith("/consent?")).toBe(true);
    const consentQuery = consentLocation.slice("/consent?".length);
    // 4. Our consent form accepts, and the server returns the client redirect.
    //    Its CSRF token is bound to this session and this signed query.
    const consentForm = await exports.default.fetch(`${ORIGIN}/consent?${consentQuery}`, {
      headers: { cookie },
    });
    expect(consentForm.status).toBe(200);
    const consentFields = hiddenFields(await consentForm.text());
    const consentCsrfCookie = cookiePair(consentForm.headers.get("set-cookie"));

    const consent = await exports.default.fetch(`${ORIGIN}/consent`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: AUTH_ORIGIN,
        cookie: `${cookie}; ${consentCsrfCookie}`,
      },
      body: formBody({
        oauth_query: consentFields.oauth_query ?? "",
        csrf_nonce: consentFields.csrf_nonce ?? "",
        csrf_exp: consentFields.csrf_exp ?? "",
        csrf_sig: consentFields.csrf_sig ?? "",
        decision: "allow",
      }),
      redirect: "manual",
    });
    expect(consent.status).toBe(302);
    const callback = new URL(consent.headers.get("location") ?? "");
    expect(callback.origin + callback.pathname).toBe(REDIRECT_URI);
    expect(callback.searchParams.get("state")).toBe("state-123");
    const code = callback.searchParams.get("code");
    expect(code).toBeTruthy();
    // 5. Exchange the code, with PKCE, for the access token.
    const token = await exports.default.fetch(`${ORIGIN}/api/auth/oauth2/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: AUTH_ORIGIN,
      },
      body: formBody({
        grant_type: "authorization_code",
        code: String(code),
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
      }),
    });
    expect(token.status, await token.clone().text()).toBe(200);
    const tokens = (await token.json()) as { access_token?: string };
    expect(tokens.access_token).toBeTruthy();
    // 6. The issued token carries the company, and /mcp accepts it.
    const payload = JSON.parse(
      atob(String(tokens.access_token).split(".")[1] ?? ""),
    ) as Record<string, unknown>;
    expect(payload.sub).toBe(fixture.userId);
    expect(payload.org_id).toBe(fixture.orgId);

    const mcp = await exports.default.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "whoami",
        authorization: `Bearer ${tokens.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "whoami",
          arguments: {},
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });

    expect(mcp.status).toBe(200);
    const text = await mcp.text();
    const data = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter(Boolean)
      .at(-1);
    const body = JSON.parse(data ?? text) as {
      result?: { structuredContent?: Record<string, unknown> };
    };
    expect(body.result?.structuredContent).toEqual({
      userId: fixture.userId,
      orgId: fixture.orgId,
      role: "admin",
    });
  }, 60_000);
});
