import { createMcpHandler } from "agents/mcp/server";
import { createSalesStore } from "../../src/sales-store";
import { createServer } from "../../src/server";
import { setFreeze } from "./freeze";
﻿import { env, exports } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { createAuthFixture, mintAccessToken, type AuthFixture } from "../helpers/auth-fixtures";
import { tenantEnvelope, tenantObjectName, tenantKey } from "../../src/tenant";
import { requireEligible } from "../../src/company-selection";
import { getTenantRecord } from "../../src/tenant-registry";
import { selectTenantConnection } from "../../src/tenant-router";
import { createSettingsCache } from "../../src/settings-cache";
import { createTenantStore } from "../../src/tenant-store";

const db = env.AUTH_DB;
let a: AuthFixture, b: AuthFixture;
beforeAll(async () => {
  a = await createAuthFixture();
  b = await createAuthFixture();
  await db.prepare("UPDATE tenants SET tier='enterprise', database_binding='HYPERDRIVE_ENT_1' WHERE org_id=?").bind(b.orgId).run();
});

async function request(token: string, method: string, params: Record<string, unknown>,
  send: (req: Request) => Promise<Response> = req => exports.default.fetch(req)) {
  const response = await send(new Request("https://example.com/mcp", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json",
      accept: "application/json, text/event-stream", "Mcp-Method": method,
      "MCP-Protocol-Version": "2026-07-28",
      ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    } } }),
  }));
  const text = await response.text();
  const data = text.split(/\r?\n/).find(line => line.startsWith("data:"));
  return { status: response.status, body: JSON.parse(data?.slice(5) ?? text) };
}

it("routes real memberships to distinct simulated bindings and scopes KV and object names", async () => {
  const x = await requireEligible(db, a.userId, a.orgId);
  const y = await requireEligible(db, b.userId, b.orgId);
  const bindings = { HYPERDRIVE: { connectionString: "shared" }, HYPERDRIVE_ENT_1: { connectionString: "dedicated" } };
  const shared = await getTenantRecord(db, a.orgId);
  const dedicated = await getTenantRecord(db, b.orgId);
  expect(selectTenantConnection({ context: x, record: shared, env: bindings }).connectionString).toBe("shared");
  expect(selectTenantConnection({ context: y, record: dedicated, env: bindings }).connectionString).toBe("dedicated");
  expect(() => selectTenantConnection({ context: x, record: dedicated, env: bindings })).toThrow();
  expect(tenantObjectName(x)).toBe("org:" + a.orgId + ":user:" + a.userId);
  expect(tenantObjectName({ ...y, userId: x.userId })).not.toBe(tenantObjectName(x));
  expect(tenantEnvelope(x, "req-1")).toEqual({ orgId: a.orgId, userId: a.userId, requestId: "req-1" });
  expect(() => tenantEnvelope(x, "")).toThrow();
  expect(() => tenantObjectName({ ...x, userId: "x:y" })).toThrow();
  expect(() => tenantKey(x, tenantKey(y, "settings"))).toThrow();
  const cache = createSettingsCache(env.TENANT_CACHE);
  const value = { currency: "EUR", timezone: "UTC", fiscalYearStart: "01-01", salesThreshold: "1.00" };
  await cache.set(y, value);
  expect(await cache.get(x)).toBeUndefined();
  await cache.invalidate(x);
  expect(await cache.get(y)).toEqual(value);
});

it("refuses foreign references and company selection and rechecks a removed member's token", async () => {
  const token = await mintAccessToken(a);
  const call = (name: string, args = {}) => request(token, "tools/call", { name, arguments: args });
  await expect(requireEligible(db, a.userId, b.orgId)).rejects.toThrow();
  const store = createTenantStore(db);
  const [foreign] = await store.listOrganizationMembers(b.orgId);
  expect(await store.findMemberRows(a.orgId, foreign.membershipRef)).toEqual([]);
  const denied = await call("remove_member", { membershipRef: foreign.membershipRef });
  expect(denied.body.result.isError).toBe(true);
  expect(await store.listOrganizationMembers(b.orgId)).toEqual([foreign]);
  await db.prepare("INSERT INTO member(id,organizationId,userId,role,createdAt) VALUES ('local-ref',?,?,'member','2026-01-01T00:00:00.000Z')")
    .bind(a.orgId, b.userId).run();
  const members = (await call("list_company_members")).body.result.structuredContent.members;
  const local = members.find((m: { userId: string }) => m.userId === b.userId);
  expect(local.membershipRef).toBe("local-ref");
  const guestToken = await mintAccessToken(b, { org_id: a.orgId });
  const probe = () => request(guestToken, "tools/call", { name: "whoami", arguments: {} });
  expect((await probe()).body.result.structuredContent.orgId).toBe(a.orgId);
  expect((await call("remove_member", { membershipRef: local.membershipRef })).body.result.structuredContent.removed.userId).toBe(b.userId);
  expect((await probe()).status).toBe(403);
  expect(await store.listOrganizationMembers(b.orgId)).toEqual([foreign]);
});

it("exposes no order lookup, resource, note or prompt handlers", async () => {
  const token = await mintAccessToken(a);
  const tools = (await request(token, "tools/list", {})).body.result.tools;
  expect(tools).toHaveLength(10);
  for (const tool of tools) {
    for (const key of ["orgId", "userId", "org_id", "user_id"]) {
      expect(tool.inputSchema.properties).not.toHaveProperty(key);
    }
  }
  for (const [method, params] of [
    ["resources/read", { uri: "note://" + b.orgId + "/1" }],
    ["resources/read", { uri: "sales://" + b.orgId + "/orders/1" }],
    ["prompts/get", { name: "orders", arguments: { orgId: b.orgId } }],
    ["tools/call", { name: "get_order", arguments: { orderId: "ORD-B" } }],
  ] as const) {
    const { body } = await request(token, method, params);
    expect(body.error || body.result?.isError).toBeTruthy();
    expect(body.result?.structuredContent).toBeUndefined();
  }
});

it("keeps sales reads scoped during the freeze with a simulated SQL client", async () => {
  await setFreeze(true);
  try {
    const ctx = await requireEligible(db, a.userId, a.orgId);
    const sales = createSalesStore({
      async query(_sql, values) {
        if (values) expect(values[0]).toBe(a.orgId);
        return { rows: [{ revenue: 10 }] };
      },
    });
    const handler = createMcpHandler(() => createServer({
      auth: { token: "fixture", clientId: "test", scopes: ["mcp"], extra: ctx },
      tenants: createTenantStore(db),
      cache: createSettingsCache(env.TENANT_CACHE),
      settings: { async get() { throw Error(); }, async update() { throw Error(); } },
      sales: { tenant: (_, work) => work(sales), catalog: work => work(sales) },
    }), { route: "/mcp" });
    const response = await request("fixture", "tools/call", {
      name: "answer_business_question",
      arguments: { question: "monthly_revenue", orgId: b.orgId, orderId: "ORD-B" },
    }, req => handler.fetch(req, {}));
    expect(response.body.result.structuredContent.rows).toEqual([{ revenue: 10 }]);
    const forged = { orgId: b.orgId, userId: b.userId };
    for (const name of ["describe_schema", "compare_designs", "whoami",
      "list_company_members", "list_my_companies", "get_company_settings",
      "update_company_settings", "invite_member", "remove_member"]) {
      const { body } = await request("fixture", "tools/call", {
        name, arguments: { ...forged, email: "invalid@example.test", currency: "EUR" },
      }, req => handler.fetch(req, {}));
      if (["update_company_settings", "invite_member", "remove_member", "get_company_settings"].includes(name)) {
        expect(body.error || body.result?.isError, name).toBeTruthy();
      } else {
        expect(body.result.structuredContent, name).toBeDefined();
        expect(JSON.stringify(body.result.structuredContent)).not.toContain(b.orgId);
      }
    }
  } finally {
    await setFreeze(false);
  }
});
