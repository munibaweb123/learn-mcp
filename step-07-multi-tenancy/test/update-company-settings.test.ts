/**
 * `update_company_settings` handler tests (Node unit project).
 *
 * D1 and KV are the in-memory mocks from `test/helpers/fake-bindings.ts`, so
 * these prove authorization, validation, key scoping and failure handling.
 * They are not live integration tests: nothing here reaches Cloudflare, D1 or
 * KV at run time.
 */
import { createMcpHandler } from "agents/mcp/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { SalesStore } from "../src/sales-store";
import { createServer, type SalesRunner } from "../src/server";
import { createSettingsCache } from "../src/settings-cache";
import { createTenantStore } from "../src/tenant-store";
import {
  createFakeD1,
  createFakeKV,
  type OrganizationRow,
  type RecordedStatement,
} from "./helpers/fake-bindings";

const ORG_A = "org-A";
const ORG_B = "org-B";
const START: OrganizationRow = { currency: "PKR", timezone: "Asia/Karachi" };

function authFor(orgId = ORG_A, role = "admin", userId = "user-1"): AuthInfo {
  return {
    token: "test-token",
    clientId: "test-client",
    scopes: ["mcp"],
    resource: new URL("https://example.com/mcp"),
    extra: { userId, orgId, role },
  };
}

function fakeSalesRunner(): SalesRunner {
  const sales = {} as SalesStore;
  return {
    tenant: async (_scope, work) => work(sales),
    catalog: async (work) => work(sales),
  };
}

type SetupOptions = {
  organizations?: Map<string, OrganizationRow>;
  failD1?: boolean;
  failKvDelete?: boolean;
  initialKv?: Record<string, string>;
};

function setup(options: SetupOptions = {}) {
  const organizations =
    options.organizations ??
    new Map<string, OrganizationRow>([
      [ORG_A, { ...START }],
      [ORG_B, { ...START }],
    ]);
  const d1 = createFakeD1({ organizations, failUpdates: options.failD1 });
  const kv = createFakeKV({
    initial: options.initialKv,
    failDeletes: options.failKvDelete,
  });

  const handler = createMcpHandler(
    (ctx) =>
      createServer({
        auth: ctx.authInfo,
        tenants: createTenantStore(d1.database),
        cache: createSettingsCache(kv.namespace),
        sales: fakeSalesRunner(),
      }),
    { route: "/mcp" },
  );

  return { handler, organizations, statements: d1.statements, kv };
}

function meta() {
  return {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}

type JsonRpcBody = {
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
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

async function call(
  handler: ReturnType<typeof createMcpHandler>,
  args: Record<string, unknown>,
  authInfo: AuthInfo | null = authFor(),
): Promise<JsonRpcBody> {
  const response = await handler.fetch(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "update_company_settings",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "update_company_settings",
          arguments: args,
          _meta: meta(),
        },
      }),
    }),
    { authInfo: authInfo ?? undefined },
  );

  return readJson(response);
}

function updates(statements: RecordedStatement[]): RecordedStatement[] {
  return statements.filter((statement) => /^\s*UPDATE\s+"organization"/i.test(statement.sql));
}

function text(body: JsonRpcBody): string {
  return body.result?.content?.[0]?.text ?? "";
}

function rejected(body: JsonRpcBody): boolean {
  return body.result?.isError === true || body.error !== undefined;
}

describe("update_company_settings authorization", () => {
  it("lets an admin update settings", async () => {
    const app = setup();

    const body = await call(app.handler, { currency: "USD" }, authFor(ORG_A, "admin"));

    expect(body.result?.isError).not.toBe(true);
    expect(body.result?.structuredContent).toEqual({
      currency: "USD",
      timezone: "Asia/Karachi",
    });
    expect(app.kv.deletes).toEqual([`org:${ORG_A}:settings`]);
  });

  it("lets an owner update settings", async () => {
    const app = setup();

    const body = await call(app.handler, { timezone: "America/New_York" }, authFor(ORG_A, "owner"));

    expect(body.result?.isError).not.toBe(true);
    expect(body.result?.structuredContent).toEqual({
      currency: "PKR",
      timezone: "America/New_York",
    });
    expect(updates(app.statements)).toHaveLength(1);
  });

  it("rejects a member with a 403-style error and writes nothing", async () => {
    const app = setup();

    const body = await call(app.handler, { currency: "USD" }, authFor(ORG_A, "member"));

    expect(body.result?.isError).toBe(true);
    expect(text(body)).toContain("403");
    expect(updates(app.statements)).toHaveLength(0);
    expect(app.kv.deletes).toHaveLength(0);
  });

  it("rejects an unsupported role", async () => {
    const app = setup();

    const body = await call(app.handler, { currency: "USD" }, authFor(ORG_A, "superuser"));

    expect(body.result?.isError).toBe(true);
    expect(updates(app.statements)).toHaveLength(0);
  });

  it("fails closed without authentication context", async () => {
    const app = setup();

    const body = await call(app.handler, { currency: "USD" }, null);

    expect(body.result?.isError).toBe(true);
    expect(text(body)).toContain("no verified user and company context");
    expect(updates(app.statements)).toHaveLength(0);
    expect(app.kv.deletes).toHaveLength(0);
  });
});

describe("update_company_settings validation", () => {
  it.each([
    ["currency", { currency: "pkr" }],
    ["timezone", { timezone: "Mars/Olympus" }],
  ])("rejects an invalid %s before the store is called", async (_label, args) => {
    const app = setup();

    const body = await call(app.handler, args);

    expect(rejected(body)).toBe(true);
    expect(updates(app.statements)).toHaveLength(0);
    expect(app.kv.deletes).toHaveLength(0);
  });

  it("rejects an empty update", async () => {
    const app = setup();

    const body = await call(app.handler, {});

    expect(body.result?.isError).toBe(true);
    expect(text(body)).toContain("at least one setting");
    expect(updates(app.statements)).toHaveLength(0);
  });

  it("cannot be redirected with caller-supplied orgId or userId", async () => {
    const app = setup();
    const before = { ...app.organizations.get(ORG_B)! };

    const body = await call(app.handler, {
      currency: "USD",
      orgId: ORG_B,
      userId: "user-2",
    });

    expect(rejected(body)).toBe(true);
    expect(updates(app.statements)).toHaveLength(0);
    expect(app.organizations.get(ORG_B)).toEqual(before);
    expect(app.kv.deletes).toHaveLength(0);
  });
});

describe("update_company_settings tenant scoping", () => {
  it("updates only the D1 organization of the verified tenant", async () => {
    const app = setup();
    const otherBefore = { ...app.organizations.get(ORG_B)! };

    await call(app.handler, { currency: "USD", timezone: "America/New_York" }, authFor(ORG_A));

    expect(app.organizations.get(ORG_A)).toEqual({
      currency: "USD",
      timezone: "America/New_York",
    });
    expect(app.organizations.get(ORG_B)).toEqual(otherBefore);
    for (const update of updates(app.statements)) {
      expect(update.params[update.params.length - 1]).toBe(ORG_A);
    }
  });

  it("invalidates only the verified tenant's cache key", async () => {
    const app = setup({
      initialKv: {
        [`org:${ORG_A}:settings`]: JSON.stringify(START),
        [`org:${ORG_B}:settings`]: JSON.stringify(START),
      },
    });

    await call(app.handler, { currency: "USD" }, authFor(ORG_A));

    expect(app.kv.deletes).toEqual([`org:${ORG_A}:settings`]);
  });

  it("leaves the other tenant's cache entry untouched", async () => {
    const app = setup({
      initialKv: {
        [`org:${ORG_A}:settings`]: JSON.stringify(START),
        [`org:${ORG_B}:settings`]: JSON.stringify(START),
      },
    });

    await call(app.handler, { currency: "USD" }, authFor(ORG_A));

    expect(app.kv.values.has(`org:${ORG_B}:settings`)).toBe(true);
    // Never a global key, even on failure paths.
    expect([...app.kv.values.keys(), ...app.kv.deletes].every((key) => key.startsWith("org:"))).toBe(
      true,
    );
  });
});

describe("update_company_settings failures", () => {
  it("returns a recoverable database error and does not touch the cache", async () => {
    const app = setup({ failD1: true });
    const before = { ...app.organizations.get(ORG_A)! };

    const body = await call(app.handler, { currency: "USD" });

    expect(body.result?.isError).toBe(true);
    expect(text(body)).toContain("temporarily unavailable");
    expect(text(body)).toContain("Nothing was changed");
    expect(app.organizations.get(ORG_A)).toEqual(before);
    expect(app.kv.deletes).toHaveLength(0);
  });

  it("reports saved values plus a warning when cache invalidation fails", async () => {
    const app = setup({ failKvDelete: true });

    const body = await call(app.handler, { currency: "USD" });

    expect(body.result?.isError).not.toBe(true);
    expect(body.result?.structuredContent).toEqual({
      currency: "USD",
      timezone: "Asia/Karachi",
    });
    expect(text(body)).toContain("Saved company settings");
    expect(text(body)).toContain("Warning");
    expect(text(body)).toContain("stale");
    expect(app.organizations.get(ORG_A)).toEqual({
      currency: "USD",
      timezone: "Asia/Karachi",
    });
  });
});
