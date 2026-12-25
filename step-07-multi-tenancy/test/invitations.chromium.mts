// Run from Step 07 with node test/invitations.chromium.mts (set CHROME_PATH outside Windows).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";

// Load the actual renderer, CSRF helpers and handler without importing Workers bindings.
const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
function section(start: string, end: string) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert(from >= 0 && to > from, "Update invitation source boundaries");
  return source.slice(from, to);
}
const code = section("const HTML_HEADERS", "function forwardedCookie") +
  section("async function handleInvitation", "/** Routes requests");
let action = "verify";
let legacy = false;
const calls: string[] = [];
const handle = new Function("invitationId", "invitationDetails", "proveMailbox", "acceptInvitation",
  stripTypeScriptTypes(code) + "\nreturn handleInvitation")(
  z.uuid(), async () => ({ verified: action === "accept", name: "Local fixture" }),
  async () => { calls.push("verify"); return true; },
  async () => { calls.push("accept"); return true; },
);
const auth = { api: { getSession: async () => ({ user: { id: "u" }, session: { id: "s" } }) } };
const path = "/invitations/accept?id=" + crypto.randomUUID();
const env = { BETTER_AUTH_URL: "", BETTER_AUTH_SECRET: crypto.randomUUID() };
const posts: { origin?: string, referer?: string, status: number }[] = [];
const server = createServer(async (req, res) => {
  if (req.url !== path) return void res.writeHead(404).end();
  let body = "";
  for await (const chunk of req) body += chunk;
  const request = new Request(env.BETTER_AUTH_URL + path, {
    method: req.method, headers: req.headers as Record<string, string>, body: body || undefined,
  });
  const response: Response = await handle(request, env, auth);
  if (legacy) response.headers.set("referrer-policy", "no-referrer");
  if (req.method === "POST") {
    const { origin, referer } = req.headers;
    posts.push({ origin, referer, status: response.status });
  }
  res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert(address && typeof address !== "string");
const origin = env.BETTER_AUTH_URL = "http://127.0.0.1:" + address.port;
const profile = mkdtempSync(join(tmpdir(), "invite-chrome-"));
const chrome = spawn(process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", [
  "--headless", "--disable-background-networking", "--disable-sync", "--no-first-run",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  "--user-data-dir=" + profile, "--remote-debugging-pipe", "about:blank",
], { windowsHide: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });

// DevTools pipe only drives the page. Headers come from native form navigation.
const commands = chrome.stdio[3];
let sessionId: string | undefined;
let sequence = 0;
let buffer = "";
const pending = new Map<number, (message: any) => void>();
chrome.stdio[4]!.on("data", chunk => {
  const parts = (buffer + chunk).split("\0");
  buffer = parts.pop()!;
  for (const part of parts) {
    const message = JSON.parse(part);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  }
});
function send(method: string, params = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    assert(commands instanceof Writable);
    const id = ++sequence;
    const timer = setTimeout(() => reject(Error("Timeout: " + method)), 10000);
    pending.set(id, message => {
      clearTimeout(timer);
      if (message.error) reject(Error(message.error.message));
      else resolve(message.result);
    });
    commands.write(JSON.stringify({ method, params, id, sessionId }) + "\0");
  });
}
try {
  console.log((await send("Browser.getVersion")).product);
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  sessionId = (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
  for (legacy of [true, false]) {
    for (action of ["verify", "accept"]) {
      posts.length = calls.length = 0;
      await send("Page.navigate", { url: origin + path });
      for (let i = 0; i < 100; i++) {
        await pause(50);
        const result = await send("Runtime.evaluate", { expression: `
          (() => {
            const button = document.querySelector('button');
            if (!button || button.value !== '${action}') return false;
            if (button.value === 'verify') document.querySelector('[name=code]').value = 'fixture';
            button.click();
            return true;
          })()` });
        if (result.result?.value) break;
      }
      for (let i = 0; i < 100 && !posts.length; i++) await pause(50);
      console.log(legacy ? "legacy" : "current", action, posts, calls);
      assert.deepEqual(posts, [legacy
        ? { origin: "null", referer: undefined, status: 403 }
        : { origin, referer: origin + "/", status: 200 }]);
      assert.deepEqual(calls, legacy ? [] : [action]);
    }
  }
} finally {
  server.close();
  server.closeAllConnections();
  assert(profile.startsWith(join(tmpdir(), 'invite-chrome-')));
  if (chrome.exitCode === null && chrome.signalCode === null) {
    const closed = once(chrome, "close");
    chrome.kill();
    await closed;
  }
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
