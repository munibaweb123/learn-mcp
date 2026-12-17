import { createMcpHandler } from "agents/mcp/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import {
  SeedConflictError,
  type SalesQuestion,
  type SalesQueryOptions,
  type SalesStore,
} from "../src/sales-store";
import { createServer } from "../src/server";
import type { TenantStore } from "../src/tenant-store";

const auth: AuthInfo = {
  token: "test-token",
  clientId: "test-client",
  scopes: ["mcp"],
  resource: new URL("https://example.com/mcp"),
  extra: { userId: "user-1", orgId: "org-1", role: "admin" },
};

const tenants: TenantStore = {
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
  async ensurePersonalCompany() {
    return { ok: true, organizationId: "org-1" };
  },
};

function seedSummary(overrides: Record<string, number | string> = {}) {
  return {
    flatSales: 242,
    salesLines: 242,
    salesLineProducts: 244,
    twoNfOrderHeaders: 242,
    twoNfOrderLines: 242,
    twoNfLineProducts: 244,
    twoNfProductCatalog: 5,
    customers: 4,
    categories: 5,
    products: 5,
    orders: 242,
    orderItems: 240,
    unallocated: 2,
    registry: 242,
    itemQuantity: 480,
    itemRevenue: "1000.00",
    customerEmails: 4,
    productKeys: 5,
    orderIds: 242,
    ...overrides,
  };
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
    seedDemoSales: vi.fn(async (orgId: string, options: { confirm: boolean }) => ({
      sourceOrgId: "demo-company",
      targetOrgId: orgId,
      dryRun: !options.confirm,
      alreadySeeded: false,
      conflict: false,
      target: seedSummary(),
      demo: seedSummary(),
    })),
  };

  return { ...base, ...overrides };
}

function makeHandler(sales: SalesStore = fakeSales()) {
  const handler = createMcpHandler(
    (ctx) => createServer({ auth: ctx.authInfo, tenants, sales }),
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
        "seed_demo_sales",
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

    const seedProperties = Object.keys(
      tools.find((tool) => tool.name === "seed_demo_sales")?.inputSchema?.properties ?? {},
    );
    expect(seedProperties).toEqual(["confirm"]);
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

  it("previews the seed by default for the authenticated admin company", async () => {
    const sales = fakeSales();
    const { handler } = makeHandler(sales);

    const body = await post(handler, "tools/call", {
      name: "seed_demo_sales",
      arguments: {},
    });

    expect(body.result?.isError).not.toBe(true);
    expect(sales.seedDemoSales).toHaveBeenCalledWith("org-1", { confirm: false });
  });

  it("confirms the seed only when explicitly asked", async () => {
    const sales = fakeSales();
    const { handler } = makeHandler(sales);

    await post(handler, "tools/call", {
      name: "seed_demo_sales",
      arguments: { confirm: true },
    });

    expect(sales.seedDemoSales).toHaveBeenCalledWith("org-1", { confirm: true });
  });

  it("refuses the seed for a non-admin member", async () => {
    const sales = fakeSales();
    const { handler } = makeHandler(sales);
    const memberAuth: AuthInfo = {
      ...auth,
      extra: { ...auth.extra, role: "member" },
    };

    const body = await post(
      handler,
      "tools/call",
      { name: "seed_demo_sales", arguments: {} },
      memberAuth,
    );

    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("403");
    expect(sales.seedDemoSales).not.toHaveBeenCalled();
  });

  it("refuses the seed without verified auth context", async () => {
    const sales = fakeSales();
    const { handler } = makeHandler(sales);

    const body = await post(
      handler,
      "tools/call",
      { name: "seed_demo_sales", arguments: {} },
      null,
    );

    expect(body.result?.isError).toBe(true);
    expect(sales.seedDemoSales).not.toHaveBeenCalled();
  });

  it("reports a seed conflict without overwriting", async () => {
    const sales = fakeSales({
      async seedDemoSales() {
        throw new SeedConflictError(
          "This company already has sales data that differs from the demo seed. Nothing was overwritten.",
        );
      },
    });
    const { handler } = makeHandler(sales);

    const body = await post(handler, "tools/call", {
      name: "seed_demo_sales",
      arguments: { confirm: true },
    });

    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("differs");
    expect(body.result?.content?.[0]?.text).not.toContain("temporarily unavailable");
  });

  it("turns an unexpected seed error into a recoverable tool error", async () => {
    const sales = fakeSales({
      async seedDemoSales() {
        throw new Error("connection detail");
      },
    });
    const { handler } = makeHandler(sales);

    const body = await post(handler, "tools/call", {
      name: "seed_demo_sales",
      arguments: { confirm: true },
    });

    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("temporarily unavailable");
    expect(JSON.stringify(body)).not.toContain("connection detail");
  });
});
