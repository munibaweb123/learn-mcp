/**
 * Step 03 tests: notes as resources, the summarize_notes prompt, and the
 * subscription handshake for list-changed notifications.
 *
 * The notes tools keep their own tests in `notes.test.ts`, which this file
 * does not touch. These tests check the behaviour a client sees over MCP:
 * the resource template, the concrete note list, reading one note's text,
 * prompt discovery and arguments, and the subscription stream.
 *
 * Each request is a 2026-07-28 envelope: the protocol version and client
 * capabilities travel in `_meta` on every request, because the protocol has no
 * initialize handshake and no sessions.
 */
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createAuthFixture,
  mintAccessToken,
  type AuthFixture,
} from "./helpers/auth-fixtures";

/**
 * A non-local host keeps the request out of the handler's DNS-rebinding guard,
 * which only switches on for `localhost` and `*.workers.dev` URLs and answers
 * 403 when `Host` is missing. The URL only decides which request reaches the
 * Worker, not where it runs.
 */
const ENDPOINT = "https://example.com/mcp";

/** Network tests get more than the 5s default: the Workers runtime warms up slowly here. */
const NETWORK_TIMEOUT = 20_000;

// /mcp now requires a verified bearer token; this one belongs to a fresh user.
let fixture: AuthFixture;
let accessToken: string;
let scope: { orgId: string; userId: string };

beforeAll(async () => {
  fixture = await createAuthFixture();
  accessToken = await mintAccessToken(fixture);
  scope = { orgId: fixture.orgId, userId: fixture.userId };
});

type ToolResult = {
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type JsonRpcResponse<T> = {
  jsonrpc?: string;
  id?: number;
  result?: T;
  error?: { code?: number; message?: string };
};

type DiscoverResult = {
  capabilities?: {
    resources?: { listChanged?: boolean };
    prompts?: { listChanged?: boolean };
  };
};

type ResourceTemplatesResult = {
  resourceTemplates?: Array<{
    uriTemplate?: string;
    name?: string;
    title?: string;
    description?: string;
    mimeType?: string;
  }>;
};

type ResourcesListResult = {
  resources?: Array<{
    uri?: string;
    name?: string;
    title?: string;
    description?: string;
    mimeType?: string;
  }>;
};

type ResourceReadResult = {
  contents?: Array<{ uri?: string; mimeType?: string; text?: string }>;
};

type PromptsListResult = {
  prompts?: Array<{
    name?: string;
    title?: string;
    description?: string;
    arguments?: Array<{ name?: string; description?: string; required?: boolean }>;
  }>;
};

type GetPromptResult = {
  messages?: Array<{
    role?: string;
    content?: { type?: string; text?: string };
  }>;
};

function requestHeaders(
  method: string,
  name?: string,
  token: string = accessToken,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
    authorization: `Bearer ${token}`,
  };
  // SEP-2243 mirrors the routing parameter into `Mcp-Name`: the tool name for
  // tools/call, the prompt name for prompts/get, and the URI for
  // resources/read. A missing mirror is rejected with -32020 (HeaderMismatch).
  if (name !== undefined) headers["Mcp-Name"] = name;
  return headers;
}

/** The value a method mirrors into `Mcp-Name`, or undefined when it has none. */
function mirroredName(method: string, params: Record<string, unknown>): string | undefined {
  if (method === "resources/read" && typeof params.uri === "string") return params.uri;
  return typeof params.name === "string" ? params.name : undefined;
}

function meta() {
  return {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}

/** Reads a JSON body, or the last `data:` line of a single-response SSE stream. */
async function readJson<T>(response: Response): Promise<JsonRpcResponse<T>> {
  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";

  if (contentType.includes("text/event-stream")) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter((line) => line.length > 0);

    if (dataLines.length === 0) throw new Error("SSE response carried no data line");
    return JSON.parse(dataLines[dataLines.length - 1]) as JsonRpcResponse<T>;
  }

  return JSON.parse(text) as JsonRpcResponse<T>;
}

async function post<T>(
  method: string,
  params: Record<string, unknown>,
  id = 1,
  token: string = accessToken,
): Promise<{ status: number; body: JsonRpcResponse<T> }> {
  const response = await exports.default.fetch(ENDPOINT, {
    method: "POST",
    headers: requestHeaders(method, mirroredName(method, params), token),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: { ...params, _meta: meta() },
    }),
  });

  return { status: response.status, body: await readJson<T>(response) };
}

function callTool(tool: string, args: Record<string, unknown>, id = 1) {
  return post<ToolResult>("tools/call", { name: tool, arguments: args }, id);
}

/** Creates one note through the real MCP tool and returns its ID. */
async function createNote(title: string, text: string): Promise<string> {
  const created = await callTool("create_note", { title, text });
  expect(created.body.result?.isError).not.toBe(true);

  const id = String(created.body.result?.structuredContent?.id ?? "");
  expect(id).not.toBe("");
  return id;
}

type SseMessage = {
  method?: string;
  params?: { notifications?: Record<string, boolean> };
};

/** Reads the first SSE frame whose `method` matches, with a bounded wait. */
async function firstMessage(
  stdout: ReadableStream<Uint8Array>,
  method: string,
  timeoutMs = 3000,
): Promise<SseMessage> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let buffer = "";
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;

  try {
    while (Date.now() < deadline) {
      pending ??= reader.read();
      const race = await Promise.race([
        pending.then((result) => ({ kind: "data" as const, result })),
        new Promise<{ kind: "timeout" }>((resolve) =>
          setTimeout(() => resolve({ kind: "timeout" }), 150),
        ),
      ]);

      if (race.kind === "data") {
        pending = undefined;
        if (race.result.done) throw new Error(`stream closed before ${method}`);
        buffer += decoder.decode(race.result.value, { stream: true });
      }

      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        const dataLines = raw
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice("data:".length).trim())
          .filter((line) => line.length > 0);

        // Keepalive frames are SSE comments (`: keepalive`) and carry no data.
        if (dataLines.length > 0) {
          const message = JSON.parse(dataLines.join("\n")) as SseMessage;
          if (message.method === method) return message;
        }

        boundary = buffer.indexOf("\n\n");
      }
    }

    throw new Error(`timed out waiting for ${method}`);
  } finally {
    await reader.cancel().catch(() => {
      // The stream may already be closed; that is fine.
    });
  }
}

describe("step 03: notes as resources", () => {
  it(
    "advertises the resources and prompts capabilities",
    async () => {
      const { status, body } = await post<DiscoverResult>("server/discover", {});

      expect(status).toBe(200);
      expect(body.error).toBeUndefined();
      // Without listChanged: true, a listen filter for resources is dropped and
      // the stream closes at once.
      expect(body.result?.capabilities?.resources?.listChanged).toBe(true);
      expect(body.result?.capabilities?.prompts?.listChanged).toBe(true);
    },
    NETWORK_TIMEOUT,
  );

  it(
    "lists one note://{id} resource template",
    async () => {
      const { status, body } = await post<ResourceTemplatesResult>("resources/templates/list", {});

      expect(status).toBe(200);
      expect(body.error).toBeUndefined();

      const templates = body.result?.resourceTemplates ?? [];
      const noteTemplate = templates.find((template) => template.uriTemplate === "note://{id}");

      expect(noteTemplate).toBeDefined();
      expect(noteTemplate?.name).toBe("note");
      expect(noteTemplate?.title).toBe("Note");
      expect(noteTemplate?.description).toBeTruthy();
      expect(noteTemplate?.mimeType).toBe("text/plain");
    },
    NETWORK_TIMEOUT,
  );

  it(
    "lists a concrete resource for each note that exists",
    async () => {
      const id = await createNote("Resource list check", "This note should appear as a resource.");

      const { status, body } = await post<ResourcesListResult>("resources/list", {});
      expect(status).toBe(200);
      expect(body.error).toBeUndefined();

      const resource = (body.result?.resources ?? []).find((entry) => entry.uri === `note://${id}`);

      expect(resource).toBeDefined();
      expect(resource?.name).toBe("Resource list check");
      expect(resource?.mimeType).toBe("text/plain");
      expect(resource?.description).toContain("Note created");
    },
    NETWORK_TIMEOUT,
  );

  it(
    "reads a note's text exactly as stored",
    async () => {
      const text = "Line one.\nLine two, with a blank line after it.\n\nLine four.";
      const id = await createNote("Resource read check", text);

      const { status, body } = await post<ResourceReadResult>("resources/read", {
        uri: `note://${id}`,
      });

      expect(status).toBe(200);
      expect(body.error).toBeUndefined();

      const contents = body.result?.contents ?? [];
      expect(contents).toHaveLength(1);
      expect(contents[0]?.uri).toBe(`note://${id}`);
      expect(contents[0]?.mimeType).toBe("text/plain");
      expect(contents[0]?.text).toBe(text);
    },
    NETWORK_TIMEOUT,
  );

  it(
    "answers a missing note with -32602 and no empty contents array",
    async () => {
      const missingId = crypto.randomUUID();

      const { body } = await post<ResourceReadResult>("resources/read", {
        uri: `note://${missingId}`,
      });

      expect(body.result).toBeUndefined();
      expect(body.error?.code).toBe(-32602);
    },
    NETWORK_TIMEOUT,
  );

  it(
    "treats an address that is not a note ID as missing",
    async () => {
      const { body } = await post<ResourceReadResult>("resources/read", {
        uri: "note://not-a-uuid",
      });

      expect(body.result).toBeUndefined();
      expect(body.error?.code).toBe(-32602);
    },
    NETWORK_TIMEOUT,
  );

  it(
    "reports a damaged record as an internal error, not a miss",
    async () => {
      const damagedId = crypto.randomUUID();
      // Valid JSON, but not a note: the kind of corruption a bad migration or a
      // hand-edited key produces.
      const damagedKey = `org:${scope.orgId}:user:${scope.userId}:note:${damagedId}`;
      await env.NOTES.put(damagedKey, JSON.stringify({ id: damagedId, title: "Broken" }));

      try {
        const { body } = await post<ResourceReadResult>("resources/read", {
          uri: `note://${damagedId}`,
        });

        expect(body.result).toBeUndefined();
        expect(body.error?.code).toBe(-32603);
        expect(body.error?.message?.toLowerCase()).toContain("damaged");
      } finally {
        await env.NOTES.delete(damagedKey);
      }
    },
    NETWORK_TIMEOUT,
  );

  it(
    "lists and reads only resources in the caller's scope",
    async () => {
      const id = await createNote("Private to A", "Another user must not see this.");

      const other = await createAuthFixture();
      const otherToken = await mintAccessToken(other);

      const listed = await post<ResourcesListResult>("resources/list", {}, 2, otherToken);
      expect(listed.status).toBe(200);
      expect(
        (listed.body.result?.resources ?? []).some((entry) => entry.uri === `note://${id}`),
      ).toBe(false);

      const read = await post<ResourceReadResult>(
        "resources/read",
        { uri: `note://${id}` },
        3,
        otherToken,
      );
      expect(read.body.result).toBeUndefined();
      expect(read.body.error?.code).toBe(-32602);
    },
    NETWORK_TIMEOUT,
  );
});

describe("step 03: the summarize_notes prompt", () => {
  it(
    "lists summarize_notes with an optional tag argument",
    async () => {
      const { status, body } = await post<PromptsListResult>("prompts/list", {});

      expect(status).toBe(200);
      expect(body.error).toBeUndefined();

      const prompt = (body.result?.prompts ?? []).find((entry) => entry.name === "summarize_notes");
      expect(prompt).toBeDefined();
      expect(prompt?.title).toBe("Summarize notes");
      expect(prompt?.description).toBeTruthy();

      const tag = (prompt?.arguments ?? []).find((argument) => argument.name === "tag");
      expect(tag).toBeDefined();
      expect(tag?.required).toBe(false);
      expect(tag?.description).toContain("phrase");
    },
    NETWORK_TIMEOUT,
  );

  it(
    "builds a message that sends the model to the notes tools and resources",
    async () => {
      const { status, body } = await post<GetPromptResult>("prompts/get", {
        name: "summarize_notes",
      });

      expect(status).toBe(200);
      expect(body.error).toBeUndefined();

      const messages = body.result?.messages ?? [];
      expect(messages).toHaveLength(1);
      expect(messages[0]?.role).toBe("user");

      const text = messages[0]?.content?.text ?? "";
      expect(messages[0]?.content?.type).toBe("text");
      expect(text).toContain("list_notes");
      expect(text).toContain("get_note");
      expect(text).toContain("note://{id}");
      // The prompt must not pretend it has already read the notes.
      expect(text).toContain("Do not create, change or delete any note");
    },
    NETWORK_TIMEOUT,
  );

  it(
    "turns the tag into a case-insensitive phrase the model looks for",
    async () => {
      const { body } = await post<GetPromptResult>("prompts/get", {
        name: "summarize_notes",
        arguments: { tag: "pricing" },
      });

      expect(body.error).toBeUndefined();

      const text = body.result?.messages?.[0]?.content?.text ?? "";
      expect(text).toContain('"pricing"');
      expect(text).toContain("title or text");
      // The prompt must tell the model to match without regard to case.
      expect(text.toLowerCase()).toContain("ignoring case");
      expect(text.toLowerCase()).toContain("no note matches");
    },
    NETWORK_TIMEOUT,
  );

  it(
    "rejects a blank or overlong tag before the handler runs",
    async () => {
      const blank = await post<GetPromptResult>("prompts/get", {
        name: "summarize_notes",
        arguments: { tag: "" },
      });
      expect(blank.body.error?.code).toBe(-32602);

      const overlong = await post<GetPromptResult>("prompts/get", {
        name: "summarize_notes",
        arguments: { tag: "x".repeat(61) },
      });
      expect(overlong.body.error?.code).toBe(-32602);
    },
    NETWORK_TIMEOUT,
  );
});

/**
 * The subscription handshake.
 *
 * These tests stop at the acknowledgement on purpose. Delivering a change to an
 * open stream crosses request contexts, and the Workers runtime refuses to let
 * one request write to a stream created by another (the tests run in that
 * runtime, so a delivery assertion would fail for a reason that is not the
 * server's logic). `wrangler dev` and the curl demo in NOTES.md show the full
 * path: create a note while the stream is open and watch
 * `notifications/resources/list_changed` arrive.
 */
describe("step 03: list-changed subscriptions", () => {
  it(
    "acknowledges a resources list filter the server can honour",
    async () => {
      const controller = new AbortController();

      try {
        const listen = await exports.default.fetch(ENDPOINT, {
          method: "POST",
          headers: requestHeaders("subscriptions/listen"),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 900,
            method: "subscriptions/listen",
            params: { notifications: { resourcesListChanged: true }, _meta: meta() },
          }),
          signal: controller.signal,
        });

        expect(listen.status).toBe(200);
        expect(listen.headers.get("content-type")).toContain("text/event-stream");
        expect(listen.body).not.toBeNull();

        const ack = await firstMessage(
          listen.body as ReadableStream<Uint8Array>,
          "notifications/subscriptions/acknowledged",
        );

        // The server confirms exactly the filter it will deliver. If resources
        // did not advertise listChanged, this would come back empty and the
        // stream would close.
        expect(ack.params?.notifications).toEqual({ resourcesListChanged: true });
      } finally {
        controller.abort();
      }
    },
    NETWORK_TIMEOUT,
  );

  it(
    "rejects a listen request without a notifications filter",
    async () => {
      const { body } = await post<Record<string, never>>("subscriptions/listen", {});

      // `notifications` is REQUIRED on the listen request.
      expect(body.error?.code).toBe(-32602);
    },
    NETWORK_TIMEOUT,
  );
});
