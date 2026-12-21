import { createMcpHandler } from "agents/mcp/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import {
  type SalesQuestion,
  type SalesQueryOptions,
  type SalesStore,
} from "../src/sales-store";
import { createServer, type SalesRunner } from "../src/server";
import type { SettingsCache } from "../src/settings-cache";
import type { TenantStore } from "../src/tenant-store";

const auth: AuthInfo = {
  token: "test-token",
  clientId: "test-client",
  scopes: ["mcp"],
  resource: new URL("https://example.com/mcp"),
  extra: { userId: "user-1", orgId: "org-1", role: "admin" },
};

const memberAuth: AuthInfo = {
  ...auth,
  extra: { userId: "user-1", orgId: "org-1", role: "member" },
};

const tenants: TenantStore = fakeTenants();

function fakeTenants(overrides: Partial<TenantStore> = {}): TenantStore {
  const base: TenantStore = {
    async listMemberships() {
      return [];
    },
    async listOrganizationMembers() {
      return [];
    },
    async findMemberships() {
      return [];
    },
    async firstOrganizationId() {
      return undefined;
    },
    async getOrganizationSettings() {
      return undefined;
    },
    async updateOrganizationSettings() {
      return undefined;
    },
    async ensurePersonalCompany() {
      return { ok: true, organizationId: "org-1" };
    },
  };

  return { ...base, ...overrides };
}

function fakeCache(overrides: Partial<SettingsCache> = {}): SettingsCache {
  const base: SettingsCache = {
    async get() {
      return undefined;
    },
    async set() {},
    async invalidate() {},
  };

  return { ...base, ...overrides };
}

function fakeSales(overrides: Partial<SalesStore> = {}): SalesStore {
  const base: SalesStore = {
    describeSchema: vi.fn(async () => ({
      tables: [{ table_name: "orders", column_name: "org_id" }],
      constraints: [{ constraint_name: "orders_pkey" }],
      indexes: [{ index_name: "orders_pkey" }],
      note: "structure only",
    })),
    answerBusinessQuestion: vi.fn(
      async (orgId: string, question: SalesQuestion, options: SalesQueryOptions) => ({
        question,
        rowCount: 1,
        rows: [{ orgId, options }],
      }),
    ),
    compareDesigns: vi.fn(async (orgId: string) => ({
      twoNf: { orderLines: 2, productOccurrences: 2 },
      threeNf: {
        registry: 2,
        orderItems: 1,
        quarantined: 1,
        normalizedQuantity: 1,
        quarantinedQuantity: 1,
      },
      notes: [`org:${orgId}`],
    })),
  };

  return { ...base, ...overrides };
}

function makeHandler(
  sales: SalesStore = fakeSales(),
  tenantStore: TenantStore = tenants,
  cache: SettingsCache = fakeCache(),
) {
  const runner: SalesRunner = {
    tenant: async (_scope, work) => work(sales),
    catalog: async (work) => work(sales),
  };
  const handler = createMcpHandler(
    (ctx) =>
      createServer({ auth: ctx.authInfo, tenants: tenantStore, cache, sales: runner }),
    { route: "/mcp" },
  );
  return { handler, sales };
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
    tools?: Array<{
      name?: string;
      inputSchema?: { properties?: Record<string, unknown> };
    }>;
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

async function post(
  handler: ReturnType<typeof createMcpHandler>,
  method: string,
  params: Record<string, unknown> = {},
  authInfo: AuthInfo | null = auth,
): Promise<JsonRpcBody> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (typeof params.name === "string") headers["Mcp-Name"] = params.name;

  const response = await handler.fetch(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: { ...params, _meta: meta() },
      }),
    }),
    { authInfo: authInfo ?? undefined },
  );

  return readJson(response);
}

describe("sales MCP handlers", () => {
  it("lists the sales tools and no organization or SQL arguments", async () => {
    const { handler } = makeHandler();
    const body = await post(handler, "tools/list");
    const tools = body.result?.tools ?? [];
    const names = tools.map((tool) => tool.name);

    expect(names).toEqual(
      expect.arrayContaining([
        "describe_schema",
        "answer_business_question",
        "compare_designs",
        "whoami",
        "list_company_members",
      ]),
    );

    for (const name of [
      "describe_schema",
      "answer_business_question",
      "compare_designs",
    ]) {
      const properties = Object.keys(
        tools.find((tool) => tool.name === name)?.inputSchema?.properties ?? {},
      );
      expect(properties).not.toContain("org_id");
      expect(properties).not.toContain("orgId");
      expect(properties).not.toContain("sql");
      expect(properties).not.toContain("table");
    }
  });

  it("answers with the authenticated organization and an explicit limit", async () => {
    const sales = fakeSales();
    const { handler } = makeHandler(sales);

    const body = await post(handler, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "monthly_revenue", limit: 5 },
    });

    expect(body.result?.isError).not.toBe(true);
    expect(sales.answerBusinessQuestion).toHaveBeenCalledWith(
      "org-1",
      "monthly_revenue",
      { limit: 5 },
    );
  });

  it("applies the default limit of 20", async () => {
    const sales = fakeSales();
    const { handler } = makeHandler(sales);

    await post(handler, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "top_products" },
    });

    expect(sales.answerBusinessQuestion).toHaveBeenCalledWith(
      "org-1",
      "top_products",
      { limit: 20 },
    );
  });

  it.each([
    { label: "an unknown question", args: { question: "raw_sql" } },
    { label: "a limit below one", args: { question: "monthly_revenue", limit: 0 } },
    { label: "a limit above one hundred", args: { question: "monthly_revenue", limit: 101 } },
  ])("rejects $label before any query", async ({ args }) => {
    const sales = fakeSales();
    const { handler } = makeHandler(sales);

    const body = await post(handler, "tools/call", {
      name: "answer_business_question",
      arguments: args,
    });

    expect(body.result?.isError === true || body.error !== undefined).toBe(true);
    expect(sales.answerBusinessQuestion).not.toHaveBeenCalled();
  });

  it("fails closed without verified auth context", async () => {
    const sales = fakeSales();
    const { handler } = makeHandler(sales);

    const body = await post(
      handler,
      "tools/call",
      {
        name: "answer_business_question",
        arguments: { question: "monthly_revenue" },
      },
      null,
    );

    expect(body.result?.isError).toBe(true);
    expect(sales.answerBusinessQuestion).not.toHaveBeenCalled();
  });

  it("returns schema metadata from describe_schema", async () => {
    const { handler } = makeHandler();
    const body = await post(handler, "tools/call", {
      name: "describe_schema",
      arguments: {},
    });

    expect(body.result?.isError).not.toBe(true);
    expect(body.result?.structuredContent).toMatchObject({
      note: "structure only",
    });
  });

  it("compares designs for the authenticated organization", async () => {
    const sales = fakeSales();
    const { handler } = makeHandler(sales);

    const body = await post(handler, "tools/call", {
      name: "compare_designs",
      arguments: {},
    });

    expect(sales.compareDesigns).toHaveBeenCalledWith("org-1");
    expect(body.result?.structuredContent).toMatchObject({
      twoNf: { orderLines: 2 },
    });
  });

  it("turns a database error into a recoverable tool error without leaking it", async () => {
    const sales = fakeSales({
      async answerBusinessQuestion() {
        throw new Error("database exploded");
      },
    });
    const { handler } = makeHandler(sales);

    const body = await post(handler, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "monthly_revenue" },
    });

    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("temporarily unavailable");
    expect(JSON.stringify(body)).not.toContain("database exploded");
  });

  describe("get_company_settings", () => {
    const settings = { currency: "PKR", timezone: "Asia/Karachi" };

    it("lets an authenticated member read their own company's settings", async () => {
      const getSettings = vi.fn(async () => settings);
      const { handler } = makeHandler(
        fakeSales(),
        fakeTenants({ getOrganizationSettings: getSettings }),
      );

      const body = await post(
        handler,
        "tools/call",
        { name: "get_company_settings", arguments: {} },
        memberAuth,
      );

      expect(body.result?.isError).not.toBe(true);
      expect(body.result?.structuredContent).toEqual(settings);
      expect(body.result?.content?.[0]?.text).toContain("PKR");
      expect(getSettings).toHaveBeenCalledWith("org-1");
    });

    it("declares no organization or user arguments", async () => {
      const { handler } = makeHandler();
      const body = await post(handler, "tools/list");
      const tool = (body.result?.tools ?? []).find(
        (entry) => entry.name === "get_company_settings",
      );

      expect(Object.keys(tool?.inputSchema?.properties ?? {})).toEqual([]);
    });

    it("ignores caller-supplied organization and user arguments", async () => {
      const getSettings = vi.fn(async () => settings);
      const { handler } = makeHandler(
        fakeSales(),
        fakeTenants({ getOrganizationSettings: getSettings }),
      );

      await post(
        handler,
        "tools/call",
        {
          name: "get_company_settings",
          arguments: { orgId: "org-2", userId: "user-2" },
        },
        memberAuth,
      );

      expect(getSettings).toHaveBeenCalledWith("org-1");
      expect(getSettings).not.toHaveBeenCalledWith("org-2");
    });

    it("fails closed without verified auth context", async () => {
      const getSettings = vi.fn(async () => settings);
      const { handler } = makeHandler(
        fakeSales(),
        fakeTenants({ getOrganizationSettings: getSettings }),
      );

      const body = await post(
        handler,
        "tools/call",
        { name: "get_company_settings", arguments: {} },
        null,
      );

      expect(body.result?.isError).toBe(true);
      expect(getSettings).not.toHaveBeenCalled();
    });

    it("reports missing settings safely", async () => {
      const { handler } = makeHandler(
        fakeSales(),
        fakeTenants({ getOrganizationSettings: async () => undefined }),
      );

      const body = await post(
        handler,
        "tools/call",
        { name: "get_company_settings", arguments: {} },
        memberAuth,
      );

      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("No company settings were found");
    });

    it("turns a store error into a recoverable tool error without leaking it", async () => {
      const { handler } = makeHandler(
        fakeSales(),
        fakeTenants({
          getOrganizationSettings: async () => {
            throw new Error("database exploded");
          },
        }),
      );

      const body = await post(
        handler,
        "tools/call",
        { name: "get_company_settings", arguments: {} },
        memberAuth,
      );

      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("temporarily unavailable");
      expect(JSON.stringify(body)).not.toContain("database exploded");
    });
  });

});
