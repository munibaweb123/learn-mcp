/**
 * Integration tests: /mcp builds one trusted tenant context per request.
 *
 * The real Worker, Better Auth and local D1 are used; tokens are minted with the
 * project's own signing key. Each test changes exactly one registry or
 * membership fact and restores it afterwards.
 */
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createAuthFixture, mintAccessToken, type AuthFixture } from "./helpers/auth-fixtures";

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

function post(token: string): Promise<Response> {
  return exports.default.fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/list",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: meta() },
    }),
  });
}

async function readJson(response: Response): Promise<{ error?: { message?: string } }> {
  return (await response.json()) as { error?: { message?: string } };
}

const now = () => Math.floor(Date.now() / 1000);

describe("trusted tenant context", () => {
  it("serves a user who belongs to two companies, one per verified token", async () => {
    const secondOrgId = `second-${crypto.randomUUID()}`;
    const memberId = crypto.randomUUID();

    await env.AUTH_DB.prepare(
      'INSERT INTO "organization" ("id","name","slug","createdAt") VALUES (?,?,?,?)',
    )
      .bind(secondOrgId, "Second company", secondOrgId, new Date().toISOString())
      .run();
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id","organizationId","userId","role","createdAt") VALUES (?,?,?,?,?)',
    )
      .bind(memberId, secondOrgId, fixture.userId, "member", new Date().toISOString())
      .run();
    await env.AUTH_DB.prepare(
      `INSERT INTO "tenants" ("org_id","tier","database_binding","status","created_at","updated_at")
       VALUES (?, 'shared', 'HYPERDRIVE', 'active', ?, ?)`,
    )
      .bind(secondOrgId, now(), now())
      .run();

    try {
      // Policy B: the organization comes from each token, never from a request.
      expect((await post(await mintAccessToken(fixture))).status).toBe(200);
      expect(
        (await post(await mintAccessToken(fixture, { org_id: secondOrgId }))).status,
      ).toBe(200);
    } finally {
      await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "id" = ?').bind(memberId).run();
      await env.AUTH_DB.prepare('DELETE FROM "tenants" WHERE "org_id" = ?').bind(secondOrgId).run();
      await env.AUTH_DB.prepare('DELETE FROM "organization" WHERE "id" = ?').bind(secondOrgId).run();
    }
  });

  it("refuses a removed membership on the next request", async () => {
    const row = await env.AUTH_DB.prepare(
      'SELECT "id","role","createdAt" FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(fixture.orgId, fixture.userId)
      .first<{ id: string; role: string; createdAt: string }>();

    await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "id" = ?').bind(row?.id).run();
    try {
      const response = await post(await mintAccessToken(fixture));
      expect(response.status).toBe(403);
      expect((await readJson(response)).error?.message).toContain("not a member");
    } finally {
      await env.AUTH_DB.prepare(
        'INSERT INTO "member" ("id","organizationId","userId","role","createdAt") VALUES (?,?,?,?,?)',
      )
        .bind(row?.id, fixture.orgId, fixture.userId, row?.role, row?.createdAt)
        .run();
    }
  });

  it("refuses a mixed-case or unsupported role instead of normalizing it", async () => {
    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("Admin", fixture.orgId, fixture.userId)
      .run();

    try {
      const response = await post(await mintAccessToken(fixture));
      expect(response.status).toBe(403);
      expect((await readJson(response)).error?.message).toContain("role");
    } finally {
      await env.AUTH_DB.prepare(
        'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
      )
        .bind("admin", fixture.orgId, fixture.userId)
        .run();
    }
  });

  it("refuses an inactive tenant", async () => {
    await env.AUTH_DB.prepare('UPDATE "tenants" SET "status" = ? WHERE "org_id" = ?')
      .bind("suspended", fixture.orgId)
      .run();

    try {
      const response = await post(await mintAccessToken(fixture));
      expect(response.status).toBe(403);
      expect((await readJson(response)).error?.message).toContain("not active");
    } finally {
      await env.AUTH_DB.prepare('UPDATE "tenants" SET "status" = ? WHERE "org_id" = ?')
        .bind("active", fixture.orgId)
        .run();
    }
  });

  it("refuses a company with no registry row", async () => {
    await env.AUTH_DB.prepare('DELETE FROM "tenants" WHERE "org_id" = ?')
      .bind(fixture.orgId)
      .run();

    try {
      const response = await post(await mintAccessToken(fixture));
      expect(response.status).toBe(403);
      expect((await readJson(response)).error?.message).toContain("not registered");
    } finally {
      await env.AUTH_DB.prepare(
        `INSERT INTO "tenants" ("org_id","tier","database_binding","status","created_at","updated_at")
         VALUES (?, 'shared', 'HYPERDRIVE', 'active', ?, ?)`,
      )
        .bind(fixture.orgId, now(), now())
        .run();
    }
  });
});

describe("protected-path failure handling", () => {
  it("returns a generic 503 when tenant resolution's D1 read fails", async () => {
    const leakMarker = "LEAK-MARKER-member-query";
    const original = env.AUTH_DB.prepare.bind(env.AUTH_DB);
    const spy = vi
      .spyOn(env.AUTH_DB, "prepare")
      .mockImplementation(((sql: string) => {
        if (/FROM "member"/i.test(sql)) throw new Error(leakMarker);
        return original(sql);
      }) as typeof env.AUTH_DB.prepare);

    try {
      const response = await post(await mintAccessToken(fixture));

      expect(response.status).toBe(503);
      const body = await response.text();
      expect(body).toContain('"jsonrpc":"2.0"');
      expect(body).toContain('"code":-32000');
      expect(body).not.toContain(leakMarker);
      expect(body).not.toContain("d1");
      expect(body).not.toContain(fixture.orgId);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not resolve the tenant when authentication fails", async () => {
    const spy = vi.spyOn(env.AUTH_DB, "prepare");

    try {
      const response = await post("definitely-not-a-token");

      expect(response.status).toBe(401);
      const tenantQueries = spy.mock.calls.filter(([sql]) =>
        /FROM "member"|FROM "tenants"/i.test(String(sql)),
      );
      expect(tenantQueries).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });
});
