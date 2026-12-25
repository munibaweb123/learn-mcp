import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  authorizeOperatorTarget,
  buildCfSubprocessInvocation,
  createCfD1Query,
  createWorkerSessionVerifier,
  maskIdentifier,
  parseOperatorArgs,
  previewOperatorSeed,
  resolveApprovedAuthDbId,
  resolveNeutralCliCwd,
  resolveProjectCfCommand,
  runOperatorSeed,
  sameSeedSummary,
  assertApprovedWorkerOrigin,
  APPROVED_STEP07_AUTH_DB_ID,
  APPROVED_STEP07_WORKER_ORIGIN,
  OperatorAuthorizationError,
  OperatorConflictError,
  OperatorSeedError,
  OperatorStageError,
  type OperatorQueryClient,
} from "../../scripts/lib/operator-seed.ts";
import {
  main,
  type OperatorCliClient,
  type OperatorCliDependencies,
} from "../../scripts/seed-demo-sales-operator.ts";
import type { SeedSummary } from "../../src/sales-store.ts";

/**
 * Non-database tests: a recording fake client stands in for PostgreSQL, so
 * nothing here proves runtime behavior under real RLS. Forced-RLS coverage
 * lives in the gated integration file next to this one.
 */

const DEMO_SUMMARY: Record<string, unknown> = {
  flat_sales: 242,
  sales_lines: 242,
  sales_line_products: 244,
  two_nf_order_headers: 242,
  two_nf_order_lines: 242,
  two_nf_line_products: 244,
  two_nf_product_catalog: 5,
  customers: 4,
  categories: 5,
  products: 5,
  orders: 242,
  order_items: 240,
  unallocated: 2,
  registry: 242,
  item_quantity: 480,
  item_revenue: "1234.50",
  customer_emails: 4,
  product_keys: 5,
  order_ids: 242,
};

const EMPTY_SUMMARY: Record<string, unknown> = Object.fromEntries(
  Object.keys(DEMO_SUMMARY).map((key) => [key, key === "item_revenue" ? "0.00" : 0]),
);

type TargetMode = "empty" | "seeded" | "conflict" | "drift-after-copy";

class FakeOperatorClient implements OperatorQueryClient {
  readonly calls: Array<{ text: string; values: unknown[] }> = [];
  identity: Record<string, unknown> = {
    database_name: "neondb",
    branch_id: "br-soft-dew-bik6lqbt",
  };
  targetMode: TargetMode = "empty";
  insertCount = 0;

  private hasTargetRows(): boolean {
    if (this.targetMode === "seeded" || this.targetMode === "conflict") return true;
    // "empty" simulates a successful copy once INSERTs ran; "drift-after-copy"
    // simulates a copy whose result does not reconcile.
    return this.insertCount > 0;
  }

  private summary(orgId: unknown): Record<string, unknown> {
    if (orgId === "demo-company") return DEMO_SUMMARY;
    if (!this.hasTargetRows()) return EMPTY_SUMMARY;
    if (this.targetMode === "conflict" || this.targetMode === "drift-after-copy") {
      return { ...DEMO_SUMMARY, orders: 1, order_items: 1 };
    }
    return DEMO_SUMMARY;
  }

  private fingerprint(orgId: unknown): Array<Record<string, unknown>> {
    if (orgId === "demo-company") return [{ row_count: 1, row_value: "demo" }];
    if (!this.hasTargetRows()) return [];
    const matches =
      this.targetMode !== "conflict" && this.targetMode !== "drift-after-copy";
    return [{ row_count: 1, row_value: matches ? "demo" : "other" }];
  }

  async query(
    text: string,
    values: unknown[] = [],
  ): Promise<{ rows: Array<Record<string, unknown>> }> {
    this.calls.push({ text, values });

    if (["BEGIN", "BEGIN READ ONLY", "COMMIT", "ROLLBACK"].includes(text)) {
      return { rows: [] };
    }
    if (text.includes("current_database()") && text.includes("neon.branch_id")) {
      return { rows: [this.identity] };
    }
    if (text.includes("current_database()")) {
      return { rows: [{ database_name: this.identity.database_name }] };
    }
    if (text.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (text.includes("set_config")) return { rows: [] };
    if (text.startsWith("CREATE TEMP TABLE")) return { rows: [] };
    if (text.includes("AS flat_sales")) return { rows: [this.summary(values[0])] };
    if (text.includes("AS table_name")) return { rows: this.fingerprint(values[0]) };
    if (text.includes("AS duplicates")) return { rows: [{ duplicates: 0 }] };
    if (text.includes("AS bad")) return { rows: [{ bad: 0 }] };
    if (text.trim().startsWith("INSERT")) {
      this.insertCount += 1;
      return { rows: [] };
    }
    throw new Error(`unexpected SQL in fake client: ${text.slice(0, 60)}`);
  }

  tenantValues(): unknown[] {
    return this.calls
      .filter((call) => call.text.includes("set_config"))
      .map((call) => call.values[0]);
  }

  indexOf(predicate: (text: string) => boolean): number {
    return this.calls.findIndex((call) => predicate(call.text));
  }

  writeCalls(): Array<{ text: string; values: unknown[] }> {
    return this.calls.filter(
      (call) =>
        call.text.startsWith("CREATE TEMP TABLE") || call.text.trim().startsWith("INSERT"),
    );
  }

  insertCalls(): Array<{ text: string; values: unknown[] }> {
    return this.calls.filter((call) => call.text.trim().startsWith("INSERT"));
  }
}

const TARGET_ORG = "mcptest69company";

function fakeFetch(body: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

describe("parseOperatorArgs", () => {
  it("previews by default", () => {
    const args = parseOperatorArgs(["--target", "production", "--org-id", TARGET_ORG]);
    expect(args.dryRun).toBe(true);
    expect(args.yes).toBe(false);
  });

  it("requires --yes and --confirm-production for a production write", () => {
    expect(() =>
      parseOperatorArgs(["--target", "production", "--org-id", TARGET_ORG, "--yes"]),
    ).toThrow(/"production" requires --confirm-production/);

    const args = parseOperatorArgs([
      "--target",
      "production",
      "--org-id",
      TARGET_ORG,
      "--yes",
      "--confirm-production",
    ]);
    expect(args.dryRun).toBe(false);
  });

  it("rejects --confirm-production outside production", () => {
    expect(() =>
      parseOperatorArgs([
        "--target",
        "development",
        "--org-id",
        TARGET_ORG,
        "--yes",
        "--confirm-production",
      ]),
    ).toThrow(/only applies to --target production/);
  });

  it("lets --dry-run win over --yes", () => {
    const args = parseOperatorArgs([
      "--target",
      "production",
      "--org-id",
      TARGET_ORG,
      "--yes",
      "--confirm-production",
      "--dry-run",
    ]);
    expect(args.dryRun).toBe(true);
  });

  it("rejects a missing organization, an unknown target and the demo company", () => {
    expect(() => parseOperatorArgs(["--target", "production"])).toThrow(/Missing --org-id/);
    expect(() =>
      parseOperatorArgs(["--target", "test", "--org-id", TARGET_ORG]),
    ).toThrow(/Unknown target/);
    expect(() =>
      parseOperatorArgs(["--target", "production", "--org-id", "demo-company"]),
    ).toThrow(/demo company cannot be a loading target/);
    expect(() =>
      parseOperatorArgs(["--target", "production", "--org-id", "bad id!"]),
    ).toThrow(/not valid/);
  });

  it("rejects duplicate options", () => {
    expect(() =>
      parseOperatorArgs([
        "--target",
        "production",
        "--org-id",
        TARGET_ORG,
        "--org-id",
        TARGET_ORG,
      ]),
    ).toThrow(/Duplicate option/);
  });
});

describe("maskIdentifier", () => {
  it("never returns the full identifier", () => {
    const masked = maskIdentifier(TARGET_ORG);
    expect(masked).not.toBe(TARGET_ORG);
    expect(masked).not.toContain(TARGET_ORG);
    expect(masked).toBe("mcpt…pany");
  });

  it("refuses to echo an invalid value", () => {
    expect(maskIdentifier("bad id!")).toBe("***");
  });
});

describe("authorizeOperatorTarget", () => {
  function d1With(rows: {
    organizations?: Array<Record<string, unknown>>;
    memberships?: Array<Record<string, unknown>>;
    tenants?: Array<Record<string, unknown>>;
  }) {
    const queries: string[] = [];
    const d1 = vi.fn(async (sql: string) => {
      queries.push(sql);
      if (sql.includes("FROM organization")) return rows.organizations ?? [{ id: TARGET_ORG, name: "MCP Test 69" }];
      if (sql.includes("FROM member")) return rows.memberships ?? [{ id: "m1", role: "admin" }];
      if (sql.includes("FROM tenants")) return rows.tenants ?? [{ org_id: TARGET_ORG, tier: "shared", database_binding: "HYPERDRIVE", status: "active" }];
      throw new Error("unexpected D1 query");
    });
    return { d1, queries };
  }

  it("accepts exactly one owner/admin membership in an active shared tenant", async () => {
    const { d1 } = d1With({});
    const result = await authorizeOperatorTarget({ orgId: TARGET_ORG, operatorUserId: "operator-1", d1 });
    expect(result).toMatchObject({ orgName: "MCP Test 69", roles: ["admin"], tier: "shared", databaseBinding: "HYPERDRIVE" });
    expect(result.maskedOrgId).not.toBe(TARGET_ORG);
  });

  it.each([
    ["missing organization", { organizations: [] }, /not found exactly once/],
    ["no membership", { memberships: [] }, /Exactly one membership/],
    ["two memberships", { memberships: [{ id: "m1", role: "admin" }, { id: "m2", role: "owner" }] }, /Exactly one membership/],
    ["plain member", { memberships: [{ id: "m1", role: "member" }] }, /owner or an admin/],
    ["suspended tenant", { tenants: [{ org_id: TARGET_ORG, tier: "shared", database_binding: "HYPERDRIVE", status: "suspended" }] }, /not an active tenant/],
    ["enterprise tenant", { tenants: [{ org_id: TARGET_ORG, tier: "enterprise", database_binding: "HYPERDRIVE_ENT_1", status: "active" }] }, /Enterprise companies/],
    ["wrong binding", { tenants: [{ org_id: TARGET_ORG, tier: "shared", database_binding: "HYPERDRIVE_ENT_1", status: "active" }] }, /shared database/],
    ["missing registry row", { tenants: [] }, /not registered exactly once/],
  ])("refuses %s", async (_label, rows, message) => {
    const { d1 } = d1With(rows);
    await expect(
      authorizeOperatorTarget({ orgId: TARGET_ORG, operatorUserId: "operator-1", d1 }),
    ).rejects.toThrow(message as RegExp);
  });

  it("refuses the demo company before querying", async () => {
    const { d1, queries } = d1With({});
    await expect(
      authorizeOperatorTarget({ orgId: "demo-company", operatorUserId: "operator-1", d1 }),
    ).rejects.toBeInstanceOf(OperatorAuthorizationError);
    expect(queries).toHaveLength(0);
  });

  it("keeps the full company identifier out of every refusal message", async () => {
    const { d1 } = d1With({ organizations: [] });
    let error: unknown;
    try {
      await authorizeOperatorTarget({ orgId: TARGET_ORG, operatorUserId: "operator-1", d1 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(OperatorAuthorizationError);
    expect(String((error as Error).message)).not.toContain(TARGET_ORG);
  });
});

describe("createWorkerSessionVerifier", () => {
  const APPROVED = APPROVED_STEP07_WORKER_ORIGIN;

  it("takes the user id from the Worker's session answer", async () => {
    const verify = createWorkerSessionVerifier(APPROVED, fakeFetch({ user: { id: "operator-1" } }));
    expect(await verify("session=abc")).toEqual({ userId: "operator-1" });
  });

  it("refuses an unverified or malformed session", async () => {
    const verify = createWorkerSessionVerifier(APPROVED, fakeFetch({ user: null }));
    expect(await verify("session=abc")).toBeUndefined();
    expect(await verify("")).toBeUndefined();
  });

  it("sends the cookie only to the approved origin, with redirects refused", async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input: String(input), init });
      return new Response(JSON.stringify({ user: { id: "operator-1" } }));
    }) as unknown as typeof fetch;

    await createWorkerSessionVerifier(APPROVED, fetchImpl)("session=abc");

    expect(calls[0]?.input).toBe(`${APPROVED}/api/auth/get-session`);
    expect(calls[0]?.init?.redirect).toBe("error");
    expect((calls[0]?.init?.headers as Record<string, string>).cookie).toBe("session=abc");
  });

  it("refuses an unapproved origin before any fetch", () => {
    const fetchImpl = vi.fn();
    expect(() =>
      createWorkerSessionVerifier("https://worker.example", fetchImpl as unknown as typeof fetch),
    ).toThrow(OperatorAuthorizationError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("assertApprovedWorkerOrigin", () => {
  it("accepts the exact approved origin", () => {
    expect(assertApprovedWorkerOrigin(APPROVED_STEP07_WORKER_ORIGIN).origin).toBe(
      APPROVED_STEP07_WORKER_ORIGIN,
    );
  });

  it.each([
    ["plain HTTP", "http://learn-mcp-step-07.shonni-munni.workers.dev"],
    ["another origin", "https://worker.example"],
    ["embedded credentials", "https://user:pass@learn-mcp-step-07.shonni-munni.workers.dev"],
    ["a path", "https://learn-mcp-step-07.shonni-munni.workers.dev/mcp"],
    ["a query string", "https://learn-mcp-step-07.shonni-munni.workers.dev/?next=1"],
    ["a fragment", "https://learn-mcp-step-07.shonni-munni.workers.dev/#x"],
    ["an invalid URL", "not a url"],
  ])("rejects %s", (_label, value) => {
    expect(() => assertApprovedWorkerOrigin(value)).toThrow(OperatorAuthorizationError);
  });
});

describe("createCfD1Query", () => {
  const APPROVED_ID = APPROVED_STEP07_AUTH_DB_ID;

  it("runs one read-only cf d1 query with the approved UUID and --sql", async () => {
    const run = vi.fn(async () =>
      JSON.stringify([{ success: true, results: [{ id: "org-1" }], meta: {} }]),
    );
    const d1 = createCfD1Query("learn-mcp-step-07-auth", APPROVED_ID, run);
    expect(await d1("SELECT id FROM organization")).toEqual([{ id: "org-1" }]);
    expect(run).toHaveBeenCalledWith("cf", [
      "d1",
      "query",
      APPROVED_ID,
      "--sql",
      "SELECT id FROM organization",
    ]);
  });

  it("reads AUTH_DB_ID from the environment when not passed explicitly", async () => {
    vi.stubEnv("AUTH_DB_ID", APPROVED_ID);
    try {
      const run = vi.fn(async () =>
        JSON.stringify([{ success: true, results: [{ id: "org-1" }] }]),
      );
      const d1 = createCfD1Query("learn-mcp-step-07-auth", run);
      expect(await d1("SELECT id FROM organization")).toEqual([{ id: "org-1" }]);
      expect(run).toHaveBeenCalledWith("cf", [
        "d1",
        "query",
        APPROVED_ID,
        "--sql",
        "SELECT id FROM organization",
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("requires the exact approved AUTH_DB_ID and never echoes it", ({ onTestFinished }) => {
    // Undefined uses the shell default. Exercise the missing-ID case even in a deployment shell.
    vi.stubEnv("AUTH_DB_ID", undefined);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const wrong = "c5363e02-a0f0-4705-95c9-b3325cace783";
    for (const value of [
      undefined,
      "",
      wrong,
      "491b3483-d66a-4ac8-b3e1-006abd8c5d0e",
      "not-a-uuid",
    ]) {
      let caught: unknown;
      try {
        resolveApprovedAuthDbId(value);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OperatorAuthorizationError);
      if (value) {
        expect((caught as Error).message).not.toContain(value);
      }
    }
    expect(resolveApprovedAuthDbId(APPROVED_ID)).toBe(APPROVED_ID);

    const run = vi.fn(async () => "[]");
    expect(() =>
      createCfD1Query("learn-mcp-step-07-auth", wrong, run),
    ).toThrow(OperatorAuthorizationError);
    expect(run).not.toHaveBeenCalled();
  });

  it("retains the auth D1 database name validation", () => {
    expect(() =>
      createCfD1Query("bad db!", APPROVED_ID, async () => "[]"),
    ).toThrow(/auth D1 database name/);
  });

  it("refuses anything that is not a SELECT", async () => {
    const run = vi.fn(async () => "[]");
    const d1 = createCfD1Query("auth-db", APPROVED_ID, run);
    await expect(d1("DELETE FROM member")).rejects.toBeInstanceOf(OperatorAuthorizationError);
    expect(run).not.toHaveBeenCalled();
  });

  it("accepts a successful query with no rows", async () => {
    const d1 = createCfD1Query("auth-db", APPROVED_ID, async () =>
      JSON.stringify([{ success: true, results: [] }]),
    );
    expect(await d1("SELECT id FROM organization")).toEqual([]);
  });

  it.each([
    ["not json", "not json"],
    ["a non-array response", JSON.stringify({ success: true, results: [] })],
    ["an empty array", "[]"],
    [
      "multiple result entries",
      JSON.stringify([
        { success: true, results: [] },
        { success: true, results: [] },
      ]),
    ],
    ["a non-object entry", JSON.stringify([null])],
    ["an unsuccessful query", JSON.stringify([{ success: false, results: [] }])],
    ["a missing success flag", JSON.stringify([{ results: [] }])],
    ["missing results", JSON.stringify([{ success: true }])],
    ["non-array results", JSON.stringify([{ success: true, results: {} }])],
    ["a null row", JSON.stringify([{ success: true, results: [null] }])],
    ["an array row", JSON.stringify([{ success: true, results: [[]] }])],
  ])("fails closed on %s", async (_label, output) => {
    const d1 = createCfD1Query("auth-db", APPROVED_ID, async () => output);
    await expect(d1("SELECT 1")).rejects.toBeInstanceOf(OperatorAuthorizationError);
  });

  it("does not print a raw runner error or SQL value", async () => {
    const secret = "raw-runner-secret SELECT 'private-value'";
    const d1 = createCfD1Query("auth-db", APPROVED_ID, async () => {
      throw new Error(secret);
    });
    let caught: unknown;
    try {
      await d1("SELECT 1");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OperatorAuthorizationError);
    expect((caught as Error).message).not.toContain(secret);
    expect((caught as Error).message).not.toContain("SELECT");
  });
});

describe("Cloudflare CLI subprocess invocation", () => {
  const PROJECT_ROOT = path.resolve(
    path.parse(process.cwd()).root,
    "repo",
    "step-07-multi-tenancy",
  );
  const NEUTRAL_CWD = os.tmpdir();
  const WIN_ENV = {
    platform: "win32" as const,
    projectRoot: PROJECT_ROOT,
    neutralCwd: NEUTRAL_CWD,
    comspec: "cmd.exe",
  };

  it("resolves the Windows project-local cf.cmd to an absolute path", () => {
    expect(resolveProjectCfCommand("win32", PROJECT_ROOT)).toBe(
      path.resolve(PROJECT_ROOT, "node_modules", ".bin", "cf.cmd"),
    );
    expect(resolveProjectCfCommand("linux", PROJECT_ROOT)).toBe("cf");
  });

  it("uses cmd.exe with an absolute cf.cmd and a neutral cwd on Windows", () => {
    const invocation = buildCfSubprocessInvocation(
      "cf",
      [
        "d1",
        "query",
        APPROVED_STEP07_AUTH_DB_ID,
        "--sql",
        "SELECT id, name FROM organization WHERE id = 'org-1'",
      ],
      WIN_ENV,
    );

    expect(invocation.command).toBe("cmd.exe");
    expect(invocation.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    const commandLine = invocation.args[3] ?? "";
    const expectedCf = path.resolve(PROJECT_ROOT, "node_modules", ".bin", "cf.cmd");
    expect(commandLine.startsWith(`""${expectedCf}" `)).toBe(true);
    expect(commandLine.endsWith(`""`)).toBe(true);
    expect(commandLine).toContain('"d1" "query"');
    expect(commandLine).toContain(`"${APPROVED_STEP07_AUTH_DB_ID}"`);
    expect(commandLine).toContain('"--sql"');
    expect(invocation.options.cwd).toBe(NEUTRAL_CWD);
    expect(invocation.options.cwd).not.toBe(PROJECT_ROOT);
    expect(invocation.options.windowsVerbatimArguments).toBe(true);
  });

  it("quotes shell metacharacters as data and rejects unsafe Windows arguments", () => {
    const invocation = buildCfSubprocessInvocation(
      "cf",
      ["a b", "c&d", "e|f", "g(h)", "semi;"],
      WIN_ENV,
    );
    const commandLine = invocation.args[3] ?? "";
    expect(commandLine).toContain('"a b" "c&d" "e|f" "g(h)" "semi;"');

    for (const unsafe of [
      'bad"quote',
      "bad%PATH%",
      "bad!value",
      "line\nbreak",
      "tab\tchar",
      "nul\0char",
    ]) {
      expect(() =>
        buildCfSubprocessInvocation("cf", ["ok", unsafe], WIN_ENV),
      ).toThrow(OperatorAuthorizationError);
    }
  });

  it("preserves non-Windows command behavior from the neutral cwd", () => {
    const invocation = buildCfSubprocessInvocation(
      "cf",
      ["d1", "query", APPROVED_STEP07_AUTH_DB_ID, "--sql", "SELECT 1"],
      { platform: "linux", projectRoot: PROJECT_ROOT, neutralCwd: NEUTRAL_CWD },
    );

    expect(invocation.command).toBe("cf");
    expect(invocation.args).toEqual([
      "d1",
      "query",
      APPROVED_STEP07_AUTH_DB_ID,
      "--sql",
      "SELECT 1",
    ]);
    expect(invocation.options.cwd).toBe(NEUTRAL_CWD);
    expect(invocation.options.windowsVerbatimArguments).toBeUndefined();
  });

  it("refuses a neutral cwd that is inside the project", () => {
    expect(() =>
      resolveNeutralCliCwd(PROJECT_ROOT, path.join(PROJECT_ROOT, "tmp")),
    ).toThrow(OperatorAuthorizationError);
  });
});

describe("previewOperatorSeed", () => {
  it("reads source then target under a tenant switch, with no writes and a rollback", async () => {
    const client = new FakeOperatorClient();
    const preview = await previewOperatorSeed(client, TARGET_ORG);

    expect(client.calls[0]?.text).toBe("BEGIN READ ONLY");
    expect(client.tenantValues()).toEqual(["demo-company", TARGET_ORG]);
    expect(client.calls.at(-1)?.text).toBe("ROLLBACK");
    expect(client.insertCalls()).toHaveLength(0);

    const demoTenant = client.indexOf((text) => text.includes("set_config"));
    const firstFingerprint = client.indexOf((text) => text.includes("AS table_name"));
    expect(demoTenant).toBeLessThan(firstFingerprint);
    expect(client.calls.some((call) => call.text.startsWith("CREATE TEMP TABLE"))).toBe(false);

    expect(preview).toMatchObject({
      sourceMissing: false,
      targetHasRows: false,
      alreadySeeded: false,
      conflict: false,
    });
    expect(preview.expected.orders).toBe(242);
  });

  it("reports a conflict when the target already holds different data", async () => {
    const client = new FakeOperatorClient();
    client.targetMode = "conflict";
    const preview = await previewOperatorSeed(client, TARGET_ORG);
    expect(preview).toMatchObject({ targetHasRows: true, alreadySeeded: false, conflict: true });
  });

  it("reports an idempotent target", async () => {
    const client = new FakeOperatorClient();
    client.targetMode = "seeded";
    const preview = await previewOperatorSeed(client, TARGET_ORG);
    expect(preview).toMatchObject({ targetHasRows: true, alreadySeeded: true, conflict: false });
  });

  it("verifies the database and branch before any tenant read", async () => {
    const client = new FakeOperatorClient();
    await previewOperatorSeed(client, TARGET_ORG);

    const identity = client.indexOf((text) => text.includes("neon.branch_id"));
    const firstTenant = client.indexOf((text) => text.includes("set_config"));

    expect(client.calls[0]?.text).toBe("BEGIN READ ONLY");
    expect(identity).toBeGreaterThan(0);
    expect(identity).toBeLessThan(firstTenant);
    expect(client.calls.at(-1)?.text).toBe("ROLLBACK");
  });

  const WRONG_IDENTITIES: Array<[string, Record<string, unknown>, RegExp]> = [
    [
      "a wrong database",
      { database_name: "other_db", branch_id: "br-soft-dew-bik6lqbt" },
      /database/,
    ],
    [
      "a wrong branch",
      { database_name: "neondb", branch_id: "br-jolly-flower-biofip99" },
      /branch/,
    ],
    ["a missing branch", { database_name: "neondb" }, /branch/],
  ];

  it.each(WRONG_IDENTITIES)("refuses %s before any tenant read", async (_label, identity, message) => {
    const client = new FakeOperatorClient();
    client.identity = identity;

    await expect(previewOperatorSeed(client, TARGET_ORG)).rejects.toThrow(message);

    expect(client.calls.some((call) => call.text.includes("set_config"))).toBe(false);
    expect(client.calls.some((call) => call.text.includes("AS flat_sales"))).toBe(false);
    expect(client.calls.at(-1)?.text).toBe("ROLLBACK");
  });

  it("rolls back and reads no tenant data when the identity probe fails", async () => {
    const calls: string[] = [];
    const client: OperatorQueryClient = {
      async query(text: string) {
        calls.push(text);
        if (text.includes("neon.branch_id")) throw new Error("probe failed");
        return { rows: [] };
      },
    };

    await expect(previewOperatorSeed(client, TARGET_ORG)).rejects.toThrow(
      /Could not verify the database identity/,
    );

    expect(calls).toHaveLength(3);
    expect(calls[0]).toBe("BEGIN READ ONLY");
    expect(calls[1]).toContain("neon.branch_id");
    expect(calls[2]).toBe("ROLLBACK");
  });

  it("verifies the local database name for the local-test target", async () => {
    const client = new FakeOperatorClient();
    client.identity = { database_name: "learn_mcp_step07_test", branch_id: null };

    const preview = await previewOperatorSeed(client, TARGET_ORG, { target: "local-test" });

    expect(preview).toMatchObject({ sourceMissing: false, conflict: false });
  });

  it("keeps the identity failure stage when ROLLBACK also fails", async () => {
    const client = new FakeOperatorClient();
    client.identity = { database_name: "other_db", branch_id: "br-soft-dew-bik6lqbt" };
    const originalQuery = client.query.bind(client);
    client.query = async (text, values = []) => {
      if (text === "ROLLBACK") throw new Error("raw rollback failure");
      return originalQuery(text, values);
    };

    let caught: unknown;
    try {
      await previewOperatorSeed(client, TARGET_ORG);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OperatorStageError);
    expect((caught as OperatorStageError).stage).toBe("identity");
    expect((caught as Error).message).toMatch(/database/);
    expect((caught as Error).message).not.toContain("raw rollback failure");
  });

  it("keeps the preview failure stage when ROLLBACK also fails", async () => {
    const client = new FakeOperatorClient();
    const originalQuery = client.query.bind(client);
    client.query = async (text, values = []) => {
      if (text === "ROLLBACK") throw new Error("raw rollback failure");
      if (text.includes("AS flat_sales")) throw new Error("raw query failure with secret");
      return originalQuery(text, values);
    };

    let caught: unknown;
    try {
      await previewOperatorSeed(client, TARGET_ORG);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OperatorStageError);
    expect((caught as OperatorStageError).stage).toBe("preview");
    expect((caught as Error).message).not.toContain("raw query failure");
    expect((caught as Error).message).not.toContain("secret");
  });

  it("fails closed when a successful preview cannot roll back", async () => {
    const client = new FakeOperatorClient();
    const originalQuery = client.query.bind(client);
    client.query = async (text, values = []) => {
      if (text === "ROLLBACK") throw new Error("raw rollback failure");
      return originalQuery(text, values);
    };

    let caught: unknown;
    try {
      await previewOperatorSeed(client, TARGET_ORG);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OperatorStageError);
    expect((caught as OperatorStageError).stage).toBe("preview");
    expect((caught as Error).message).toMatch(/could not be rolled back/);
    expect((caught as Error).message).not.toContain("raw rollback failure");
  });
});

describe("runOperatorSeed", () => {
  it("orders identity, lock, source snapshot, tenant switch, copy and commit", async () => {
    const client = new FakeOperatorClient();
    const result = await runOperatorSeed(client, TARGET_ORG, { target: "production" });

    expect(result).toMatchObject({ alreadySeeded: false, copied: true });
    expect(client.calls[0]?.text).toBe("BEGIN");
    expect(client.calls.at(-1)?.text).toBe("COMMIT");
    expect(client.tenantValues()).toEqual(["demo-company", TARGET_ORG]);

    const identity = client.indexOf((text) => text.includes("neon.branch_id"));
    const lock = client.indexOf((text) => text.includes("pg_advisory_xact_lock"));
    const sourceTenant = client.indexOf((text) => text.includes("set_config"));
    const firstSnapshot = client.indexOf((text) => text.startsWith("CREATE TEMP TABLE"));
    const targetTenant = client.calls.findIndex(
      (call, index) => index > sourceTenant && call.text.includes("set_config"),
    );
    const firstInsert = client.indexOf((text) => text.trim().startsWith("INSERT"));

    expect(identity).toBeLessThan(lock);
    expect(lock).toBeLessThan(sourceTenant);
    expect(sourceTenant).toBeLessThan(firstSnapshot);
    expect(firstSnapshot).toBeLessThan(targetTenant);
    expect(targetTenant).toBeLessThan(firstInsert);
  });

  it("refuses a wrong database or branch before any tenant context", async () => {
    for (const identity of [
      { database_name: "other_db", branch_id: "br-soft-dew-bik6lqbt" },
      { database_name: "neondb", branch_id: "br-wrong" },
    ]) {
      const client = new FakeOperatorClient();
      client.identity = identity;
      let caught: unknown;
      try {
        await runOperatorSeed(client, TARGET_ORG, { target: "production" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OperatorStageError);
      expect((caught as OperatorStageError).stage).toBe("identity");
      expect(client.tenantValues()).toEqual([]);
      expect(client.calls.at(-1)?.text).toBe("ROLLBACK");
    }
  });

  it("refuses a conflicting target and rolls back without copying", async () => {
    const client = new FakeOperatorClient();
    client.targetMode = "conflict";
    await expect(runOperatorSeed(client, TARGET_ORG, { target: "production" })).rejects.toBeInstanceOf(
      OperatorConflictError,
    );
    expect(client.calls.at(-1)?.text).toBe("ROLLBACK");
    expect(client.insertCalls()).toHaveLength(0);
  });

  it("treats an exact existing dataset as an idempotent no-op", async () => {
    const client = new FakeOperatorClient();
    client.targetMode = "seeded";
    const result = await runOperatorSeed(client, TARGET_ORG, { target: "production" });
    expect(result).toMatchObject({ alreadySeeded: true, copied: false });
    expect(client.calls.at(-1)?.text).toBe("COMMIT");
    expect(client.insertCalls()).toHaveLength(0);
  });

  it("rolls back when the post-copy reconciliation does not match", async () => {
    const client = new FakeOperatorClient();
    client.targetMode = "drift-after-copy";
    await expect(runOperatorSeed(client, TARGET_ORG, { target: "production" })).rejects.toBeInstanceOf(
      OperatorConflictError,
    );
    expect(client.insertCount).toBeGreaterThan(0);
    expect(client.calls.at(-1)?.text).toBe("ROLLBACK");
  });

  it("refuses the demo company before opening a transaction", async () => {
    const client = new FakeOperatorClient();
    await expect(runOperatorSeed(client, "demo-company", { target: "production" })).rejects.toBeInstanceOf(
      OperatorSeedError,
    );
    expect(client.calls).toHaveLength(0);
  });
});

describe("sameSeedSummary", () => {
  it("compares every field, including the revenue text", () => {
    const demo = DEMO_SUMMARY as unknown as SeedSummary;
    const copy = { ...demo };
    expect(sameSeedSummary(demo, copy)).toBe(true);
    expect(sameSeedSummary(demo, { ...demo, itemRevenue: "0.00" })).toBe(false);
    expect(sameSeedSummary(demo, { ...demo, orders: 1 })).toBe(false);
  });
});

describe("operator CLI failure stages", () => {
  const SECRET_COOKIE = "session=super-secret-cookie-value";
  const SECRET_CONNECTION = "postgresql://user:secret-pass@example.invalid/db";
  const CLI_ENV = {
    STEP07_OPERATOR_COOKIE: SECRET_COOKIE,
    STEP07_WORKER_URL: APPROVED_STEP07_WORKER_ORIGIN,
    STEP07_AUTH_D1_DATABASE: "learn-mcp-step-07-auth",
    AUTH_DB_ID: APPROVED_STEP07_AUTH_DB_ID,
    DATABASE_URL_STEP07_PRODUCTION: SECRET_CONNECTION,
  };
  const CLI_ARGV = ["--target", "production", "--org-id", TARGET_ORG, "--dry-run"];

  function cliClient(
    base: FakeOperatorClient,
    options: {
      failConnect?: Error;
      failQueryOn?: string;
      failQueryError?: Error;
      failRollback?: Error;
    } = {},
  ): OperatorCliClient {
    return {
      query: async (text, values = []) => {
        if (options.failRollback && text === "ROLLBACK") throw options.failRollback;
        if (options.failQueryOn && text.includes(options.failQueryOn)) {
          throw options.failQueryError ?? new Error("raw query failure");
        }
        return base.query(text, values);
      },
      connect: async () => {
        if (options.failConnect) throw options.failConnect;
      },
      end: async () => {},
    };
  }

  function deps(
    overrides: Partial<OperatorCliDependencies> = {},
  ): OperatorCliDependencies {
    return {
      env: CLI_ENV,
      stdout: () => {},
      stderr: () => {},
      createSessionVerifier: () => async () => ({ userId: "operator-1" }),
      createD1Query: () => async () => [],
      authorizeTarget: async ({ orgId }) => ({
        maskedOrgId: maskIdentifier(orgId),
        orgName: "MCP Test 69",
        roles: ["admin"],
        tier: "shared",
        databaseBinding: "HYPERDRIVE",
      }),
      resolveConnection: () => SECRET_CONNECTION,
      createClient: () => cliClient(new FakeOperatorClient()),
      ...overrides,
    };
  }

  async function runCli(
    overrides: Partial<OperatorCliDependencies> = {},
  ): Promise<{ code: number; output: string }> {
    const lines: string[] = [];
    const code = await main(CLI_ARGV, deps({ stderr: (line) => lines.push(line), ...overrides }));
    return { code, output: lines.join("\n") };
  }

  it("reports worker_session without printing the cookie or raw error", async () => {
    const missing = await runCli({
      createSessionVerifier: () => async () => undefined,
    });
    expect(missing.code).toBe(1);
    expect(missing.output).toContain("stage=worker_session");
    expect(missing.output).not.toContain(SECRET_COOKIE);

    const raw = await runCli({
      createSessionVerifier: () => async () => {
        throw new Error(`raw session failure ${SECRET_COOKIE}`);
      },
    });
    expect(raw.code).toBe(1);
    expect(raw.output).toContain("stage=worker_session");
    expect(raw.output).not.toContain("raw session failure");
    expect(raw.output).not.toContain(SECRET_COOKIE);
  });

  it("reports d1_authorization without printing a wrong resource ID or raw error", async () => {
    const wrongId = "c5363e02-a0f0-4705-95c9-b3325cace783";
    const wrongResource = await runCli({
      env: { ...CLI_ENV, AUTH_DB_ID: wrongId },
    });
    expect(wrongResource.code).toBe(1);
    expect(wrongResource.output).toContain("stage=d1_authorization");
    expect(wrongResource.output).not.toContain(wrongId);

    const raw = await runCli({
      authorizeTarget: async () => {
        throw new Error(`raw auth failure SELECT '${TARGET_ORG}'`);
      },
    });
    expect(raw.code).toBe(1);
    expect(raw.output).toContain("stage=d1_authorization");
    expect(raw.output).not.toContain("raw auth failure");
    expect(raw.output).not.toContain(TARGET_ORG);
  });

  it("reports database_connection without printing credentials", async () => {
    const resolveFailure = await runCli({
      resolveConnection: () => {
        throw new Error(SECRET_CONNECTION);
      },
    });
    expect(resolveFailure.code).toBe(1);
    expect(resolveFailure.output).toContain("stage=database_connection");
    expect(resolveFailure.output).not.toContain("secret-pass");

    const connectFailure = await runCli({
      createClient: () =>
        cliClient(new FakeOperatorClient(), {
          failConnect: new Error(SECRET_CONNECTION),
        }),
    });
    expect(connectFailure.code).toBe(1);
    expect(connectFailure.output).toContain("stage=database_connection");
    expect(connectFailure.output).not.toContain("secret-pass");
  });

  it("reports identity before preview and keeps the stage when rollback fails", async () => {
    const base = new FakeOperatorClient();
    base.identity = { database_name: "other_db", branch_id: "br-soft-dew-bik6lqbt" };
    const result = await runCli({
      createClient: () =>
        cliClient(base, { failRollback: new Error("raw rollback secret") }),
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("stage=identity");
    expect(result.output).not.toContain("other_db");
    expect(result.output).not.toContain("br-soft-dew-bik6lqbt");
    expect(result.output).not.toContain("raw rollback secret");
  });

  it("reports preview without printing raw SQL values or the full organization ID", async () => {
    const result = await runCli({
      createClient: () =>
        cliClient(new FakeOperatorClient(), {
          failQueryOn: "AS flat_sales",
          failQueryError: new Error(`raw preview failure ${TARGET_ORG} secret-value`),
        }),
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain("stage=preview");
    expect(result.output).not.toContain("raw preview failure");
    expect(result.output).not.toContain(TARGET_ORG);
    expect(result.output).not.toContain("secret-value");
  });
});
