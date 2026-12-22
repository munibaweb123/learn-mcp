/**
 * Integration tests: per-request tenant-aware routing on /mcp.
 *
 * The real Worker, Better Auth and local D1 run; the registry selects the
 * shared or an enterprise Hyperdrive binding. These tests prove routing
 * decisions and request isolation, not PostgreSQL RLS.
 */
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { readTenantContext } from "../src/tenant";
import { createAuthFixture, mintAccessToken, type AuthFixture } from "./helpers/auth-fixtures";

const ENDPOINT = "https://example.com/mcp";
let userA: AuthFixture;
let userB: AuthFixture;

beforeAll(async () => {
  userA = await createAuthFixture();
  userB = await createAuthFixture();
});

function meta() {
  return {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}

function post(
  token: string | undefined,
  method = "tools/list",
  params: Record<string, unknown> = {},
): Promise<Response> {
  return exports.default.fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: meta() },
    }),
  });
}

async function whoami(token: string): Promise<Record<string, unknown>> {
  const response = await post(token, "tools/call", { name: "whoami", arguments: {} });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result?: { structuredContent?: Record<string, unknown> };
  };
  return body.result?.structuredContent ?? {};
}

describe("readTenantContext", () => {
  const trusted = {
    orgId: "org-1",
    userId: "user-1",
    role: "member",
    tier: "shared",
    membershipId: "member-1",
    roleSnapshot: "member",
  };

  it("accepts a valid server-produced context", () => {
    expect(readTenantContext(trusted)).toEqual(trusted);
  });

  it("rejects missing or malformed contexts", () => {
    expect(readTenantContext(undefined)).toBeUndefined();
    expect(readTenantContext({})).toBeUndefined();
    expect(readTenantContext({ ...trusted, orgId: "bad id!" })).toBeUndefined();
    expect(readTenantContext({ ...trusted, userId: "" })).toBeUndefined();
    expect(readTenantContext({ ...trusted, role: "Admin" })).toBeUndefined();
    expect(readTenantContext({ ...trusted, role: "member,admin" })).toBeUndefined();
    expect(readTenantContext({ ...trusted, tier: "pool" })).toBeUndefined();
    expect(readTenantContext({ ...trusted, membershipId: "" })).toBeUndefined();
    expect(readTenantContext({ ...trusted, roleSnapshot: "admin" })).toBeUndefined();
    expect(
      readTenantContext({ ...trusted, role: "admin", roleSnapshot: "admin,superuser" }),
    ).toBeUndefined();
  });

  it("ignores extra client metadata", () => {
    expect(
      readTenantContext({ ...trusted, clientOrgId: "evil", requestedTier: "enterprise" }),
    ).toEqual(trusted);
  });
});

describe("per-request tenant routing", () => {
  it("serves each shared organization with its own trusted organization ID", async () => {
    expect(await whoami(await mintAccessToken(userA))).toMatchObject({
      orgId: userA.orgId,
      userId: userA.userId,
    });
    expect(await whoami(await mintAccessToken(userB))).toMatchObject({
      orgId: userB.orgId,
      userId: userB.userId,
    });
  });

  it("keeps concurrent requests from exchanging organizations", async () => {
    const [a, b] = await Promise.all([
      whoami(await mintAccessToken(userA)),
      whoami(await mintAccessToken(userB)),
    ]);

    expect(a.orgId).toBe(userA.orgId);
    expect(a.userId).toBe(userA.userId);
    expect(b.orgId).toBe(userB.orgId);
    expect(b.userId).toBe(userB.userId);
    expect(a.orgId).not.toBe(b.orgId);
  });

  it("never falls back to shared for an enterprise tenant", async () => {
    await env.AUTH_DB.prepare(
      'UPDATE "tenants" SET "tier" = ?, "database_binding" = ? WHERE "org_id" = ?',
    )
      .bind("enterprise", "HYPERDRIVE_ENT_1", userA.orgId)
      .run();

    try {
      const response = await post(await mintAccessToken(userA));

      if (env.HYPERDRIVE_ENT_1?.connectionString) {
        // This environment declares the slot, so the request is routed to it.
        // tools/list makes no database query, so no connection is opened.
        expect(response.status).toBe(200);
      } else {
        // No slot: the gate must refuse before the handler, never use shared.
        // The SDK would turn a factory rejection into its own 500, so the gate
        // maps the routing refusal to 503.
        expect(response.status).toBe(503);
        const body = await response.text();
        expect(body).toContain('"code":-32000');
        expect(body).not.toContain(userA.orgId);
        expect(body).not.toContain("HYPERDRIVE");
        expect(body).not.toContain("postgres");
      }
    } finally {
      await env.AUTH_DB.prepare(
        'UPDATE "tenants" SET "tier" = ?, "database_binding" = ? WHERE "org_id" = ?',
      )
        .bind("shared", "HYPERDRIVE", userA.orgId)
        .run();
    }
  });

  it("fails closed when the registry read fails", async () => {
    const original = env.AUTH_DB.prepare.bind(env.AUTH_DB);
    const spy = vi.spyOn(env.AUTH_DB, "prepare").mockImplementation(((sql: string) => {
      if (/FROM "tenants"/i.test(sql)) throw new Error("LEAK-MARKER-registry");
      return original(sql);
    }) as typeof env.AUTH_DB.prepare);

    try {
      const response = await post(await mintAccessToken(userA));
      expect(response.status).toBe(503);
      const body = await response.text();
      expect(body).toContain('"code":-32000');
      expect(body).not.toContain("LEAK-MARKER-registry");
      expect(body).not.toContain(userA.orgId);
    } finally {
      spy.mockRestore();
    }
  });
});
