import { setFreeze } from "./tenancy/freeze";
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
import { createAuthFixture, signInCookie, type AuthFixture } from "./helpers/auth-fixtures";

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

async function registerClient(scope = "openid profile"): Promise<string> {
  const response = await exports.default.fetch(`${ORIGIN}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: AUTH_ORIGIN },
    body: JSON.stringify({
      client_name: "Runtime test client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope,
    }),
  });

  expect(response.status, await response.clone().text()).toBe(201);
  const body = (await response.json()) as { client_id?: string };
  expect(body.client_id).toBeTruthy();
  return String(body.client_id);
}

describe("task 5: login and consent runtime flow", () => {
  it("issues an org-bound access token through /login and /consent during cutover", async () => {
    await setFreeze(true);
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
    await setFreeze(false);
  }, 60_000);
});

describe("company selection through the installed OAuth provider", () => {
  const db = env.AUTH_DB;
  const scope = "openid profile offline_access";
  let user: AuthFixture;
  let other: AuthFixture;
  let cookie: string;
  let differentSession: string;
  let client: string;
  const memberId = crypto.randomUUID();

  beforeAll(async () => {
    user = await createAuthFixture();
    other = await createAuthFixture();
    cookie = await signInCookie(user);
    differentSession = await signInCookie(user);
    client = await registerClient(scope);
    await db.prepare("UPDATE organization SET name=? WHERE id=?")
      .bind("<b>Guest & Co</b>", other.orgId).run();
    await db.prepare("INSERT INTO member(id,organizationId,userId,role,createdAt) VALUES(?,?,?,'member',CURRENT_TIMESTAMP)")
      .bind(memberId, other.orgId, user.userId).run();
  });

  async function start(force = false, json = false) {
    const { challenge, verifier } = await pkce();
    const state = crypto.randomUUID();
    const params = new URLSearchParams({ client_id: client, response_type: "code", scope, state,
      redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: "S256",
      resource: AUTH_ORIGIN + "/mcp" });
    if (force) params.set("prompt", "consent");
    const response = await exports.default.fetch(ORIGIN + "/api/auth/oauth2/authorize?" + params,
      { headers: { cookie, accept: json ? "application/json" : "text/html" }, redirect: "manual" });
    const location = json ? (await response.clone().json() as { url: string }).url : response.headers.get("location") ?? "";
    return { response, location, state, verifier };
  }

  async function page(path: string, session = cookie) {
    const response = await exports.default.fetch(ORIGIN + path, { headers: { cookie: session }, redirect: "manual" });
    const body = await response.text();
    return { status: response.status, body, fields: hiddenFields(body), csrf: cookiePair(response.headers.get("set-cookie")) };
  }

  function submit(path: string, fields: Record<string,string>, cookies: string) {
    return exports.default.fetch(ORIGIN + path, {
      method: "POST", redirect: "manual",
      headers: { cookie: cookies, origin: AUTH_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: formBody(fields),
    });
  }

  async function picker(force = false) {
    const flow = await start(force);
    expect(flow.location).toMatch(/^\/choose-company\?/);
    const form = await page(flow.location);
    expect(form.status).toBe(200);
    expect(form.body).toContain("&lt;b&gt;Guest &amp; Co&lt;/b&gt;");
    expect(form.body).not.toContain("<b>Guest");
    return { ...flow, ...form };
  }

  async function choose(flow: Awaited<ReturnType<typeof picker>>, company: string, jar = cookie + "; " + flow.csrf) {
    return submit("/choose-company", { ...flow.fields, company }, jar);
  }

  async function consentForm(response: Response) {
    const location = response.headers.get("location") ?? "";
    expect(response.status, await response.clone().text()).toBe(302);
    expect(location).toMatch(/^\/consent\?/);
    const form = await page(location);
    expect(form.status).toBe(200);
    return form;
  }

  async function token(values: Record<string, string>) {
    const response = await submit("/api/auth/oauth2/token", { client_id: client, ...values }, "");
    expect(response.status).toBe(200);
    return await response.json() as {access_token:string; refresh_token:string; scope:string};
  }

  async function exchange(flow: Awaited<ReturnType<typeof start>>, response: Response) {
    expect(response.status).toBe(302);
    const callback = new URL(response.headers.get("location")!);
    expect(callback.origin + callback.pathname).toBe(REDIRECT_URI);
    expect(callback.searchParams.get("state")).toBe(flow.state);
    expect(callback.searchParams.has("code")).toBe(true);
    return token({ grant_type: "authorization_code", redirect_uri: REDIRECT_URI,
      code: callback.searchParams.get("code")!, code_verifier: flow.verifier });
  }

  async function call(access: string, name = "whoami") {
    const response = await exports.default.fetch(ORIGIN + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": name,
        authorization: "Bearer " + access },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {},
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }),
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    const data = text.split(/\r?\n/).find(line => line.startsWith("data:"))?.slice(5);
    return JSON.parse(data ?? text).result.structuredContent;
  }

  it("keeps two tabs independent through fresh consent, cached reconnect and refresh", async () => {
    const [a, b] = await Promise.all([picker(), picker()]);
    expect(a.csrf.split("=")[0]).not.toBe(b.csrf.split("=")[0]);
    const cookies = [cookie, a.csrf, b.csrf].join("; ");
    const [aForm,bForm] = await Promise.all([
      choose(a, user.orgId, cookies).then(consentForm),
      choose(b, other.orgId, cookies).then(consentForm),
    ]);
    const jar = [cookie, aForm.csrf, bForm.csrf].join("; ");
    expect(aForm.csrf.split("=")[0]).not.toBe(bForm.csrf.split("=")[0]);
    const allow = (form: typeof aForm) => submit("/consent", { ...form.fields, decision: "allow" }, jar);
    const second = await exchange(b, await allow(bForm));
    const first = await exchange(a, await allow(aForm));
    expect((await allow(aForm)).status).toBe(403);
    expect((await choose(a, other.orgId)).status).toBe(403);
    expect(first.refresh_token).toBeTruthy();
    expect(first.scope.split(" ").sort()).toEqual(scope.split(" ").sort());
    expect(await call(second.access_token)).toMatchObject({orgId: other.orgId, role: "member"});
    const companies = await call(first.access_token, "list_my_companies");
    expect(companies.companies).toHaveLength(2);
    expect(companies.companies).toEqual(expect.arrayContaining([
      expect.objectContaining({orgId: user.orgId, current: true, role: "admin"}),
      expect.objectContaining({orgId: other.orgId, current: false, role: "member"}),
    ]));
    const reconnect = await picker();
    const cached = await exchange(reconnect, await choose(reconnect, other.orgId));
    expect((await choose(reconnect, user.orgId)).status).toBe(403);
    expect(await call(cached.access_token)).toMatchObject({orgId: other.orgId, role: "member"});
    expect(await call(first.access_token)).toMatchObject({orgId: user.orgId, role: "admin"});
    for (const [grant, orgId] of [[first, user.orgId], [second, other.orgId]] as const) {
      const refreshed = await token({ grant_type: "refresh_token", refresh_token: grant.refresh_token });
      expect(await call(refreshed.access_token)).toMatchObject({orgId});
    }
  }, 60000);

  it("rejects foreign companies, wrong sessions, tampering, swapped state and invalid CSRF", async () => {
    const a = await picker();
    const b = await picker();
    expect((await page(a.location, differentSession)).status).toBe(403);
    expect((await choose(a, user.orgId, differentSession + "; " + a.csrf)).status).toBe(403);
    expect((await choose(a, fixture.orgId)).status).toBe(403);
    expect((await choose(a, user.orgId, cookie)).status).toBe(403);
    const modifications: Record<string, string>[] = [{ csrf_sig: "broken" }, { binding: b.fields.binding },
      { query: a.fields.query + "&client_id=foreign" }, { query: b.fields.query }];
    for (const changed of modifications) {
      const response = await submit("/choose-company", { ...a.fields, company: user.orgId, ...changed }, cookie + "; " + a.csrf);
      expect(response.status).toBe(403);
    }
    expect((await submit("/api/auth/oauth2/continue", {oauth_query: a.fields.query, postLogin: "true"}, cookie)).ok).toBe(false);
  });

  it("binds JSON picker redirects and automatically selects the only active non-personal company", async () => {
    const json = await start(true, true);
    expect(json.location).toMatch(/^\/choose-company\?/);
    expect((await page(json.location)).status).toBe(200);
    await db.prepare("UPDATE tenants SET status='suspended' WHERE org_id=?").bind(user.orgId).run();
    try {
      const single = await start(true);
      const consent = await consentForm(single.response);
      expect(consent.body).toContain("&lt;b&gt;Guest &amp; Co&lt;/b&gt;");
      const grant = await exchange(single, await submit("/consent", { ...consent.fields, decision: "allow" }, cookie + "; " + consent.csrf));
      expect(await call(grant.access_token)).toMatchObject({orgId: other.orgId, role: "member"});
      expect((await call(grant.access_token, "list_my_companies")).companies).toHaveLength(1);
    } finally {
      await db.prepare("UPDATE tenants SET status='active' WHERE org_id=?").bind(user.orgId).run();
    }
  });

  it("refuses token exchange and refresh after suspension without falling back to another company", async () => {
    async function grantCode() {
      const flow = await picker(true);
      const consent = await consentForm(await choose(flow, other.orgId));
      const callback = await submit("/consent", { ...consent.fields, decision: "allow" }, cookie + "; " + consent.csrf);
      expect(callback.status).toBe(302);
      return { flow, callback };
    }
    const first = await grantCode();
    const tokens = await exchange(first.flow, first.callback);
    const second = await grantCode();
    const code = new URL(second.callback.headers.get("location")!).searchParams.get("code")!;
    expect(code).toBeTruthy();
    await db.prepare("UPDATE tenants SET status='suspended' WHERE org_id=?").bind(other.orgId).run();
    try {
      for (const payload of [
        { grant_type: "authorization_code", redirect_uri: REDIRECT_URI, code, code_verifier: second.flow.verifier },
        { grant_type: "refresh_token", refresh_token: tokens.refresh_token },
      ] as Record<string, string>[]) {
        const rejected = await submit("/api/auth/oauth2/token", { ...payload, client_id: client }, "");
        expect(rejected.status).toBe(403);
        expect(await rejected.json()).not.toHaveProperty("access_token");
      }
    } finally {
      await db.prepare("UPDATE tenants SET status='active' WHERE org_id=?").bind(other.orgId).run();
    }
  });

  it("fails closed on zero active companies", async () => {
    await db.prepare("UPDATE tenants SET status='suspended' WHERE org_id IN (?,?)").bind(user.orgId,other.orgId).run();
    try {
      const flow = await start();
      expect(flow.response.status).toBe(403);
      expect(flow.location).toBe("");
    } finally {
      await db.prepare("UPDATE tenants SET status='active' WHERE org_id IN (?,?)").bind(user.orgId,other.orgId).run();
    }
  });

  it.each(["expired","removed","suspended","client"])("rejects a %s selection at consent", async reason => {
    const a = await picker(true);
    const consent = await consentForm(await choose(a, other.orgId));
    if (reason === "expired") await db.prepare("UPDATE oauth_org_selection SET created_at=1,expires_at=2 WHERE user_id=?").bind(user.userId).run();
    if (reason === "client") await db.prepare("UPDATE oauth_org_selection SET client_id='different' WHERE user_id=?").bind(user.userId).run();
    if (reason === "removed") await db.prepare("DELETE FROM member WHERE id=?").bind(memberId).run();
    if (reason === "suspended") await db.prepare("UPDATE tenants SET status='suspended' WHERE org_id=?").bind(other.orgId).run();
    try {
      const response = await submit("/consent", { ...consent.fields, decision:"allow" }, cookie + "; " + consent.csrf);
      expect(response.status).toBe(403);
      expect(response.headers.get("location")).toBeNull();
    } finally {
      if (reason === "removed") await db.prepare("INSERT INTO member(id,organizationId,userId,role,createdAt) VALUES(?,?,?,'member',CURRENT_TIMESTAMP)").bind(memberId, other.orgId, user.userId).run();
      if (reason === "suspended") await db.prepare("UPDATE tenants SET status='active' WHERE org_id=?").bind(other.orgId).run();
    }
  });
});
