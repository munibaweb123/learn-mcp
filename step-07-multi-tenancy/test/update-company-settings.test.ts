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
import { createCompanySettingsStore } from "../src/company-settings-store";
import { createSettingsCache } from "../src/settings-cache";
import { createTenantStore } from "../src/tenant-store";
import {
  createFakeD1,
  createFakeKV,
  type MemberRow,
  type OrganizationRow,
  type RecordedStatement,
  type TenantRow,
} from "./helpers/fake-bindings";

const ORG_A = "org-A";
const ORG_B = "org-B";
const START: OrganizationRow = { currency: "PKR", timezone: "Asia/Karachi" };

function authFor(
  orgId = ORG_A,
  role = "admin",
  userId = "user-1",
  membershipId = orgId === ORG_A ? "member-A" : "member-B",
  roleSnapshot = role,
): AuthInfo {
  return {
    token: "test-token",
    clientId: "test-client",
    scopes: ["mcp"],
    resource: new URL("https://example.com/mcp"),
    extra: { userId, orgId, role, membershipId, roleSnapshot },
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
  members?: MemberRow[];
  tenants?: Map<string, TenantRow>;
  failD1?: boolean;
  failCommit?: boolean;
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
  // Simulated D1 rows: the actor is an admin of both companies by default,
  // and both companies are active. Tests override these to model a demotion,
  // a removed membership or a suspended tenant.
  const members = options.members ?? [
    { id: "member-A", organizationId: ORG_A, userId: "user-1", role: "admin" },
    { id: "member-B", organizationId: ORG_B, userId: "user-1", role: "admin" },
  ];
  const tenants =
    options.tenants ??
    new Map<string, TenantRow>([
      [ORG_A, { status: "active" }],
      [ORG_B, { status: "active" }],
    ]);
  const d1 = createFakeD1({
    organizations,
    members,
    tenants,
    failUpdates: options.failD1,
  });
  const kv = createFakeKV({
    initial: options.initialKv,
    failDeletes: options.failKvDelete,
  });

  const handler = createMcpHandler(
    (ctx) =>
      createServer({
        auth: ctx.authInfo,
        tenants: createTenantStore(d1.database),
        settings: createCompanySettingsStore(d1.database, {
          orgId: String(ctx.authInfo?.extra?.orgId), tier: "shared", databaseBinding: "HYPERDRIVE",
        }, async work => {
          const pending = new Map(organizations);
          const result = await work({
            async query(sql, params = []) {
              d1.statements.push({ sql, params });
              const id = String(params[0]);
              const row = pending.get(id);
              if (!row) return { rows: [] };
              const next = { currency: String(params[1] ?? row.currency), timezone: String(params[2] ?? row.timezone) };
              pending.set(id, next);
              return { rows: [{ ...next, fiscalYearStart: params[3] ?? "01-01", salesThreshold: params[4] ?? "0.00" }] };
            },
          });
          if (options.failCommit) throw Error("Commit not confirmed");
          for (const [id, row] of pending) organizations.set(id, row);
          return result;
        }),
        cache: createSettingsCache(kv.namespace),
        sales: fakeSalesRunner(),
      }),
    { route: "/mcp" },
  );

  return {
    handler,
    organizations,
    members,
    tenants,
    statements: d1.statements,
    kv,
  };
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
  return statements.filter((statement) => /^\s*UPDATE\s+sales\.company_settings/i.test(statement.sql));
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
      fiscalYearStart: "01-01", salesThreshold: "0.00",
      currency: "USD",
      timezone: "Asia/Karachi",
    });
    expect(app.kv.deletes).toEqual([`org:${ORG_A}:settings`]);
  });

  it("lets an owner update settings", async () => {
    const app = setup({
      members: [{ id: "member-A", organizationId: ORG_A, userId: "user-1", role: "owner" }],
    });

    const body = await call(app.handler, { timezone: "America/New_York" }, authFor(ORG_A, "owner"));

    expect(body.result?.isError).not.toBe(true);
    expect(body.result?.structuredContent).toEqual({
      fiscalYearStart: "01-01", salesThreshold: "0.00",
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

describe("update_company_settings write-boundary authorization (simulated D1)", () => {
  function expectRefused(
    app: ReturnType<typeof setup>,
    body: JsonRpcBody,
  ): void {
    expect(body.result?.isError).toBe(true);
    expect(text(body)).toContain("403");
    expect(app.kv.deletes).toHaveLength(0);
  }

  it("lets an owner update while the D1 membership is still owner", async () => {
    const app = setup({
      members: [{ id: "member-A", organizationId: ORG_A, userId: "user-1", role: "owner" }],
    });

    const body = await call(app.handler, { currency: "USD" }, authFor(ORG_A, "owner"));

    expect(body.result?.isError).not.toBe(true);
    expect(app.organizations.get(ORG_A)?.currency).toBe("USD");
    expect(app.kv.deletes).toEqual([`org:${ORG_A}:settings`]);
  });

  it("lets an admin update while the D1 membership is still admin", async () => {
    const app = setup({
      members: [{ id: "member-A", organizationId: ORG_A, userId: "user-1", role: "admin" }],
    });

    const body = await call(app.handler, { currency: "USD" }, authFor(ORG_A, "admin"));

    expect(body.result?.isError).not.toBe(true);
    expect(app.organizations.get(ORG_A)?.currency).toBe("USD");
    expect(app.kv.deletes).toEqual([`org:${ORG_A}:settings`]);
  });

  it("refuses a demoted actor: zero changes and settings remain unchanged", async () => {
    const app = setup({
      members: [{ id: "member-A", organizationId: ORG_A, userId: "user-1", role: "member" }],
    });
    const before = { ...app.organizations.get(ORG_A)! };

    const body = await call(app.handler, { currency: "USD" }, authFor(ORG_A, "admin"));

    expectRefused(app, body);
    expect(app.organizations.get(ORG_A)).toEqual(before);
  });

  it("refuses when the membership ID changed", async () => {
    const app = setup({
      members: [{ id: "member-2", organizationId: ORG_A, userId: "user-1", role: "admin" }],
    });
    const before = { ...app.organizations.get(ORG_A)! };

    const body = await call(app.handler, { currency: "USD" }, authFor(ORG_A, "admin"));

    expectRefused(app, body);
    expect(app.organizations.get(ORG_A)).toEqual(before);
  });

  it("refuses when the membership organization or user association changed", async () => {
    for (const changed of [
      { organizationId: ORG_B },
      { userId: "user-2" },
    ]) {
      const app = setup({
        members: [
          {
            id: "member-A",
            organizationId: ORG_A,
            userId: "user-1",
            role: "admin",
            ...changed,
          },
        ],
      });
      const before = { ...app.organizations.get(ORG_A)! };

      const body = await call(app.handler, { currency: "USD" }, authFor(ORG_A, "admin"));

      expectRefused(app, body);
      expect(app.organizations.get(ORG_A)).toEqual(before);
    }
  });

  it("refuses when the actor membership was removed", async () => {
    const app = setup({ members: [] });
    const before = { ...app.organizations.get(ORG_A)! };

    const body = await call(app.handler, { currency: "USD" }, authFor(ORG_A, "admin"));

    expectRefused(app, body);
    expect(app.organizations.get(ORG_A)).toEqual(before);
  });

  it("refuses when the tenant became inactive", async () => {
    const app = setup({
      tenants: new Map([
        [ORG_A, { status: "suspended" }],
        [ORG_B, { status: "active" }],
      ]),
    });
    const before = { ...app.organizations.get(ORG_A)! };

    const body = await call(app.handler, { currency: "USD" }, authFor(ORG_A, "admin"));

    expectRefused(app, body);
    expect(app.organizations.get(ORG_A)).toEqual(before);
  });

  it("distinguishes a missing organization from stale authorization", async () => {
    const missing = setup({
      organizations: new Map([[ORG_B, { ...START }]]),
    });
    const missingBody = await call(
      missing.handler,
      { currency: "USD" },
      authFor(ORG_A, "admin"),
    );

    expect(missingBody.result?.isError).toBe(true);
    expect(text(missingBody)).toContain("No company settings were found");
    expect(text(missingBody)).not.toContain("403");

    const stale = setup({
      members: [{ id: "member-A", organizationId: ORG_A, userId: "user-1", role: "member" }],
    });
    const staleBody = await call(
      stale.handler,
      { currency: "USD" },
      authFor(ORG_A, "admin"),
    );

    expect(staleBody.result?.isError).toBe(true);
    expect(text(staleBody)).toContain("403");
    expect(text(staleBody)).not.toContain("No company settings were found");
  });

  it("binds organization and actor IDs as SQL parameters", async () => {
    const app = setup();

    await call(app.handler, { currency: "USD" }, authFor(ORG_A));

    const [update] = app.statements;
    expect(app.statements.filter(s => s.sql.includes("WHERE EXISTS"))).toHaveLength(2);
    expect(update!.params.slice(0, 2)).toEqual(["shared", "HYPERDRIVE"]);
    expect(update).toBeDefined();
    expect(update!.params.slice(-4)).toEqual([
      ORG_A,
      "member-A",
      "user-1",
      "admin",
    ]);
    expect(update!.sql).toContain("?");
    expect(update!.sql).not.toContain(ORG_A);
    expect(update!.sql).not.toContain("member-A");
    expect(update!.sql).not.toContain("user-1");
    expect(update!.sql).not.toContain("admin");
    expect(update!.sql).toMatch(/EXISTS/);
  });
});

describe("update_company_settings validation", () => {
  it("keeps exact threshold digits and a recurring fiscal start", async () => {
    const app = setup();
    const patch = { fiscalYearStart: "12-31", salesThreshold: "9876543210123456.78" };
    const body = await call(app.handler, patch);
    expect(body.result?.structuredContent).toEqual({ ...START, ...patch });
  });

  it.each([
    { fiscalYearStart: "02-29" }, { fiscalYearStart: "04-31" }, { fiscalYearStart: "01-00" },
    { salesThreshold: 1.1 }, { salesThreshold: "-1" }, { salesThreshold: "1.001" },
    { salesThreshold: "1e3" }, { salesThreshold: "10000000000000000" },
    { currency: "ZZZ" }, { timezone: "+02:00" },
  ])("refuses invalid input %o", async patch => {
    const app = setup();
    expect((await call(app.handler, patch)).result?.isError).toBe(true);
    expect(app.statements).toHaveLength(0);
    expect(app.kv.deletes).toHaveLength(0);
  });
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
  it("cannot override the membership snapshot through tool input", async () => {
    const app = setup();

    const body = await call(app.handler, {
      currency: "USD",
      membershipId: "member-B",
      roleSnapshot: "owner",
    });

    expect(rejected(body)).toBe(true);
    expect(updates(app.statements)).toHaveLength(0);
    expect(app.kv.deletes).toHaveLength(0);
  });
});

describe("update_company_settings tenant scoping", () => {
  it("updates only the Neon settings of the verified tenant", async () => {
    const app = setup();
    const otherBefore = { ...app.organizations.get(ORG_B)! };

    await call(app.handler, { currency: "USD", timezone: "America/New_York" }, authFor(ORG_A));

    expect(app.organizations.get(ORG_A)).toEqual({
      currency: "USD",
      timezone: "America/New_York",
    });
    expect(app.organizations.get(ORG_B)).toEqual(otherBefore);
    for (const update of updates(app.statements)) {
      expect(update.params[0]).toEqual(ORG_A);
      expect(update.sql).toContain("WHERE org_id = $1");
      expect(update.sql).not.toContain(ORG_A);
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
  it("does not invalidate or claim success on an unconfirmed commit", async () => {
    const app = setup({ failCommit: true });
    const body = await call(app.handler, { currency: "EUR" });
    expect(updates(app.statements)).toHaveLength(1);
    expect(body.result?.isError).toBe(true);
    expect(text(body)).toContain("confirm the commit");
    expect(app.kv.deletes).toEqual([]);
    expect(app.organizations.get(ORG_A)).toEqual(START);
  });

  it("returns a recoverable database error and does not touch the cache", async () => {
    const app = setup({ failD1: true });
    const before = { ...app.organizations.get(ORG_A)! };

    const body = await call(app.handler, { currency: "USD" });

    expect(body.result?.isError).toBe(true);
    expect(text(body)).toContain("confirm the commit");
    expect(text(body)).not.toContain("Nothing was changed");
    expect(app.organizations.get(ORG_A)).toEqual(before);
    expect(app.kv.deletes).toHaveLength(0);
  });

  it("reports saved values plus a warning when cache invalidation fails", async () => {
    const app = setup({ failKvDelete: true });

    const body = await call(app.handler, { currency: "USD" });

    expect(body.result?.isError).not.toBe(true);
    expect(body.result?.structuredContent).toEqual({
      fiscalYearStart: "01-01", salesThreshold: "0.00",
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
