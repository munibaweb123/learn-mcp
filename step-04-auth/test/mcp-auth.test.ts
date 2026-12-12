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
import { formatMemberListText, memberAdminContext } from "../src/server";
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

async function addMemberToFixtureCompany(
  role: "admin" | "member" = "member",
): Promise<{ userId: string; email: string; membershipId: string; token: string }> {
  const second = await createAuthFixture();
  const membershipId = crypto.randomUUID();

  await env.AUTH_DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
  )
    .bind(membershipId, fixture.orgId, second.userId, role, new Date().toISOString())
    .run();

  return {
    userId: second.userId,
    email: second.email,
    membershipId,
    token: await mintAccessToken({ ...second, orgId: fixture.orgId }),
  };
}

async function removeMembership(id: string): Promise<void> {
  await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "id" = ?').bind(id).run();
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

  it("includes one member's details in the text content", async () => {
    const solo = await createAuthFixture();
    const token = await mintAccessToken(solo);

    const response = await post(token, "tools/call", {
      name: "list_company_members",
      arguments: {},
    });
    const body = await readJson(response);
    const members = (body.result?.structuredContent?.members ?? []) as Array<{
      userId?: string;
      name?: string;
      email?: string;
      role?: string;
      joinedAt?: string;
    }>;
    const text = body.result?.content?.[0]?.text ?? "";

    expect(members).toHaveLength(1);
    expect(members[0]?.userId).toBe(solo.userId);
    expect(text).toContain(String(members[0]?.name));
    expect(text).toContain(String(members[0]?.email));
    expect(text).toContain(String(members[0]?.role));
    expect(text).toContain(String(members[0]?.joinedAt));
  });

  it("returns a clear empty state with no empty bullet", () => {
    const text = formatMemberListText([]);
    expect(text).toBe("No members were found in your company.");
    expect(text).not.toContain("- ");
  });

  it("keeps normal member formatting unchanged", () => {
    const text = formatMemberListText([
      {
        userId: "user-1",
        name: "Ada Admin",
        email: "ada@example.com",
        role: "admin",
        joinedAt: "2026-12-12T00:00:00.000Z",
      },
    ]);

    expect(text).toBe(
      "Found 1 member in your company.\n- Ada Admin <ada@example.com> (admin), joined 2026-12-12T00:00:00.000Z",
    );
  });

  it("normalizes control characters and repeated whitespace in every field", () => {
    const text = formatMemberListText([
      {
        userId: "user-1",
        name: "  Ada\r\nAdmin\t",
        email: " ada@example.com\u0000 ",
        role: " admin\t ",
        joinedAt: " 2026-12-12T00:00:00.000Z\r\n",
      },
    ]);

    expect(text).toBe(
      "Found 1 member in your company.\n- Ada Admin <ada@example.com> (admin), joined 2026-12-12T00:00:00.000Z",
    );
  });

  it("cannot inject a fake member bullet through a name", () => {
    const text = formatMemberListText([
      {
        userId: "user-1",
        name: "Alice\r\n- Mallory <mallory@example.com> (admin), joined 2026-01-01",
        email: "alice@example.com",
        role: "member",
        joinedAt: "2026-12-12T00:00:00.000Z",
      },
    ]);

    const bullets = text.split("\n").filter((line) => line.startsWith("- "));
    expect(bullets).toHaveLength(1);
    expect(text).not.toContain("\n- Mallory");
    expect(text).toContain("Alice - Mallory");
  });

  it("uses clear fallbacks for empty or missing fields", () => {
    const text = formatMemberListText([
      {
        userId: "user-1",
        name: "",
        email: "   ",
        role: undefined as unknown as string,
        joinedAt: undefined as unknown as string,
      },
    ]);

    expect(text).toBe(
      "Found 1 member in your company.\n- (no name) <(no email)> (unknown role), joined (unknown date)",
    );
  });

  it("lets an admin list the members of their own company", async () => {
    const added = await addMemberToFixtureCompany();
    try {
      const token = await mintAccessToken(fixture);
      const response = await post(token, "tools/call", {
        name: "list_company_members",
        arguments: {},
      });
      const body = await readJson(response);

      expect(response.status).toBe(200);
      expect(body.result?.isError).not.toBe(true);

      const members = (body.result?.structuredContent?.members ?? []) as Array<
        Record<string, unknown>
      >;
      expect(members.some((member) => member.userId === fixture.userId)).toBe(true);
      expect(members.some((member) => member.userId === added.userId)).toBe(true);

      const text = body.result?.content?.[0]?.text ?? "";
      for (const member of members) {
        expect(Object.keys(member).sort()).toEqual([
          "email",
          "joinedAt",
          "name",
          "role",
          "userId",
        ]);
        const email = String(member.email);
        expect(text).toContain(email);
        expect(text.split(email).length - 1, `${email} appears once`).toBe(1);
      }
    } finally {
      await removeMembership(added.membershipId);
    }
  });

  it("returns an admin-only tool error to a normal member", async () => {
    const added = await addMemberToFixtureCompany("member");
    try {
      const response = await post(added.token, "tools/call", {
        name: "list_company_members",
        arguments: {},
      });
      const body = await readJson(response);

      expect(body.result?.isError).toBe(true);
      const text = body.result?.content?.[0]?.text ?? "";
      expect(text).toContain("403");
      expect(text.toLowerCase()).toContain("admin");
      expect(body.result?.structuredContent).toBeUndefined();
    } finally {
      await removeMembership(added.membershipId);
    }
  });

  it("never returns another company's members, even when orgId and userId arguments are supplied", async () => {
    const other = await createAuthFixture();
    const otherToken = await mintAccessToken(other);

    const otherResponse = await post(otherToken, "tools/call", {
      name: "list_company_members",
      arguments: {},
    });
    const otherBody = await readJson(otherResponse);
    const otherMembers = (otherBody.result?.structuredContent?.members ?? []) as Array<{
      userId?: string;
    }>;
    expect(otherMembers.some((member) => member.userId === other.userId)).toBe(true);

    const token = await mintAccessToken(fixture);
    const response = await post(token, "tools/call", {
      name: "list_company_members",
      arguments: { orgId: other.orgId, userId: other.userId },
    });
    const body = await readJson(response);
    const members = (body.result?.structuredContent?.members ?? []) as Array<{
      userId?: string;
      email?: string;
    }>;

    const text = body.result?.content?.[0]?.text ?? "";
    expect(members.some((member) => member.userId === other.userId)).toBe(false);
    expect(members.some((member) => member.email === other.email)).toBe(false);
    expect(text).not.toContain(other.userId);
    expect(text).not.toContain(other.email);
  });

  it("fails closed when the identity is missing", async () => {
    expect(memberAdminContext(undefined)).toEqual({
      ok: false,
      reason: "missing-identity",
    });
    expect(
      memberAdminContext({
        token: "t",
        clientId: "c",
        scopes: [],
        extra: { orgId: "org:A", userId: "user-A", role: "admin" },
      }),
    ).toEqual({ ok: false, reason: "missing-identity" });

    // The gate rejects a token with no company before it looks up a membership.
    const token = await mintAccessToken(fixture, { org_id: "" });
    const response = await post(token, "tools/call", {
      name: "list_company_members",
      arguments: {},
    });
    const body = await readJson(response);

    expect(response.status).toBe(403);
    expect(body.error?.message).toContain("does not identify a company");
  });

  it("denies a demoted admin on the next request with the same token", async () => {
    const token = await mintAccessToken(fixture);

    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("member", fixture.orgId, fixture.userId)
      .run();

    try {
      const response = await post(token, "tools/call", {
        name: "list_company_members",
        arguments: {},
      });
      const body = await readJson(response);

      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("403");
    } finally {
      await env.AUTH_DB.prepare(
        'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
      )
        .bind("admin", fixture.orgId, fixture.userId)
        .run();
    }
  });

  it("returns one entry per person when a member has duplicate membership rows", async () => {
    const added = await addMemberToFixtureCompany("member");
    const duplicateId = crypto.randomUUID();

    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(
        duplicateId,
        fixture.orgId,
        added.userId,
        "admin",
        new Date(Date.now() + 1_000).toISOString(),
      )
      .run();

    try {
      const token = await mintAccessToken(fixture);
      const response = await post(token, "tools/call", {
        name: "list_company_members",
        arguments: {},
      });
      const body = await readJson(response);
      const members = (body.result?.structuredContent?.members ?? []) as Array<{
        userId?: string;
        role?: string;
      }>;

      const matching = members.filter((member) => member.userId === added.userId);
      expect(matching).toHaveLength(1);
      expect(String(matching[0]?.role).split(",").sort()).toEqual(["admin", "member"]);

      const text = body.result?.content?.[0]?.text ?? "";
      expect(text.split(added.email).length - 1, "duplicate member appears once").toBe(1);
    } finally {
      await removeMembership(duplicateId);
      await removeMembership(added.membershipId);
    }
  });
});
