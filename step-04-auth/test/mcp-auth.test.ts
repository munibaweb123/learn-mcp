/**
 * Task 5: /mcp only answers a verified bearer token whose company still has
 * exactly one membership for the caller.
 *
 * These tests use the real Worker, the real Better Auth instance and the local
 * D1 database. Tokens are minted with the project's own signing key so each
 * test can break exactly one thing.
 */
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createAuthFixture,
  mintAccessToken,
  signInCookie,
  type AuthFixture,
} from "./helpers/auth-fixtures";

const ENDPOINT = "https://example.com/mcp";

let fixture: AuthFixture;

beforeAll(async () => {
  fixture = await createAuthFixture();
});

function meta() {
  return {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}

function requestHeaders(
  method: string,
  toolName?: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
    ...extra,
  };
  if (toolName !== undefined) headers["Mcp-Name"] = toolName;
  return headers;
}

async function post(
  token: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return exports.default.fetch(ENDPOINT, {
    method: "POST",
    headers: requestHeaders(
      method,
      typeof params.name === "string" ? params.name : undefined,
      {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...extraHeaders,
      },
    ),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: meta() },
    }),
  });
}

type JsonRpcBody = {
  jsonrpc?: string;
  id?: number | null;
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: Array<{ name?: string }>;
  };
  error?: { code?: number; message?: string };
};

async function readJson(response: Response): Promise<JsonRpcBody> {
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter((line) => line.length > 0);
    return JSON.parse(data[data.length - 1] ?? "{}") as JsonRpcBody;
  }
  return JSON.parse(text) as JsonRpcBody;
}

describe("task 5: MCP bearer authentication", () => {
  it("rejects a request with no token and points at the discovery metadata", async () => {
    const response = await post(undefined, "tools/list");

    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain("resource_metadata=");
    expect(challenge).toContain(
      `${env.BETTER_AUTH_URL}/.well-known/oauth-protected-resource/mcp`,
    );

    const body = await readJson(response);
    expect(body.error?.code).toBe(-32000);
    expect(body.id).toBeNull();
  });

  it("rejects a malformed token", async () => {
    const response = await post("not-a-jwt", "tools/list");

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate") ?? "").toContain('error="invalid_token"');
  });

  it("rejects an expired token", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await mintAccessToken(fixture, { exp: now - 60 });

    const response = await post(token, "tools/list");

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate") ?? "").toContain('error="invalid_token"');
  });

  it("rejects a token issued for another audience", async () => {
    const token = await mintAccessToken(fixture, { aud: "https://other.example/mcp" });

    const response = await post(token, "tools/list");

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate") ?? "").toContain('error="invalid_token"');
  });

  it("rejects a session cookie without a bearer token", async () => {
    const cookie = await signInCookie(fixture);

    const response = await post(undefined, "tools/list", {}, { cookie });

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate") ?? "").toContain("resource_metadata=");
  });

  it("rejects a valid token whose company has no membership", async () => {
    const token = await mintAccessToken(fixture, { org_id: crypto.randomUUID() });

    const response = await post(token, "tools/list");

    expect(response.status).toBe(403);
    const body = await readJson(response);
    expect(body.error?.code).toBe(-32000);
    expect(body.error?.message).toContain("not a member");
  });

  it("fails closed when the same user has two memberships in one company", async () => {
    const duplicateId = crypto.randomUUID();
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(duplicateId, fixture.orgId, fixture.userId, "admin", new Date().toISOString())
      .run();

    try {
      const token = await mintAccessToken(fixture);
      const response = await post(token, "tools/list");

      // Never merge the two roles or pick one: the request is refused.
      expect(response.status).toBe(403);
      const body = await readJson(response);
      expect(body.error?.message).toContain("ambiguous");
    } finally {
      await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "id" = ?')
        .bind(duplicateId)
        .run();
    }
  });

  it("reports the verified identity through whoami", async () => {
    const token = await mintAccessToken(fixture);

    const response = await post(token, "tools/call", { name: "whoami", arguments: {} });

    expect(response.status).toBe(200);
    const body = await readJson(response);
    expect(body.result?.isError).not.toBe(true);
    expect(body.result?.structuredContent).toEqual({
      userId: fixture.userId,
      orgId: fixture.orgId,
      role: "admin",
    });
  });

  it("keeps the notes tools working for an authenticated caller", async () => {
    const token = await mintAccessToken(fixture);

    const created = await post(token, "tools/call", {
      name: "create_note",
      arguments: { title: "Authenticated note", text: "Written through a checked token." },
    });
    const createdBody = await readJson(created);
    const id = String(createdBody.result?.structuredContent?.id ?? "");
    expect(id).not.toBe("");

    const read = await post(token, "tools/call", { name: "get_note", arguments: { id } });
    const readBody = await readJson(read);
    expect(readBody.result?.structuredContent?.text).toBe(
      "Written through a checked token.",
    );

    const removed = await post(token, "tools/call", { name: "delete_note", arguments: { id } });
    const removedBody = await readJson(removed);
    expect(removedBody.result?.structuredContent?.deleted).toBe(true);
  });
});
