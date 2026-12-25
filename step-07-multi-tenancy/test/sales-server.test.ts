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
import type {
  CompanyMembership,
  MemberRemovalTarget,
  TenantStore,
} from "../src/tenant-store";

const auth: AuthInfo = {
  token: "test-token",
  clientId: "test-client",
  scopes: ["mcp"],
  resource: new URL("https://example.com/mcp"),
  extra: {
    userId: "user-1",
    orgId: "org-1",
    role: "admin",
    membershipId: "member-1",
    roleSnapshot: "admin",
  },
};

const memberAuth: AuthInfo = {
  ...auth,
  extra: {
    userId: "user-1",
    orgId: "org-1",
    role: "member",
    membershipId: "member-1",
    roleSnapshot: "member",
  },
};

const tenants: TenantStore = fakeTenants();

function fakeTenants(overrides: Partial<TenantStore> = {}): TenantStore {
  const base: TenantStore = {
    async listMemberships() {
      return [];
    },
    async listCompanies() {
      return [];
    },
    async listOrganizationMembers() {
      return [];
    },
    async findMemberRows() {
      return [];
    },
    async removeMember() {
      return false;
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
      createServer({ auth: ctx.authInfo, tenants: tenantStore, cache, sales: runner,
        settings: {
          async get(id) {
            const row = await tenantStore.getOrganizationSettings(id);
            return row && { fiscalYearStart: "01-01", salesThreshold: "0.00", ...row };
          },
          async update() { throw new Error("Unexpected update"); },
        },
      }),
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

  it("keeps the summary text and adds the answer as JSON", async () => {
    const sales = fakeSales();
    const { handler } = makeHandler(sales);

    const body = await post(handler, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "monthly_revenue", limit: 5 },
    });

    const content = body.result?.content ?? [];
    expect(content).toHaveLength(2);
    expect(content[0]?.text).toBe("Monthly revenue returned 1 row(s) for your company.");

    const json = content[1]?.text ?? "";
    expect(() => JSON.parse(json)).not.toThrow();
    expect(JSON.parse(json)).toEqual(body.result?.structuredContent);
    expect(body.result?.structuredContent).toEqual({
      question: "monthly_revenue",
      rowCount: 1,
      rows: [{ orgId: "org-1", options: { limit: 5 } }],
    });
  });

  it("serializes an empty answer without inventing rows", async () => {
    const sales = fakeSales({
      async answerBusinessQuestion(_orgId, question) {
        return { question, rowCount: 0, rows: [] };
      },
    });
    const { handler } = makeHandler(sales);

    const body = await post(handler, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "monthly_revenue" },
    });

    expect(body.result?.structuredContent).toEqual({
      question: "monthly_revenue",
      rowCount: 0,
      rows: [],
    });
    expect(JSON.parse(body.result?.content?.[1]?.text ?? "")).toEqual({
      question: "monthly_revenue",
      rowCount: 0,
      rows: [],
    });
  });

  it("keeps the recoverable error response unchanged", async () => {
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
    expect(body.result?.content).toHaveLength(1);
    expect(body.result?.content?.[0]?.text).toContain("temporarily unavailable");
    expect(body.result?.structuredContent).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("database exploded");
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
    const settings = { fiscalYearStart: "01-01", salesThreshold: "0.00", currency: "PKR", timezone: "Asia/Karachi" };

    it("serves a validated KV hit without reading Neon", async () => {
      const get = vi.fn(async () => settings);
      const read = vi.fn(async () => undefined);
      const { handler } = makeHandler(fakeSales(), fakeTenants({ getOrganizationSettings: read }), fakeCache({ get }));
      const body = await post(handler, "tools/call", { name: "get_company_settings", arguments: {} }, memberAuth);
      expect(body.result?.structuredContent).toEqual(settings);
      expect(get).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org-1" }));
      expect(read).not.toHaveBeenCalled();
    });

    it.each([false, true])("reads Neon and attempts population on miss or KV outage %s", async unavailable => {
      const get = async () => { if (unavailable) throw Error(); return undefined; };
      const set = vi.fn(async () => { if (unavailable) throw Error(); });
      const { handler } = makeHandler(fakeSales(), fakeTenants({ getOrganizationSettings: async () => settings }), fakeCache({ get, set }));
      const body = await post(handler, "tools/call", { name: "get_company_settings", arguments: {} }, memberAuth);
      expect(body.result?.structuredContent).toEqual(settings);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org-1" }), settings);
    });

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

    it("rejects caller-supplied organization and user arguments", async () => {
      const getSettings = vi.fn(async () => settings);
      const { handler } = makeHandler(fakeSales(), fakeTenants({ getOrganizationSettings: getSettings }));
      const body = await post(handler, "tools/call", {
        name: "get_company_settings", arguments: { orgId: "org-2", userId: "user-2" },
      }, memberAuth);
      expect(body.result?.isError).toBe(true);
      expect(getSettings).not.toHaveBeenCalled();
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

  describe("list_my_companies", () => {
    function company(overrides: Partial<CompanyMembership> = {}): CompanyMembership {
      return {
        organizationId: "org-1",
        name: "Stockroom customer",
        role: "member",
        membershipCount: 1,
        status: "active",
        ...overrides,
      };
    }

    it("lists the caller's accessible companies and marks the current one", async () => {
      const listCompanies = vi.fn(async () => [
        company({ organizationId: "org-1", name: "First company", role: "admin" }),
        company({ organizationId: "org-2", name: "Second company", role: "member" }),
      ]);
      const { handler } = makeHandler(fakeSales(), fakeTenants({ listCompanies }));

      const body = await post(handler, "tools/call", {
        name: "list_my_companies",
        arguments: {},
      });

      expect(body.result?.isError).not.toBe(true);
      expect(body.result?.structuredContent).toEqual({
        companies: [
          { orgId: "org-1", name: "First company", role: "admin", current: true },
          { orgId: "org-2", name: "Second company", role: "member", current: false },
        ],
      });
      expect(body.result?.content?.[0]?.text).toContain("reconnect");
      // The user comes from verified authentication only.
      expect(listCompanies).toHaveBeenCalledWith("user-1");
    });

    it("declares no company or user arguments", async () => {
      const { handler } = makeHandler();
      const body = await post(handler, "tools/list");
      const tool = (body.result?.tools ?? []).find(
        (entry) => entry.name === "list_my_companies",
      );

      expect(Object.keys(tool?.inputSchema?.properties ?? {})).toEqual([]);
    });

    it("returns an empty list when the user has no memberships", async () => {
      const { handler } = makeHandler(
        fakeSales(),
        fakeTenants({ listCompanies: async () => [] }),
      );

      const body = await post(handler, "tools/call", {
        name: "list_my_companies",
        arguments: {},
      });

      expect(body.result?.isError).not.toBe(true);
      expect(body.result?.structuredContent).toEqual({ companies: [] });
      expect(body.result?.content?.[0]?.text).toContain("not currently a member");
    });

    it("leaves out companies that are inactive, unregistered, ambiguous or have an invalid role", async () => {
      const { handler } = makeHandler(
        fakeSales(),
        fakeTenants({
          listCompanies: async () => [
            company({ organizationId: "org-1" }),
            company({ organizationId: "org-2", status: "suspended" }),
            company({ organizationId: "org-3", status: null }),
            company({ organizationId: "org-4", role: "superuser" }),
            company({ organizationId: "org-5", membershipCount: 2 }),
            company({ organizationId: "org-6", role: "" }),
          ],
        }),
      );

      const body = await post(handler, "tools/call", {
        name: "list_my_companies",
        arguments: {},
      });

      expect(body.result?.structuredContent).toEqual({
        companies: [
          { orgId: "org-1", name: "Stockroom customer", role: "member", current: true },
        ],
      });
    });

    it("ignores caller-supplied organization and user arguments", async () => {
      const listCompanies = vi.fn(async () => [company()]);
      const { handler } = makeHandler(fakeSales(), fakeTenants({ listCompanies }));

      const body = await post(handler, "tools/call", {
        name: "list_my_companies",
        arguments: { orgId: "org-2", userId: "user-2" },
      });

      expect(listCompanies).toHaveBeenCalledWith("user-1");
      expect(listCompanies).not.toHaveBeenCalledWith("user-2");
      expect(JSON.stringify(body)).not.toContain("org-2");
    });

    it("fails closed without verified auth context", async () => {
      const listCompanies = vi.fn(async () => [company()]);
      const { handler } = makeHandler(fakeSales(), fakeTenants({ listCompanies }));

      const body = await post(
        handler,
        "tools/call",
        { name: "list_my_companies", arguments: {} },
        null,
      );

      expect(body.result?.isError).toBe(true);
      expect(listCompanies).not.toHaveBeenCalled();
    });

    it("turns a store error into a recoverable tool error without leaking it", async () => {
      const { handler } = makeHandler(
        fakeSales(),
        fakeTenants({
          listCompanies: async () => {
            throw new Error("database exploded");
          },
        }),
      );

      const body = await post(handler, "tools/call", {
        name: "list_my_companies",
        arguments: {},
      });

      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("temporarily unavailable");
      expect(JSON.stringify(body)).not.toContain("database exploded");
    });
  });

  describe("remove_member", () => {
    const ownerAuth: AuthInfo = {
      ...auth,
      extra: {
        userId: "user-1",
        orgId: "org-1",
        role: "owner",
        membershipId: "member-1",
        roleSnapshot: "owner",
      },
    };

    function target(overrides: Partial<MemberRemovalTarget> = {}): MemberRemovalTarget {
      return {
        id: "member-2",
        userId: "user-2",
        email: "member@example.test",
        role: "member",
        ...overrides,
      };
    }

    function setup(
      options: {
        rows?: MemberRemovalTarget[];
        removed?: boolean;
        findError?: Error;
        removeError?: Error;
      } = {},
    ) {
      const findMemberRows = vi.fn(async () => {
        if (options.findError) throw options.findError;
        return options.rows ?? [target()];
      });
      const removeMember = vi.fn(async () => {
        if (options.removeError) throw options.removeError;
        return options.removed ?? true;
      });
      const { handler } = makeHandler(
        fakeSales(),
        fakeTenants({ findMemberRows, removeMember }),
      );
      return { handler, findMemberRows, removeMember };
    }

    async function call(handler: ReturnType<typeof makeHandler>["handler"], authInfo: AuthInfo | null = auth) {
      return post(
        handler,
        "tools/call",
        { name: "remove_member", arguments: { membershipRef: "member-2" } },
        authInfo,
      );
    }

    it("lets an owner remove a member, in the verified company only", async () => {
      const { handler, findMemberRows, removeMember } = setup();

      const body = await call(handler, ownerAuth);

      expect(body.result?.isError).not.toBe(true);
      expect(body.result?.structuredContent).toEqual({
        removed: { userId: "user-2", email: "member@example.test", role: "member" },
      });
      expect(findMemberRows).toHaveBeenCalledWith("org-1", "member-2");
      expect(removeMember).toHaveBeenCalledWith({
        memberId: "member-2",
        organizationId: "org-1",
        userId: "user-2",
        expectedRole: "member",
        actorUserId: "user-1",
        actorMembershipId: "member-1",
        actorRoleSnapshot: "owner",
      });
    });

    it("lets an admin remove a member", async () => {
      const { handler, removeMember } = setup();

      const body = await call(handler);

      expect(body.result?.isError).not.toBe(true);
      expect(removeMember).toHaveBeenCalledOnce();
    });

    it("refuses a normal member without touching the store", async () => {
      const { handler, findMemberRows, removeMember } = setup();

      const body = await call(handler, memberAuth);

      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("403");
      expect(findMemberRows).not.toHaveBeenCalled();
      expect(removeMember).not.toHaveBeenCalled();
    });

    it("fails closed without verified auth context", async () => {
      const { handler, findMemberRows } = setup();

      const body = await call(handler, null);

      expect(body.result?.isError).toBe(true);
      expect(findMemberRows).not.toHaveBeenCalled();
    });

    it("refuses when the membership snapshot is absent", async () => {
      const { handler, findMemberRows, removeMember } = setup();
      const noSnapshot: AuthInfo = {
        ...auth,
        extra: { userId: "user-1", orgId: "org-1", role: "admin" },
      };

      const body = await call(handler, noSnapshot);

      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("no verified membership context");
      expect(findMemberRows).not.toHaveBeenCalled();
      expect(removeMember).not.toHaveBeenCalled();
    });

    it("refuses an invalid membership snapshot", async () => {
      const { handler, findMemberRows, removeMember } = setup();
      const invalid: AuthInfo = {
        ...auth,
        extra: { ...auth.extra, roleSnapshot: "member" },
      };

      const body = await call(handler, invalid);

      expect(body.result?.isError).toBe(true);
      expect(findMemberRows).not.toHaveBeenCalled();
      expect(removeMember).not.toHaveBeenCalled();
    });

    it("cannot override the actor snapshot through tool input", async () => {
      const { handler, findMemberRows, removeMember } = setup();

      const body = await post(
        handler,
        "tools/call",
        {
          name: "remove_member",
          arguments: {
            membershipRef: "member-2",
            actorMembershipId: "member-9",
            actorRoleSnapshot: "owner",
          },
        },
        auth,
      );

      expect(body.result?.isError === true || body.error !== undefined).toBe(true);
      expect(findMemberRows).not.toHaveBeenCalled();
      expect(removeMember).not.toHaveBeenCalled();
    });

    it("rejects the former userId argument before lookup", async () => {
      const { handler, findMemberRows } = setup();
      const body = await post(handler, "tools/call",
        { name: "remove_member", arguments: { userId: "user-2" } }, auth);
      expect(body.result?.isError === true || body.error !== undefined).toBe(true);
      expect(findMemberRows).not.toHaveBeenCalled();
    });

    it("refuses self-removal", async () => {
      const { handler, findMemberRows } = setup();

      const body = await post(
        handler,
        "tools/call",
        { name: "remove_member", arguments: { membershipRef: "member-1" } },
        auth,
      );

      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("cannot remove yourself");
      expect(findMemberRows).not.toHaveBeenCalled();
    });

    it("refuses a caller-supplied organization or actor identity", async () => {
      const { handler, findMemberRows } = setup();

      const body = await post(
        handler,
        "tools/call",
        {
          name: "remove_member",
          arguments: { membershipRef: "member-2", orgId: "org-2", actorUserId: "user-9" },
        },
        auth,
      );

      expect(body.result?.isError === true || body.error !== undefined).toBe(true);
      expect(findMemberRows).not.toHaveBeenCalledWith("org-2", "user-2");
    });

    it("refuses an admin removing an owner", async () => {
      const { handler, removeMember } = setup({ rows: [target({ role: "owner" })] });

      const body = await call(handler);

      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("403");
      expect(removeMember).not.toHaveBeenCalled();
    });

    it("refuses the last-owner and last-admin cases the conditional delete rejects", async () => {
      for (const role of ["owner", "admin"]) {
        const { handler, removeMember } = setup({
          rows: [target({ role })],
          removed: false,
        });

        const body = await call(handler, ownerAuth);

        expect(body.result?.isError).toBe(true);
        expect(body.result?.content?.[0]?.text).toContain("last owner or admin");
        expect(removeMember).toHaveBeenCalledOnce();
      }
    });

    it("lets an owner remove another owner when the delete succeeds", async () => {
      const { handler, removeMember } = setup({ rows: [target({ role: "owner" })] });

      const body = await call(handler, ownerAuth);

      expect(body.result?.isError).not.toBe(true);
      expect(removeMember).toHaveBeenCalledOnce();
    });

    it("lets an admin remove another admin when the delete succeeds", async () => {
      const { handler, removeMember } = setup({ rows: [target({ role: "admin" })] });

      const body = await call(handler);

      expect(body.result?.isError).not.toBe(true);
      expect(removeMember).toHaveBeenCalledOnce();
    });

    it("refuses duplicate membership rows instead of deleting one", async () => {
      const { handler, removeMember } = setup({
        rows: [target(), target({ id: "member-3", role: "admin" })],
      });

      const body = await call(handler);

      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("more than one membership");
      expect(removeMember).not.toHaveBeenCalled();
    });

    it("refuses an unsupported target role", async () => {
      const { handler, removeMember } = setup({ rows: [target({ role: "superuser" })] });

      const body = await call(handler);

      expect(body.result?.isError).toBe(true);
      expect(removeMember).not.toHaveBeenCalled();
    });

    it("reports a missing target safely", async () => {
      const { handler } = setup({ rows: [] });

      const body = await call(handler);

      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("No member with that reference");
    });

    it("turns lookup and delete failures into recoverable errors without leaking them", async () => {
      for (const failure of [
        { findError: new Error("database exploded") },
        { removeError: new Error("database exploded") },
      ]) {
        const { handler } = setup(failure);

        const body = await call(handler);

        expect(body.result?.isError).toBe(true);
        expect(body.result?.content?.[0]?.text).toContain("temporarily unavailable");
        expect(JSON.stringify(body)).not.toContain("database exploded");
      }
    });
  });

});
