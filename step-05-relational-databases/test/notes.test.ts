/**
 * Step 03 tests: the notes tools, against the real Worker and a local KV.
 *
 * The point of these tests is the behaviour a user sees through a client:
 * which tools exist, that a note survives a round trip through KV, that a
 * missing note produces a recoverable error, and that concurrent callers never
 * see each other's notes.
 *
 * Each request is a 2026-07-28 envelope: the protocol version and client
 * capabilities travel in `_meta` on every request, because the protocol has no
 * initialize handshake and no sessions.
 */
import { env, exports } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createBadToolServer } from "../src/bad-tool";
import {
  createNote,
  deleteNote,
  getNote,
  listNotes,
  NoteStoreError,
} from "../src/notes-store";
import {
  createAuthFixture,
  mintAccessToken,
  type AuthFixture,
} from "./helpers/auth-fixtures";

/**
 * The URL only decides which request reaches the Worker, not where it runs.
 * A request built in-process carries no `Host` header, and the handler's
 * DNS-rebinding guard (which only switches on for `localhost` and
 * `*.workers.dev` URLs) answers 403 when `Host` is missing. A non-local host
 * keeps the unit test out of that network-only guard.
 */
const ENDPOINT = "https://example.com/mcp";

/** The deliberately bad tool, served only inside this test file. */
const badHandler = createMcpHandler(createBadToolServer, { route: "/mcp" });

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

type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
};

type ToolsListResult = {
  tools?: Array<{ name?: string; title?: string; annotations?: ToolAnnotations }>;
};

type JsonRpcResponse<T> = {
  jsonrpc?: string;
  id?: number;
  result?: T;
  error?: { code?: number; message?: string };
};

function requestHeaders(
  method: string,
  toolName?: string,
  token: string = accessToken,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
    authorization: `Bearer ${token}`,
  };
  // `Mcp-Name` mirrors `params.name`, so it is sent only for methods that have one.
  if (toolName !== undefined) headers["Mcp-Name"] = toolName;
  return headers;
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
    headers: requestHeaders(
      method,
      typeof params.name === "string" ? params.name : undefined,
      token,
    ),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: { ...params, _meta: meta() },
    }),
  });

  return { status: response.status, body: await readJson<T>(response) };
}

function callTool(
  tool: string,
  args: Record<string, unknown>,
  id = 1,
  token: string = accessToken,
) {
  return post<ToolResult>("tools/call", { name: tool, arguments: args }, id, token);
}

/** Waits, so that two notes get clearly different timestamps. */
function tick(ms = 10): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A stand-in KV namespace, used only to simulate storage failures. */
function fakeNamespace(methods: Record<string, unknown>): KVNamespace {
  return methods as unknown as KVNamespace;
}

function errorText(result: { body: JsonRpcResponse<ToolResult> }): string {
  return result.body.result?.content?.[0]?.text ?? "";
}

describe("step 03: notes tools", () => {
  it("advertises the notes, member and identity tools with the right annotations", async () => {
    const { status, body } = await post<ToolsListResult>("tools/list", {});

    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const tools = body.result?.tools ?? [];
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
      "whoami",
    ]);

    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    // Reads may be auto-approved; a permanent delete must be flagged destructive.
    expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
  }, 20_000);

  it("keeps the intentionally bad save tool out of the production server", async () => {
    const request = new Request(ENDPOINT, {
      method: "POST",
      headers: requestHeaders("tools/list"),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: meta() },
      }),
    });

    // The bad factory really does advertise `save`; it is a working example,
    // not a comment.
    const badResponse = await badHandler.fetch(request);
    const badBody = await readJson<ToolsListResult>(badResponse);
    expect(badBody.error).toBeUndefined();
    expect(badBody.result?.tools?.map((tool) => tool.name)).toContain("save");

    // The production endpoint must still offer exactly the good tools.
    const production = await post<ToolsListResult>("tools/list", {});
    expect(production.body.result?.tools?.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
      "whoami",
    ]);
  }, 20_000);

  it("returns text and structured content from every tool, with the required hints", async () => {
    const { body } = await post<ToolsListResult>("tools/list", {});
    const tools = body.result?.tools ?? [];

    // Anthropic's review requires a title and both permission hints on every
    // tool, so check the whole set rather than only the two read tools.
    for (const tool of tools) {
      expect(tool.title, `${tool.name}: title`).toBeTruthy();
      expect(typeof tool.annotations?.readOnlyHint, `${tool.name}: readOnlyHint`).toBe("boolean");
      expect(typeof tool.annotations?.destructiveHint, `${tool.name}: destructiveHint`).toBe("boolean");
    }

    // One note is enough to exercise all four success paths.
    const created = await callTool("create_note", {
      title: "Output shape check",
      text: "Both content and structuredContent must be present.",
    });
    const id = String(created.body.result?.structuredContent?.id ?? "");
    expect(id).not.toBe("");

    const results = [
      ["create_note", created],
      ["get_note", await callTool("get_note", { id })],
      ["list_notes", await callTool("list_notes", { limit: 50 })],
      ["delete_note", await callTool("delete_note", { id })],
    ] as const;

    for (const [tool, result] of results) {
      expect(result.status, `${tool}: HTTP status`).toBe(200);
      expect(result.body.result?.isError, `${tool}: tool error`).not.toBe(true);

      // The text is what a user or model reads, so it may not be empty.
      const text = errorText(result);
      expect(text.trim(), `${tool}: text content`).not.toBe("");

      // structuredContent is the machine-readable twin; it must be a real object.
      const structured = result.body.result?.structuredContent;
      expect(typeof structured, `${tool}: structuredContent`).toBe("object");
      expect(structured, `${tool}: structuredContent must not be null`).not.toBeNull();
      expect(Object.keys(structured ?? {}).length, `${tool}: structuredContent fields`).toBeGreaterThan(0);
    }
  });

  it("creates, reads, lists and deletes a note", async () => {
    const created = await callTool("create_note", {
      title: "Call Ali at Karachi Foods",
      text: "Wants a price list on Friday.",
    });

    expect(created.status).toBe(200);
    expect(created.body.error).toBeUndefined();
    expect(created.body.result?.isError).not.toBe(true);

    const newNote = created.body.result?.structuredContent ?? {};
    const id = String(newNote.id ?? "");

    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(newNote.title).toBe("Call Ali at Karachi Foods");
    expect(Number.isNaN(Date.parse(String(newNote.createdAt)))).toBe(false);

    const read = await callTool("get_note", { id });
    expect(read.body.result?.isError).not.toBe(true);
    expect(read.body.result?.structuredContent?.text).toBe("Wants a price list on Friday.");
    expect(read.body.result?.structuredContent?.title).toBe("Call Ali at Karachi Foods");

    const listed = await callTool("list_notes", { limit: 50 });
    expect(listed.body.result?.isError).not.toBe(true);

    const summaries = (listed.body.result?.structuredContent?.notes ?? []) as Array<{
      id?: string;
      title?: string;
    }>;
    const summary = summaries.find((entry) => entry.id === id);
    expect(summary?.title).toBe("Call Ali at Karachi Foods");

    const removed = await callTool("delete_note", { id });
    expect(removed.body.result?.isError).not.toBe(true);
    expect(removed.body.result?.structuredContent?.deleted).toBe(true);

    const afterDelete = await callTool("get_note", { id });
    expect(afterDelete.body.result?.isError).toBe(true);
    expect(errorText(afterDelete)).toContain("list_notes");
  });

  it("treats a repeated delete as a safe success", async () => {
    const created = await callTool("create_note", {
      title: "Delete twice",
      text: "The second delete should not look like a failure.",
    });
    const id = String(created.body.result?.structuredContent?.id ?? "");

    const first = await callTool("delete_note", { id });
    expect(first.body.result?.isError).not.toBe(true);
    expect(first.body.result?.structuredContent?.deleted).toBe(true);

    // The same call again: the desired end state is already reached.
    const second = await callTool("delete_note", { id });
    expect(second.status).toBe(200);
    expect(second.body.result?.isError).not.toBe(true);
    expect(second.body.result?.structuredContent?.id).toBe(id);
    expect(second.body.result?.structuredContent?.deleted).toBe(false);
    expect(errorText(second)).toContain("nothing needed deleting");
    expect(errorText(second)).toContain("list_notes");
  });

  it("returns a recoverable error when get_note has no such note", async () => {
    const missingId = crypto.randomUUID();

    const read = await callTool("get_note", { id: missingId });
    expect(read.body.result?.isError).toBe(true);
    expect(errorText(read)).toContain(missingId);
    expect(errorText(read)).toContain("list_notes");
  });

  it("rejects invalid input with recoverable tool errors", async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["get_note", {}, "id"],
      ["get_note", { id: "not-a-uuid" }, "id"],
      ["delete_note", { id: "123" }, "id"],
      ["list_notes", { limit: 0 }, "limit"],
      ["list_notes", { limit: 51 }, "limit"],
      ["list_notes", { limit: 2.5 }, "limit"],
      ["list_notes", { cursor: "x".repeat(513) }, "cursor"],
      ["create_note", { title: "", text: "Body" }, "title"],
      ["create_note", { title: "   ", text: "Body" }, "title"],
      ["create_note", { title: "Title", text: "   " }, "text"],
      ["create_note", { title: "x".repeat(121), text: "Body" }, "title"],
      ["create_note", { title: "Title", text: "x".repeat(4001) }, "text"],
    ];

    for (const [tool, args, field] of cases) {
      const result = await callTool(tool, args);
      const label = `${tool} ${JSON.stringify(args).slice(0, 60)}`;

      // Validation is still a tool result, not a broken HTTP request.
      expect(result.status, label).toBe(200);
      expect(result.body.error, label).toBeUndefined();
      expect(result.body.result?.isError, label).toBe(true);
      expect(errorText(result).toLowerCase(), label).toContain(field);
    }
  });

  it("reports a list failure without claiming the cursor is the cause", async () => {
    // The local KV accepts arbitrary cursor strings, so a bad cursor cannot be
    // produced through the public tool. Simulate the outage instead.
    const spy = vi.spyOn(env.NOTES, "list").mockRejectedValue(new Error("KV unavailable"));

    try {
      const result = await callTool("list_notes", { limit: 5 });

      expect(result.status).toBe(200);
      expect(result.body.result?.isError).toBe(true);
      const text = errorText(result);
      // The message names both possibilities, because the handler cannot tell
      // a bad cursor from an outage.
      expect(text).toContain("cursor");
      expect(text).toContain("list_notes");
      expect(text.toLowerCase()).toContain("temporarily unavailable");
    } finally {
      spy.mockRestore();
    }
  });

  it("distinguishes a damaged record from a missing one", async () => {
    const damagedId = crypto.randomUUID();
    // Valid JSON, but not a note: the kind of corruption a bad migration or a
    // hand-edited key produces.
    const damagedKey = `org:${scope.orgId}:user:${scope.userId}:note:${damagedId}`;
    await env.NOTES.put(damagedKey, JSON.stringify({ id: damagedId, title: "Broken" }));

    const read = await callTool("get_note", { id: damagedId });
    expect(read.body.result?.isError).toBe(true);
    expect(errorText(read).toLowerCase()).toContain("damaged");
    expect(errorText(read)).toContain("Nothing was changed");

    const removed = await callTool("delete_note", { id: damagedId });
    expect(removed.body.result?.isError).toBe(true);
    expect(errorText(removed).toLowerCase()).toContain("damaged");
    expect(removed.body.result?.structuredContent).toBeUndefined();

    await env.NOTES.delete(damagedKey);
  });

  it("treats invalid JSON as a damaged record, not a storage outage", async () => {
    const damagedId = crypto.randomUUID();
    const damagedKey = `org:${scope.orgId}:user:${scope.userId}:note:${damagedId}`;
    await env.NOTES.put(damagedKey, "this is not json");

    const read = await callTool("get_note", { id: damagedId });
    expect(read.body.result?.isError).toBe(true);
    expect(errorText(read).toLowerCase()).toContain("damaged");

    await env.NOTES.delete(damagedKey);
  });

  it("skips an index entry whose metadata is unreadable, and says so", async () => {
    const ghostId = crypto.randomUUID();
    const key = `org:${scope.orgId}:user:${scope.userId}:note-index:0000000000001:${ghostId}`;
    await env.NOTES.put(key, "", {
      metadata: { title: "Ghost", createdAt: "not-a-date" },
    });

    const listed = await callTool("list_notes", { limit: 50 });
    expect(listed.body.result?.isError).not.toBe(true);
    expect(errorText(listed).toLowerCase()).toContain("skipped");

    const notes = (listed.body.result?.structuredContent?.notes ?? []) as Array<{ title?: string }>;
    expect(notes.some((note) => note.title === "Ghost")).toBe(false);

    await env.NOTES.delete(key);
  });

  it("lists a ghost index entry but reports its missing record honestly", async () => {
    const ghostId = crypto.randomUUID();
    const key = `org:${scope.orgId}:user:${scope.userId}:note-index:0000000000002:${ghostId}`;
    await env.NOTES.put(key, "", {
      metadata: { title: "Ghost record", createdAt: new Date().toISOString() },
    });

    const listed = await callTool("list_notes", { limit: 50 });
    const notes = (listed.body.result?.structuredContent?.notes ?? []) as Array<{ title?: string }>;
    expect(notes.some((note) => note.title === "Ghost record")).toBe(true);

    const read = await callTool("get_note", { id: ghostId });
    expect(read.body.result?.isError).toBe(true);
    expect(errorText(read)).toContain("No note has the ID");

    // Known limitation: without a record we cannot derive the index key, so the
    // ghost entry is not removed. The tool still reports the end state honestly.
    const removed = await callTool("delete_note", { id: ghostId });
    expect(removed.body.result?.isError).not.toBe(true);
    expect(removed.body.result?.structuredContent?.deleted).toBe(false);

    await env.NOTES.delete(key);
  });

  it("rolls back the record when create_note cannot write the index", async () => {
    const deletedKeys: string[] = [];
    let puts = 0;

    const namespace = fakeNamespace({
      put: async () => {
        puts += 1;
        if (puts === 2) throw new Error("index write failed");
      },
      delete: async (key: string) => {
        deletedKeys.push(key);
      },
    });

    let caught: unknown;
    try {
      await createNote(scope, { title: "Partial", text: "Body" }, namespace);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(NoteStoreError);
    const error = caught as NoteStoreError;
    expect(error.kind).toBe("create-failed");
    // The record write is undone; the index was never written.
    expect(deletedKeys).toHaveLength(1);
    expect(deletedKeys[0]?.startsWith(`org:${scope.orgId}:user:${scope.userId}:note:`)).toBe(true);
    expect(deletedKeys[0]).toMatch(/note:[0-9a-f-]{36}$/);
  });

  it("reports an unlisted note when create_note rollback also fails", async () => {
    let puts = 0;

    const namespace = fakeNamespace({
      put: async () => {
        puts += 1;
        if (puts === 2) throw new Error("index write failed");
      },
      delete: async () => {
        throw new Error("rollback failed");
      },
    });

    let caught: unknown;
    try {
      await createNote(scope, { title: "Orphan", text: "Body" }, namespace);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(NoteStoreError);
    const error = caught as NoteStoreError;
    expect(error.kind).toBe("create-unlisted");
    expect(error.noteId).toMatch(/^[0-9a-f-]{36}$/);
    expect(error.message).toContain(String(error.noteId));
    expect(error.message).toContain("list_notes");
  });

  it("explains both kinds of partial delete failure", async () => {
    const stored = {
      id: crypto.randomUUID(),
      title: "Stored",
      text: "Body",
      createdAt: new Date().toISOString(),
    };

    // The index delete fails: nothing has changed yet.
    let deleteCalls = 0;
    const firstFailure = fakeNamespace({
      get: async () => JSON.stringify(stored),
      delete: async () => {
        deleteCalls += 1;
        throw new Error("index delete failed");
      },
    });

    let caught: unknown;
    try {
      await deleteNote(scope, stored.id, firstFailure);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NoteStoreError);
    expect((caught as NoteStoreError).kind).toBe("delete-failed");
    expect((caught as NoteStoreError).message).toContain("nothing was deleted");
    expect(deleteCalls).toBe(1);

    // The index is gone but the record delete fails: a retry finishes the job.
    deleteCalls = 0;
    const secondFailure = fakeNamespace({
      get: async () => JSON.stringify(stored),
      delete: async () => {
        deleteCalls += 1;
        if (deleteCalls === 2) throw new Error("record delete failed");
      },
    });

    caught = undefined;
    try {
      await deleteNote(scope, stored.id, secondFailure);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NoteStoreError);
    expect((caught as NoteStoreError).kind).toBe("delete-failed");
    expect((caught as NoteStoreError).message).toContain("removed from the list");
  });

  it("wraps storage failures instead of leaking the raw error", async () => {
    const id = crypto.randomUUID();

    let caught: unknown;
    try {
      await getNote(scope, id, fakeNamespace({ get: async () => { throw new Error("raw KV detail"); } }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NoteStoreError);
    expect((caught as NoteStoreError).kind).toBe("read-failed");
    expect((caught as NoteStoreError).original).toBeInstanceOf(Error);

    caught = undefined;
    try {
      await listNotes(scope, { limit: 10 }, fakeNamespace({ list: async () => { throw new Error("raw list detail"); } }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NoteStoreError);
    expect((caught as NoteStoreError).kind).toBe("list-failed");
  });

  it(
    "answers 20 concurrent creates without mixing callers",
    async () => {
      const total = 20;
      const titles = Array.from({ length: total }, (_, index) => `Concurrent note ${index + 1}`);

      // Every create starts in the same tick: the calls overlap on purpose.
      const results = await Promise.all(
        titles.map((title, index) =>
          callTool("create_note", { title, text: `Body for concurrent note ${index + 1}.` }, 100 + index),
        ),
      );

      const ids = new Set<string>();

      results.forEach((result, index) => {
        expect(result.status, `request ${index + 1}: HTTP status`).toBe(200);
        expect(result.body.result?.isError, `request ${index + 1}: tool error`).not.toBe(true);

        const content = result.body.result?.structuredContent ?? {};
        const id = String(content.id ?? "");

        // Each reply must describe its own caller's note, not somebody else's.
        expect(content.title, `request ${index + 1}: title`).toBe(titles[index]);
        expect(id, `request ${index + 1}: missing id`).toMatch(/^[0-9a-f-]{36}$/i);

        ids.add(id);
      });

      expect(ids.size, "every concurrent create must get its own ID").toBe(total);

      // And every note is listed once, with its own title.
      const listed = await callTool("list_notes", { limit: 50 });
      const summaries = (listed.body.result?.structuredContent?.notes ?? []) as Array<{
        id?: string;
        title?: string;
      }>;
      const byId = new Map(summaries.map((entry) => [entry.id, entry.title]));

      for (const id of ids) {
        expect(byId.get(id), `note ${id} must be listed`).toBeDefined();
      }
      for (const [index, id] of [...ids].entries()) {
        expect(byId.get(id), `note ${index + 1} title`).toMatch(/^Concurrent note \d+$/);
      }
    },
    30_000,
  );

  it(
    "pages newest first and reports the cursor honestly",
    async () => {
      const first = await callTool("create_note", { title: "Ordering A", text: "Oldest of three." });
      const firstId = String(first.body.result?.structuredContent?.id ?? "");

      await tick();
      const second = await callTool("create_note", { title: "Ordering B", text: "Middle of three." });
      const secondId = String(second.body.result?.structuredContent?.id ?? "");

      await tick();
      const third = await callTool("create_note", { title: "Ordering C", text: "Newest of three." });
      const thirdId = String(third.body.result?.structuredContent?.id ?? "");

      const pageOne = await callTool("list_notes", { limit: 2 });
      const pageOneNotes = (pageOne.body.result?.structuredContent?.notes ?? []) as Array<{
        id?: string;
        createdAt?: string;
      }>;

      // Timestamp keys make this true for the whole namespace, not just the page.
      expect(pageOneNotes.length).toBe(2);
      expect(pageOneNotes[0]?.id).toBe(thirdId);
      expect(pageOneNotes[1]?.id).toBe(secondId);

      const nextCursor = pageOne.body.result?.structuredContent?.nextCursor;
      expect(typeof nextCursor).toBe("string");

      const pageOneText = errorText(pageOne);
      expect(pageOneText).toContain("More notes are available");
      // The cursor sentence used to end with a doubled full stop.
      expect(pageOneText.endsWith("..")).toBe(false);

      const pageTwo = await callTool("list_notes", { limit: 2, cursor: String(nextCursor) });
      const pageTwoNotes = (pageTwo.body.result?.structuredContent?.notes ?? []) as Array<{
        id?: string;
        createdAt?: string;
      }>;

      expect(pageTwoNotes.some((note) => note.id === firstId)).toBe(true);
      // No note appears on both pages.
      expect(pageTwoNotes.some((note) => note.id === thirdId || note.id === secondId)).toBe(false);

      // Within a page, timestamps never increase: the order is newest first.
      const times = [...pageOneNotes, ...pageTwoNotes].map((note) => Date.parse(String(note.createdAt)));
      for (let index = 1; index < times.length; index += 1) {
        expect(times[index]).toBeLessThanOrEqual(times[index - 1] as number);
      }
    },
    30_000,
  );
});

describe("step 05: notes are isolated by verified organization and user", () => {
  function listedIds(result: { body: JsonRpcResponse<ToolResult> }): string[] {
    const notes = (result.body.result?.structuredContent?.notes ?? []) as Array<{ id?: string }>;
    return notes.map((note) => String(note.id ?? "")).filter(Boolean);
  }

  async function createUserInOrganization(orgId: string): Promise<string> {
    const second = await createAuthFixture();
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(crypto.randomUUID(), orgId, second.userId, "member", new Date().toISOString())
      .run();

    return mintAccessToken({ ...second, orgId });
  }

  it("stores a note under the caller's organization and user prefix", async () => {
    const created = await callTool("create_note", {
      title: "Scoped key check",
      text: "The record must carry both identities.",
    });
    const id = String(created.body.result?.structuredContent?.id ?? "");

    const stored = await env.NOTES.get(
      `org:${scope.orgId}:user:${scope.userId}:note:${id}`,
    );
    expect(stored).toBeTruthy();
  });

  it("keeps two users in one organization apart", async () => {
    const created = await callTool("create_note", {
      title: "Only A may read this",
      text: "Same company, different user.",
    });
    const id = String(created.body.result?.structuredContent?.id ?? "");
    const secondToken = await createUserInOrganization(fixture.orgId);

    const listed = await callTool("list_notes", { limit: 50 }, 11, secondToken);
    expect(listedIds(listed)).not.toContain(id);

    const read = await callTool("get_note", { id }, 12, secondToken);
    expect(read.body.result?.isError).toBe(true);
    expect(errorText(read)).toContain("No note has the ID");

    const removed = await callTool("delete_note", { id }, 13, secondToken);
    expect(removed.body.result?.structuredContent?.deleted).toBe(false);

    const ownerRead = await callTool("get_note", { id }, 14);
    expect(ownerRead.body.result?.isError).not.toBe(true);
  });

  it("keeps two organizations apart", async () => {
    const created = await callTool("create_note", {
      title: "Only this company may read this",
      text: "A token from another company must not reach it.",
    });
    const id = String(created.body.result?.structuredContent?.id ?? "");

    const other = await createAuthFixture();
    const otherToken = await mintAccessToken(other);

    const listed = await callTool("list_notes", { limit: 50 }, 21, otherToken);
    expect(listedIds(listed)).not.toContain(id);

    const read = await callTool("get_note", { id }, 22, otherToken);
    expect(read.body.result?.isError).toBe(true);
    expect(errorText(read)).toContain("No note has the ID");

    const removed = await callTool("delete_note", { id }, 23, otherToken);
    expect(removed.body.result?.structuredContent?.deleted).toBe(false);

    const ownerRead = await callTool("get_note", { id }, 24);
    expect(ownerRead.body.result?.isError).not.toBe(true);
  });

  it("does not leak another scope through pagination or a reused cursor", async () => {
    const ownIds = new Set<string>();
    for (let index = 0; index < 5; index += 1) {
      const created = await callTool("create_note", {
        title: `Paging A ${index}`,
        text: "Belongs to A.",
      });
      ownIds.add(String(created.body.result?.structuredContent?.id ?? ""));
    }

    const other = await createAuthFixture();
    const otherToken = await mintAccessToken(other);
    const otherIds = new Set<string>();
    for (let index = 0; index < 5; index += 1) {
      const created = await callTool("create_note", {
        title: `Paging B ${index}`,
        text: "Belongs to B.",
      }, 30 + index, otherToken);
      otherIds.add(String(created.body.result?.structuredContent?.id ?? ""));
    }

    const seen = new Set<string>();
    let cursor: string | undefined;
    let firstOwnCursor: string | undefined;

    do {
      const page = await callTool("list_notes", {
        limit: 5,
        ...(cursor === undefined ? {} : { cursor }),
      });
      expect(page.body.result?.isError).not.toBe(true);

      for (const id of listedIds(page)) {
        expect(otherIds.has(id), "another organization's note appeared").toBe(false);
        seen.add(id);
      }

      const next = page.body.result?.structuredContent?.nextCursor;
      firstOwnCursor ??= typeof next === "string" ? next : undefined;
      cursor = typeof next === "string" ? next : undefined;
    } while (cursor !== undefined);

    for (const id of ownIds) expect(seen.has(id)).toBe(true);
    expect(firstOwnCursor).toBeTruthy();

    const reused = await callTool(
      "list_notes",
      { limit: 5, cursor: String(firstOwnCursor) },
      99,
      otherToken,
    );
    expect(reused.body.result?.isError).toBe(true);
    expect(errorText(reused).toLowerCase()).toContain("cursor");
  });

  it("fails closed without a verified scope", async () => {
    const { noteScopeFromAuth } = await import("../src/server");
    expect(noteScopeFromAuth(undefined)).toBeUndefined();
    expect(noteScopeFromAuth({ token: "t", clientId: "c", scopes: [] })).toBeUndefined();
    expect(noteScopeFromAuth({ token: "t", clientId: "c", scopes: [], extra: { orgId: "org-A" } })).toBeUndefined();
    expect(noteScopeFromAuth({ token: "t", clientId: "c", scopes: [], extra: { userId: "user-A" } })).toBeUndefined();
  });

  it("never touches KV when the scope is missing or unsafe", async () => {
    let touched = false;
    const namespace = fakeNamespace({
      get: async () => { touched = true; return null; },
      list: async () => { touched = true; return { keys: [], list_complete: true }; },
      put: async () => { touched = true; },
      delete: async () => { touched = true; },
    });

    await expect(
      getNote({ orgId: "", userId: "user-A" }, crypto.randomUUID(), namespace),
    ).rejects.toBeInstanceOf(NoteStoreError);
    await expect(
      listNotes({ orgId: "org-A", userId: "" }, { limit: 1 }, namespace),
    ).rejects.toBeInstanceOf(NoteStoreError);

    expect(touched).toBe(false);
  });
});
