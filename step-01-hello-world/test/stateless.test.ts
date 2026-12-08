/**
 * Proves the Step 01 server keeps no state between requests.
 *
 * Two lifetimes matter here. `createMcpHandler` is created once at module level
 * in `src/index.ts` and lives as long as the Worker isolate, so anything it
 * closes over is shared by every request that isolate serves. The factory it is
 * given, `createServer()` in `src/server.ts`, runs once per request and builds a
 * brand-new `McpServer` with freshly registered tools.
 *
 * If someone moved the `new McpServer(...)` call up to module scope and
 * registered the tools there instead, all concurrent requests in the isolate
 * would share one server object and one tool registry. Tool handlers would then
 * run against shared instance state: under load, one caller's arguments or
 * reply can surface in another caller's response. That is the bug these tests
 * exist to catch, and it only shows up when calls overlap, which is why the main
 * test fires all twenty at once with `Promise.all` instead of one at a time.
 *
 * Because each request gets its own server, there is nothing to share, and each
 * reply must carry exactly its own name.
 */
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

/**
 * The URL only decides which request reaches the Worker, not where it runs.
 * A request built in-process carries no `Host` header, and the handler's
 * DNS-rebinding guard (which only switches on for `localhost` and
 * `*.workers.dev` URLs) answers 403 when `Host` is missing. A non-local host
 * keeps the unit test out of that network-only guard; the route, the factory
 * and the tool call are exercised exactly as they are in production.
 */
const ENDPOINT = "https://example.com/mcp";
const TOTAL = 20;
const NAMES = Array.from({ length: TOTAL }, (_, i) => `User-${String(i + 1).padStart(2, "0")}`);

/** The parts of a JSON-RPC tool result this test inspects. */
type ToolCallResult = {
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: { name?: string; greeting?: string };
  isError?: boolean;
};

/** The parts of a JSON-RPC response this test inspects. */
type JsonRpcResponse = {
  jsonrpc?: string;
  id?: number;
  result?: ToolCallResult;
  error?: { code?: number; message?: string };
};

/** The parts of a `tools/list` result this test inspects. */
type ToolsListResult = {
  tools?: Array<{ name?: string }>;
};

function requestHeaders(method: string, toolName?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  // `Mcp-Name` mirrors `params.name`, so it is sent only for methods that have one.
  if (toolName !== undefined) headers["Mcp-Name"] = toolName;
  return headers;
}

/**
 * A 2026-07-28 request envelope: the protocol revision and the client's
 * capabilities travel in `_meta` on every request, because the protocol has no
 * `initialize` handshake and no sessions.
 */
function meta() {
  return {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}

/** Reads a JSON body, or the last `data:` line of a single-response SSE stream. */
async function readJson(response: Response): Promise<JsonRpcResponse> {
  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";

  if (contentType.includes("text/event-stream")) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter((line) => line.length > 0);

    if (dataLines.length === 0) throw new Error("SSE response carried no data line");
    return JSON.parse(dataLines[dataLines.length - 1]) as JsonRpcResponse;
  }

  return JSON.parse(text) as JsonRpcResponse;
}

type GreetCall = {
  id: number;
  name: string;
  status: number;
  payload: JsonRpcResponse;
};

async function callGreet(name: string, id: number): Promise<GreetCall> {
  const response = await exports.default.fetch(ENDPOINT, {
    method: "POST",
    headers: requestHeaders("tools/call", "greet"),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        _meta: meta(),
      },
    }),
  });

  return { id, name, status: response.status, payload: await readJson(response) };
}

describe("step 01: stateless MCP server", () => {
  it("answers 20 concurrent greet calls without mixing callers", async () => {
    // Every fetch starts in the same tick: the calls overlap on purpose.
    const calls = await Promise.all(NAMES.map((name, index) => callGreet(name, 100 + index)));

    expect(calls.length, "not every request produced a response").toBe(TOTAL);

    const answersByName = new Map<string, number>();

    for (const call of calls) {
      const label = `${call.name} (id ${call.id})`;
      const result = call.payload.result;

      expect(call.status, `${label}: HTTP status`).toBe(200);
      expect(call.payload.jsonrpc, `${label}: jsonrpc version`).toBe("2.0");
      expect(call.payload.id, `${label}: response id must match its request`).toBe(call.id);
      expect(call.payload.error, `${label}: transport error`).toBeUndefined();
      expect(result, `${label}: missing result`).toBeDefined();
      expect(result?.isError, `${label}: tool reported an error`).not.toBe(true);

      // The reply must describe this caller, not somebody else.
      expect(result?.structuredContent?.name, `${label}: structuredContent.name`).toBe(call.name);

      const greeting = result?.structuredContent?.greeting ?? "";
      expect(greeting, `${label}: greeting is empty`).not.toBe("");
      expect(greeting.includes(call.name), `${label}: greeting must contain its own name`).toBe(true);

      for (const other of NAMES) {
        if (other === call.name) continue;
        expect(
          greeting.includes(other),
          `${label}: greeting leaked another caller's name "${other}"`,
        ).toBe(false);
      }

      const answeredName = result?.structuredContent?.name ?? "(none)";
      answersByName.set(answeredName, (answersByName.get(answeredName) ?? 0) + 1);
    }

    // All 20 names came back, each exactly once: none missing, none duplicated.
    for (const name of NAMES) {
      expect(answersByName.get(name), `${name} must be answered exactly once`).toBe(1);
    }
    expect(answersByName.size, "an unexpected name came back").toBe(TOTAL);
  });

  it("advertises exactly the greet and get_time tools", async () => {
    const response = await exports.default.fetch(ENDPOINT, {
      method: "POST",
      headers: requestHeaders("tools/list"),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: meta() },
      }),
    });

    expect(response.status).toBe(200);

    const payload = (await readJson(response)) as JsonRpcResponse & { result?: ToolsListResult };
    const names = (payload.result?.tools ?? []).map((tool) => tool.name).sort();

    expect(names).toEqual(["get_time", "greet"]);
  });
});
