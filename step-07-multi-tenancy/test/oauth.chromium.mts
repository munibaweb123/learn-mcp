// Run from Step 07 with Node 26: node test/oauth.chromium.mts
// Set CHROME_PATH if Chrome isn't in the default Windows location.
// Both authorization server and callback receiver are disposable loopback listeners.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { transformSync } from "esbuild";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Writable } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

process.env.NODE_ENV = "production";
const root = fileURLToPath(new URL("../", import.meta.url));
const src = new URL("../src/", import.meta.url).href;
const uuid = () => crypto.randomUUID();
const db = new DatabaseSync(":memory:");
const server = createServer();
const report = console.log;
let step = "setup";
// Keep provider diagnostics and assertions containing request data out of test logs.
console.error = console.warn = console.info = console.log = () => {};
globalThis.fetch = async () => { throw Error("Unexpected outbound fetch"); };

// Load the actual Worker router in Node. Only the Cloudflare runtime and the
// downstream MCP transport are absent. The test supplies its own final handler.
registerHooks({
  resolve(spec, context, next) {
    if (spec === "cloudflare:workers" || spec === "agents/mcp/server") {
      const code = spec === "cloudflare:workers" ? "export const env = {}" :
        "export const createMcpHandler = () => ({})";
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(code) };
    }
    if (context.parentURL?.startsWith(src) && spec.startsWith(".") && !spec.endsWith(".ts")) {
      spec += ".ts";
    }
    return next(spec, context);
  },
  load(url, context, next) {
    if (!url.startsWith(src) || !url.endsWith(".ts")) return next(url, context);
    const { code: source } = transformSync(readFileSync(new URL(url), "utf8"),
      { loader: "ts", format: "esm", target: "esnext" });
    return { format: "module", shortCircuit: true, source };
  },
});

// Better Auth uses SQLite directly. Tenant and selection stores use D1's API
// over that same connection, including the real guarded UPDATE ... RETURNING.
const d1 = {
  prepare(sql: string) {
    const stmt = db.prepare(sql);
    return {
      bind(...args: SQLInputValue[]) {
        return {
          all: () => ({ results: stmt.all(...args) }),
          first: () => stmt.get(...args) ?? null,
          run: () => ({ meta: stmt.run(...args) }),
        };
      },
    };
  },
  batch(statements: { run(): unknown }[]) {
    db.exec("BEGIN");
    try {
      const results = statements.map(s => s.run());
      db.exec("COMMIT");
      return results;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  },
};

function launch(profile: string) {
  return spawn(process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", [
    "--headless", "--disable-background-networking", "--disable-sync", "--no-first-run",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--user-data-dir=" + profile, "--remote-debugging-pipe", "about:blank",
  ], { windowsHide: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
}

const receiver = createServer();
let formBlocked = false;
let aborted = false;
async function connect(chrome: ReturnType<typeof launch>) {
  const commands = chrome.stdio[3];
  let sequence = 0;
  let buffer = "";
  let sessionId: string | undefined;
  const pending = new Map<number, (message: any) => void>();
  chrome.stdio[4]!.on("data", chunk => {
    const parts = (buffer + chunk).split("\0");
    buffer = parts.pop()!;
    for (const part of parts) {
      const message = JSON.parse(part);
      if (message.method === "Audits.issueAdded") {
        const violation = message.params.issue.details.contentSecurityPolicyIssueDetails;
        if (violation?.violatedDirective.startsWith("form-action") && !violation.isReportOnly) formBlocked = true;
      }
      if (message.method === "Network.loadingFailed" && message.params.type === "Document" &&
          message.params.errorText === "net::ERR_ABORTED") aborted = true;
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });
  function send(method: string, params = {}): Promise<any> {
    return new Promise((resolve, reject) => {
      assert(commands instanceof Writable);
      const id = ++sequence;
      const timer = setTimeout(() => reject(Error("DevTools timeout")), 15000);
      pending.set(id, message => {
        clearTimeout(timer);
        if (message.error) reject(Error("DevTools error"));
        else resolve(message.result);
      });
      commands.write(JSON.stringify({ method, params, id, sessionId }) + "\0");
    });
  }
  report((await send("Browser.getVersion")).product);
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  sessionId = (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
  await send("Audits.enable");
  await send("Network.enable");
  return send;
}

type Role = "member" | "admin";
type Variant = "fresh" | "cached" | "legacy picker" | "legacy consent" | "changed session" |
  "missing session" | "missing cookie" | "missing proof" | "expired" | "bad signature" |
  "altered query" | "unauthorized" | "blocked fresh" | "blocked cached" | "interrupt" |
  "recover cached" | "recover fresh" | "unauthorized target";

async function run() {
  const { betterAuth } = await import("better-auth");
  const { createWorkerFetch } = await import(src + "index.ts");
  const { buildAuthOptions } = await import(src + "auth-options.ts");
  const { requireEligible } = await import(src + "company-selection.ts");
  const { createTenantStore } = await import(src + "tenant-store.ts");
  const dir = join(root, "migrations");
  for (const file of readdirSync(dir).filter(f => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(dir, file), "utf8"));
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const secret = uuid() + uuid();
  const env = {
    AUTH_DB: d1, BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: secret,
    HYPERDRIVE: { connectionString: "postgres://127.0.0.1:1/unused" },
  };
  const store = createTenantStore(d1);
  const internal: { origin: string | null, status: number, reason?: string }[] = [];
  function factory(_env?: unknown, flow?: unknown) {
    const options = buildAuthOptions(db, origin, store, flow,
      (user: string, org: string) => requireEligible(d1, user, org));
    const auth = betterAuth({
      ...options, secret, logger: { disabled: true },
      advanced: { ...options.advanced, disableOriginCheck: false, disableCSRFCheck: false },
    });
    return {
      ...auth,
      async handler(request: Request) {
        const context = await auth.$context;
        assert.equal(context.skipOriginCheck, false);
        assert.equal(context.skipCSRFCheck, false);
        const result = await auth.handler(request);
        if (/\/oauth2\/(continue|consent)$/.test(new URL(request.url).pathname)) {
          const reason = result.ok ? undefined : (await result.clone().json() as { code: string }).code;
          internal.push({ origin: request.headers.get("origin"), status: result.status, reason });
        }
        return result;
      },
    };
  }
  const worker = createWorkerFetch(factory, {
    fetch: (_request: Request, { authInfo }: any) => Response.json(authInfo.extra),
  });
  const dispatch = (request: Request): Promise<Response> => worker(request, env, {});
  const auth = factory();
  const password = uuid();
  async function fixture() {
    const email = uuid() + "@example.test";
    const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Fixture" } });
    const [membership] = await store.listMemberships(user.id);
    const org = membership.organizationId;
    db.prepare("INSERT INTO tenants(org_id,tier,database_binding,status,created_at,updated_at) " +
      "VALUES(?,'shared','HYPERDRIVE','active',unixepoch(),unixepoch())").run(org);
    return { email, org, id: user.id };
  }
  const user = await fixture();
  const other = await fixture();
  const outsider = await fixture();
  db.prepare("INSERT INTO member(id,organizationId,userId,role,createdAt) VALUES(?,?,?,'member',CURRENT_TIMESTAMP)")
    .run(uuid(), other.org, user.id);
  const roles = { admin: user.org, member: other.org };
  async function signIn() {
    const result = await auth.api.signInEmail({ body: { email: user.email, password }, asResponse: true });
    assert.equal(result.status, 200);
    return result.headers.getSetCookie().map(c => c.split(";")[0]);
  }
  const cookies = await signIn();
  const changed = await signIn();
  assert.notDeepEqual(cookies, changed);
  const scope = "openid profile offline_access";
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const clientAddress = receiver.address();
  assert(clientAddress && typeof clientAddress !== "string");
  const clientOrigin = "http://127.0.0.1:" + clientAddress.port;
  assert.notEqual(clientOrigin, origin);
  const localCallback = origin + "/callback";
  const externalCallback = clientOrigin + "/callback";
  let redirect_uri = localCallback;
  const registration = await dispatch(new Request(origin + "/api/auth/oauth2/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Local", redirect_uris: [localCallback, externalCallback], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], scope,
    }),
  }));
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json() as { client_id: string };

  const states = new Set<string>();
  const verifiers = new Set<string>();
  // Separate synthetic edge addresses for the control and cross-origin runs.
  // Keep the provider's per-address authorization limit enabled.
  let edgeAddress = "192.0.2.1";
  async function authorize(cached: boolean, destination: string) {
    const verifier = uuid() + uuid();
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const state = uuid();
    assert(!states.has(state) && !verifiers.has(verifier));
    states.add(state);
    verifiers.add(verifier);
    const params = new URLSearchParams({
      client_id, response_type: "code", scope, state, redirect_uri: destination, resource: origin + "/mcp",
      code_challenge: Buffer.from(digest).toString("base64url"), code_challenge_method: "S256",
    });
    if (!cached) params.set("prompt", "consent");
    const response = await dispatch(new Request(origin + "/api/auth/oauth2/authorize?" + params, {
      headers: { cookie: cookies.join("; "), accept: "text/html", "cf-connecting-ip": edgeAddress },
    }));
    return { response, state, verifier };
  }

  async function start(cached = false) {
    const { response, state, verifier } = await authorize(cached, redirect_uri);
    assert.equal(response.status, 302);
    const location = response.headers.get("location");
    assert(location?.startsWith("/choose-company?"));
    return { url: origin + location, state, verifier };
  }

  async function exchange(callback: URL, flow: Awaited<ReturnType<typeof start>>, role: Role) {
    assert.equal(callback.origin + callback.pathname, redirect_uri);
    assert.equal(callback.searchParams.get("state"), flow.state);
    const code = callback.searchParams.get("code");
    assert(code);
    const token = await dispatch(new Request(origin + "/api/auth/oauth2/token", {
      method: "POST",
      body: new URLSearchParams({ client_id, grant_type: "authorization_code", redirect_uri,
        code, code_verifier: flow.verifier }),
    }));
    assert.equal(token.status, 200);
    const { access_token } = await token.json() as { access_token: string };
    assert(access_token);
    const mcp = await dispatch(new Request(origin + "/mcp", {
      method: "POST", headers: { authorization: "Bearer " + access_token },
    }));
    assert.equal(mcp.status, 200);
    const context = await mcp.json() as { orgId: string, userId: string, role: string };
    assert.equal(context.orgId, roles[role]);
    assert.equal(context.userId, user.id);
    assert.equal(context.role, role);
  }

  // Negative controls prove the provider enforces Origin even in a test process.
  // Never override Origin on a browser navigation.
  for (const foreign of [false, true]) {
    step = foreign ? "foreign Origin" : "missing Origin";
    const flow = await start();
    const cookie = cookies.join("; ");
    const page = await dispatch(new Request(flow.url, { headers: { cookie } }));
    const fields = new URLSearchParams();
    for (const m of (await page.text()).matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)) {
      fields.set(m[1], m[2].replaceAll("&amp;", "&"));
    }
    fields.set("company", roles.member);
    const headers = new Headers({ cookie: cookie + "; " + page.headers.getSetCookie()[0].split(";")[0] });
    if (foreign) headers.set("origin", "https://invalid.example");
    const response = await dispatch(new Request(origin + "/choose-company", { method: "POST", headers, body: fields }));
    assert.equal(response.status, 403);
    assert.equal(internal.pop()?.reason, foreign ? "INVALID_ORIGIN" : "MISSING_OR_NULL_ORIGIN");
    report("PASS", step);
  }

  const counts = () => db.prepare("SELECT COUNT(*) AS total, COUNT(consumed_at) AS used FROM oauth_org_selection")
    .get() as { total: number, used: number };
  const posts: { request: Request, status: number, location: string | null }[] = [];
  const callbacks: URL[] = [];
  let unauthorizedRequests = 0;
  let variant: Variant = "fresh";
  let failure: unknown;
  const csp = "default-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'";
  receiver.on("request", (req, res) => {
    const url = new URL(req.url!, clientOrigin);
    if (url.pathname === "/not-registered") unauthorizedRequests++;
    if (url.origin !== clientOrigin || url.pathname !== "/callback" || req.method !== "GET") {
      res.writeHead(404).end();
      return;
    }
    callbacks.push(url);
    res.writeHead(variant === "interrupt" ? 503 : 200, {
      "content-type": "text/plain", "cache-control": "no-store", "referrer-policy": "no-referrer",
    }).end("done");
  });
  server.on("request", async (req, res) => {
    try {
      assert.equal("http://" + req.headers.host, origin);
      const url = new URL(req.url!, origin);
      assert.equal(url.origin, origin);
      if (url.pathname === "/callback") {
        callbacks.push(url);
        res.writeHead(200, { "content-type": "text/plain", "referrer-policy": "no-referrer" }).end("done");
        return;
      }
      const picker = url.pathname === "/choose-company";
      if (!picker && url.pathname !== "/consent") {
        res.writeHead(404).end();
        return;
      }
      const legacy = variant === (picker ? "legacy picker" : "legacy consent");
      let body = "";
      for await (const chunk of req) body += chunk;
      const request = new Request(url, { method: req.method, headers: req.headers as Record<string, string>,
        body: body || undefined });
      const post = request.method === "POST";
      const replay = post ? request.clone() : undefined;
      const clock = Date.now;
      let response: Response;
      try {
        // Keep a genuine signed form and cookie. Only advance the local verifier clock.
        if (post && variant === "expired") {
          const exp = Number(new URLSearchParams(body).get("csrf_exp"));
          assert(exp > clock() / 1000);
          Date.now = () => exp * 1000;
        }
        response = await dispatch(request);
      } finally {
        Date.now = clock;
      }
      if (replay) {
        assert.equal(req.headers["sec-fetch-site"], "same-origin");
        assert.equal(req.headers.origin, legacy ? "null" : origin);
        assert.equal(req.headers.referer, legacy ? undefined : origin + "/");
        posts.push({ request: replay, status: response.status, location: response.headers.get("location") });
      } else {
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "no-store");
        const expected = redirect_uri === localCallback ? csp :
          csp.replace("form-action 'self'", "form-action 'self' " + externalCallback);
        assert.equal(response.headers.get("content-security-policy"), expected);
        // Negative control: restore the old policy on the initiating document only.
        if (variant === (picker ? "blocked cached" : "blocked fresh")) {
          response.headers.set("content-security-policy", csp);
        }
        assert.equal(response.headers.get("referrer-policy"), "strict-origin");
        if (legacy) response.headers.set("referrer-policy", "no-referrer");
      }
      if (legacy && post) {
        const html = await response.clone().text();
        assert(html.includes(picker ? "Selection refused" : "Consent failed"));
      }
      // Never let an unexpected provider redirect leave the loopback server.
      const location = response.headers.get("location");
      if (location) {
        const dest = new URL(location, origin);
        assert((dest.origin === origin && dest.pathname === "/consent") ||
          dest.origin + dest.pathname === redirect_uri);
      }
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
    } catch (err) {
      failure = err;
      res.writeHead(500).end();
    }
  });

  step = "launch Chromium";
  const profile = mkdtempSync(join(root, ".oauth-chromium-"));
  const chrome = launch(profile);
  try {
    await once(chrome, "spawn");
    const send = await connect(chrome);
    async function evaluate(expression: string) {
      return (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
    }
    async function waitFor(condition: () => unknown) {
      for (let i = 0; i < 200; i++) {
        if (failure) throw failure;
        if (await condition()) return;
        await pause(50);
      }
      throw Error("Browser timeout");
    }
    async function session(values: string[]) {
      for (const pair of values) {
        const i = pair.indexOf("=");
        const result = await send("Network.setCookie", { url: origin, name: pair.slice(0, i),
          value: pair.slice(i + 1), path: "/", httpOnly: true, sameSite: "Lax" });
        assert(result.success);
      }
    }
    async function scenario(role: Role, test: Variant) {
      step = (redirect_uri === localCallback ? "same-origin" : "cross-origin") + " / " + role + " / " + test;
      formBlocked = aborted = false;
      variant = test;
      posts.length = callbacks.length = internal.length = 0;
      const before = counts();
      const cached = test === "cached" || test === "blocked cached" || test === "recover cached";
      const flow = await start(cached);
      await send("Network.clearBrowserCookies");
      await session(cookies);
      await send("Page.navigate", { url: flow.url });
      await waitFor(() => evaluate("location.href===" + JSON.stringify(flow.url) +
        " && !!document.querySelector('button[name=company]')"));
      if (test === "changed session") await session(changed);
      if (test === "unauthorized target") {
        // Send no OAuth fields. An unapproved path on the registered host must be blocked.
        await evaluate("(()=>{const f=document.createElement('form');f.method='post';f.action=" +
          JSON.stringify(clientOrigin + "/not-registered") + ";document.body.append(f);f.submit();return true})()");
        await waitFor(() => formBlocked || unauthorizedRequests > 0);
        assert(formBlocked);
        assert.equal(unauthorizedRequests, 0);
        assert.equal(callbacks.length, 0);
        assert.deepEqual(counts(), before);
        return;
      }
      if (test === "missing session" || test === "missing cookie") {
        const { cookies: jar } = await send("Network.getCookies", { urls: [flow.url] });
        for (const c of jar) {
          if (c.name.startsWith("mcp_csrf_") === (test === "missing cookie")) {
            await send("Network.deleteCookies", { url: flow.url, name: c.name });
          }
        }
      }
      if (test === "missing proof") await evaluate("document.querySelector('[name=csrf_sig]').remove()");
      if (test === "bad signature") await evaluate("document.querySelector('[name=csrf_sig]').value='invalid'");
      if (test === "altered query") await evaluate("document.querySelector('[name=query]').value+='&extra=1';true");
      const change = test === "unauthorized" ? "button.value=" + JSON.stringify(outsider.org) + ";" : "";
      await evaluate("(()=>{const button=[...document.querySelectorAll('button')].find(b=>b.value===" +
        JSON.stringify(roles[role]) + ");" + change + "button.click();return true})()");
      await waitFor(() => posts.length === 1);
      const picker = posts[0];
      if (negative.includes(test)) {
        assert.equal(picker.status, test === "missing session" ? 401 : 403);
        assert.equal(internal.length, 0);
        assert.deepEqual(counts(), before);
        return;
      }
      const saved = before.total + 1;
      assert.equal(counts().total, saved);
      const rejected = { origin: "null", status: 403, reason: "MISSING_OR_NULL_ORIGIN" };
      const accepted = { origin, status: 200, reason: undefined };
      if (test === "legacy picker") {
        assert.equal(picker.status, 403);
        assert.deepEqual(internal, [rejected]);
        assert.equal(counts().used, before.used);
        return;
      }
      assert.equal(picker.status, 302);
      assert.deepEqual(internal, [accepted]);
      if (!cached) {
        assert(picker.location?.startsWith("/consent?"));
        assert.equal(counts().used, before.used);
        await waitFor(() => evaluate("location.pathname==='/consent' && !!document.querySelector('[value=allow]')"));
        await evaluate("document.querySelector('[value=allow]').click();true");
        await waitFor(() => posts.length === 2);
        assert.equal(posts[1].status, test === "legacy consent" ? 403 : 302);
        assert.deepEqual(internal, [accepted, test === "legacy consent" ? rejected : accepted]);
      } else {
        assert(picker.location?.startsWith(redirect_uri + "?"));
      }
      assert.equal(counts().used, before.used + 1);
      if (test !== "legacy consent") {
        const dest = new URL(posts.at(-1)!.location!);
        assert.equal(dest.origin + dest.pathname, redirect_uri);
        assert.equal(dest.searchParams.get("state"), flow.state);
        assert(dest.searchParams.has("code") && !dest.searchParams.has("error"));
        assert(db.prepare("SELECT 1 FROM oauthConsent WHERE clientId=? AND userId=? AND referenceId=?")
          .get(client_id, user.id, roles[role]));
        if (test === "blocked fresh" || test === "blocked cached") {
          await waitFor(() => (formBlocked && aborted) || callbacks.length);
          assert(formBlocked && aborted);
          assert.equal(callbacks.length, 0);
        } else {
          await waitFor(() => callbacks.length > 0);
          assert.equal(callbacks.length, 1);
          assert.equal(callbacks[0].searchParams.get("state"), flow.state);
          assert(!formBlocked);
          if (test !== "interrupt") await exchange(callbacks[0], flow, role);
        }
      }
      // Replay the original native POST with its original cookies and signed proof.
      const calls = internal.length;
      const replay = await dispatch(posts.at(-1)!.request);
      assert.equal(replay.status, 403);
      assert.equal(internal.length, calls);
      assert.equal(counts().total, saved);
      assert.equal(counts().used, before.used + 1);
    }
    const negative: Variant[] = ["changed session", "missing session", "missing cookie",
      "missing proof", "expired", "bad signature", "altered query", "unauthorized"];
    step = "unregistered callback";
    const invalid = await authorize(false, clientOrigin + "/not-registered");
    assert.equal(invalid.response.status, 302);
    const errorPage = new URL(invalid.response.headers.get("location")!, origin);
    assert.equal(errorPage.origin, origin);
    assert(errorPage.searchParams.has("error") && !errorPage.searchParams.has("code"));
    assert.equal(unauthorizedRequests, 0);
    report("PASS", step);
    await scenario("member", "fresh");
    report("PASS", step);
    redirect_uri = externalCallback;
    edgeAddress = "192.0.2.2";
    for (const role of ["member", "admin"] as const) {
      const tests: Variant[] = ["legacy picker", "legacy consent", "blocked fresh", "blocked cached",
        "fresh", "cached", "interrupt", "recover cached", "recover fresh"];
      if (role === "member") tests.unshift(...negative, "unauthorized target");
      for (const test of tests) {
        await scenario(role, test);
        if (failure) throw failure;
        report("PASS", step);
      }
    }
  } finally {
    if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
      const closed = once(chrome, "close");
      chrome.kill();
      await closed;
    }
    assert(profile.startsWith(join(root, ".oauth-chromium-")));
    rmSync(profile, { recursive: true, force: true, maxRetries: 8 });
  }
}

try {
  await run();
} catch (error) {
  const frame = (error as Error).stack?.match(/oauth\.chromium\.mts:(\d+)/)?.[1];
  report("FAIL", step, (error as Error).name, "line", frame);
  process.exitCode = 1;
} finally {
  receiver.close();
  receiver.closeAllConnections();
  server.close();
  server.closeAllConnections();
  db.close();
}
