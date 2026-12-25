import { describe, expect, it, vi } from "vitest";
import {
  checksumSql,
  MigrationError,
  resolveEnterpriseTargetConfiguration,
  type EnterpriseDatabaseBinding,
  type ExpectedDatabaseIdentity,
  type MigrationFile,
  type MigrationQueryResult,
} from "../../scripts/migrate.ts";
import {
  enumerateAllTenantTargets,
  loadTenantRegistryRows,
  resolveAllTenantTargets,
  runAllTenantMigrations,
  type RegistryRow,
} from "../../scripts/lib/all-tenant-migrations.ts";
import {
  APPROVED_STEP07_AUTH_DB_ID,
  buildCfSubprocessInvocation,
  createCfD1Query,
} from "../../scripts/lib/operator-seed.ts";
import {
  main,
  parseAllTenantMigrationArgs,
} from "../../scripts/migrate-all-tenants.ts";

const MIGRATIONS: MigrationFile[] = [
  {
    filename: "0001_first.sql",
    sql: "SELECT 1;",
    checksum: checksumSql("SELECT 1;"),
  },
  {
    filename: "0002_second.sql",
    sql: "SELECT 2;",
    checksum: checksumSql("SELECT 2;"),
  },
];

const SHARED_URL =
  "postgresql://shared-user:shared-secret@example.invalid/shared";
const ENT1_URL = "postgresql://ent1-user:ent1-secret@example.invalid/ent1";
const ENT2_URL = "postgresql://ent2-user:ent2-secret@example.invalid/ent2";
const ENT3_URL = "postgresql://ent3-user:ent3-secret@example.invalid/ent3";

const SHARED_IDENTITY: ExpectedDatabaseIdentity = {
  database: "neondb",
  branch: "br-jolly-flower-biofip99",
};
const ENT1_IDENTITY: ExpectedDatabaseIdentity = {
  database: "neondb",
  branch: "br-ent-1",
};
const ENT2_IDENTITY: ExpectedDatabaseIdentity = {
  database: "neondb",
  branch: "br-ent-2",
};
const ENT3_IDENTITY: ExpectedDatabaseIdentity = {
  database: "neondb",
  branch: "br-ent-3",
};

function tenantRow(overrides: Partial<RegistryRow> = {}): RegistryRow {
  return {
    org_id: "org-1",
    tier: "shared",
    database_binding: "HYPERDRIVE",
    status: "active",
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

function enterpriseRow(
  binding: EnterpriseDatabaseBinding,
  orgId: string,
  status = "active",
): RegistryRow {
  return tenantRow({
    org_id: orgId,
    tier: "enterprise",
    database_binding: binding,
    status,
  });
}

function developmentEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    DATABASE_URL_STEP07_DEVELOPMENT: SHARED_URL,
    DATABASE_URL_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1: ENT1_URL,
    EXPECTED_DATABASE_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1: ENT1_IDENTITY.database,
    EXPECTED_BRANCH_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1: ENT1_IDENTITY.branch,
    DATABASE_URL_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_2: ENT2_URL,
    EXPECTED_DATABASE_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_2: ENT2_IDENTITY.database,
    EXPECTED_BRANCH_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_2: ENT2_IDENTITY.branch,
    DATABASE_URL_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_3: ENT3_URL,
    EXPECTED_DATABASE_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_3: ENT3_IDENTITY.database,
    EXPECTED_BRANCH_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_3: ENT3_IDENTITY.branch,
    ...overrides,
  };
}

type FakeFingerprint = {
  database: string;
  branch: string;
};

class FakeDatabase {
  readonly calls: Array<{ text: string; values: unknown[] }> = [];
  readonly applied = new Map<string, string>();
  readonly executedSql: string[] = [];
  readonly identity: FakeFingerprint;
  schemaTableExists: boolean;
  closed = false;
  failOnSql?: string;

  constructor(
    identity: FakeFingerprint,
    options: {
      applied?: Array<{ filename: string; checksum: string }>;
      schemaTableExists?: boolean;
      failOnSql?: string;
    } = {},
  ) {
    this.identity = identity;
    this.failOnSql = options.failOnSql;
    for (const row of options.applied ?? []) {
      this.applied.set(row.filename, row.checksum);
    }
    this.schemaTableExists =
      options.schemaTableExists ?? (options.applied?.length ?? 0) > 0;
  }

  query = async (
    text: string,
    values: unknown[] = [],
  ): Promise<MigrationQueryResult> => {
    this.calls.push({ text, values });

    const trimmed = text.trim();
    if (text.includes("current_database()") && text.includes("neon.branch_id")) {
      return {
        rows: [
          {
            database_name: this.identity.database,
            branch_id: this.identity.branch,
          },
        ],
      };
    }
    if (text.includes("to_regclass('schema_migrations')")) {
      return {
        rows: [{ table_name: this.schemaTableExists ? "schema_migrations" : null }],
      };
    }
    if (text.includes('SELECT "filename", "checksum" FROM "schema_migrations"')) {
      if (!this.schemaTableExists) throw new Error("relation does not exist");
      return {
        rows: [...this.applied.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([filename, checksum]) => ({ filename, checksum })),
      };
    }
    if (trimmed.startsWith("CREATE TABLE IF NOT EXISTS schema_migrations")) {
      this.schemaTableExists = true;
      return { rows: [] };
    }
    if (text.includes('SELECT "checksum" FROM "schema_migrations"')) {
      const filename = String(values[0]);
      const checksum = this.applied.get(filename);
      return {
        rows: checksum === undefined ? [] : [{ checksum }],
      };
    }
    if (trimmed.startsWith('INSERT INTO "schema_migrations"')) {
      this.applied.set(String(values[0]), String(values[1]));
      return { rows: [] };
    }
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(trimmed)) {
      return { rows: [] };
    }
    if (
      trimmed.includes("pg_advisory_lock") ||
      trimmed.includes("pg_advisory_xact_lock")
    ) {
      return { rows: [] };
    }
    if (trimmed === this.failOnSql) {
      throw new Error(
        "database failure at postgresql://leaked-secret@host/fail",
      );
    }
    if (trimmed === "SELECT 1;" || trimmed === "SELECT 2;") {
      this.executedSql.push(trimmed);
      return { rows: [] };
    }
    throw new Error(`unexpected SQL in fake database: ${text.slice(0, 60)}`);
  };

  handle(): {
    query: FakeDatabase["query"];
    end: () => Promise<void>;
  } {
    return {
      query: this.query,
      end: async () => {
        this.closed = true;
      },
    };
  }

  hasWriteActivity(): boolean {
    return this.calls.some(
      (call) =>
        call.text.startsWith("CREATE TABLE") ||
        call.text.startsWith('INSERT INTO "schema_migrations"') ||
        call.text === "BEGIN" ||
        call.text === "COMMIT" ||
        call.text === "SELECT 1;" ||
        call.text === "SELECT 2;",
    );
  }

  indexOf(predicate: (text: string) => boolean): number {
    return this.calls.findIndex((call) => predicate(call.text));
  }
}

function connectWith(map: Map<string, FakeDatabase>) {
  return async (connectionString: string) => {
    const database = map.get(connectionString);
    if (!database) {
      throw new Error(
        `connection failed for postgresql://leaked-user:leaked-secret@${connectionString}`,
      );
    }
    return database.handle();
  };
}

function fakeSql(
  databases: Record<string, FakeDatabase>,
): Map<string, FakeDatabase> {
  const map = new Map<string, FakeDatabase>();
  for (const [key, database] of Object.entries(databases)) {
    const url =
      key === "shared" ? SHARED_URL : key === "ent1" ? ENT1_URL : key === "ent2" ? ENT2_URL : ENT3_URL;
    map.set(url, database);
  }
  return map;
}

type StdoutCapture = string[];

function captureLines(): { lines: StdoutCapture; log: (line: string) => void } {
  const lines: StdoutCapture = [];
  return { lines, log: (line: string) => lines.push(line) };
}

describe("enterprise target allowlist mapping", () => {
  it("maps HYPERDRIVE_ENT_1 through HYPERDRIVE_ENT_3 explicitly", () => {
    const env = developmentEnv();

    for (const [binding, expectedUrl, expectedIdentity] of [
      ["HYPERDRIVE_ENT_1", ENT1_URL, ENT1_IDENTITY],
      ["HYPERDRIVE_ENT_2", ENT2_URL, ENT2_IDENTITY],
      ["HYPERDRIVE_ENT_3", ENT3_URL, ENT3_IDENTITY],
    ] as const) {
      const config = resolveEnterpriseTargetConfiguration(binding, "development", env);
      expect(config.connectionString).toBe(expectedUrl);
      expect(config.expectedIdentity).toEqual(expectedIdentity);
    }
  });

  it("rejects unknown enterprise bindings and incomplete expected identities", () => {
    expect(() =>
      resolveEnterpriseTargetConfiguration(
        "HYPERDRIVE_ENT_4" as EnterpriseDatabaseBinding,
        "development",
        developmentEnv(),
      ),
    ).toThrow(MigrationError);

    expect(() =>
      resolveEnterpriseTargetConfiguration(
        "HYPERDRIVE_ENT_1",
        "development",
        developmentEnv({
          EXPECTED_BRANCH_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1: "   ",
        }),
      ),
    ).toThrow(/expected database identity/);
  });

  it("never falls back to another environment or slot variable", () => {
    const productionOnly = {
      DATABASE_URL_STEP07_PRODUCTION: SHARED_URL,
      DATABASE_URL_STEP07_PRODUCTION_HYPERDRIVE_ENT_1: ENT1_URL,
      EXPECTED_DATABASE_STEP07_PRODUCTION_HYPERDRIVE_ENT_1: "neondb",
      EXPECTED_BRANCH_STEP07_PRODUCTION_HYPERDRIVE_ENT_1: "br-ent-1",
    };

    expect(() =>
      resolveEnterpriseTargetConfiguration(
        "HYPERDRIVE_ENT_1",
        "development",
        productionOnly,
      ),
    ).toThrow(/No connection string/);
    expect(() =>
      resolveEnterpriseTargetConfiguration(
        "HYPERDRIVE_ENT_2",
        "production",
        productionOnly,
      ),
    ).toThrow(/No connection string/);
  });
});

describe("registry-driven all-tenant enumeration", () => {
  it("passes the registry SELECT through the Windows cf.cmd guard as one argument", async () => {
    const runner = vi.fn(async (command: string, args: string[]) => {
      const invocation = buildCfSubprocessInvocation(command, args, { platform: "win32" });
      expect(invocation.args.at(-1)).toContain(
        '"SELECT org_id, tier, database_binding, status, created_at, updated_at FROM tenants ORDER BY database_binding, org_id"',
      );
      return JSON.stringify([{ success: true, results: [] }]);
    });
    const query = createCfD1Query("learn-mcp-step-07-auth", APPROVED_STEP07_AUTH_DB_ID, runner);
    await expect(loadTenantRegistryRows(query)).resolves.toEqual([]);
    expect(runner).toHaveBeenCalledOnce();
  });

  it("includes shared and only active enterprise slots in allowlisted order", () => {
    const targets = enumerateAllTenantTargets([
      tenantRow(),
      enterpriseRow("HYPERDRIVE_ENT_2", "org-ent-2"),
      enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-1", "suspended"),
      enterpriseRow("HYPERDRIVE_ENT_3", "org-ent-3"),
    ]);

    expect(targets).toEqual([
      { kind: "shared", binding: "HYPERDRIVE" },
      { kind: "enterprise", binding: "HYPERDRIVE_ENT_2" },
      { kind: "enterprise", binding: "HYPERDRIVE_ENT_3" },
    ]);
  });

  it("rejects duplicate active enterprise bindings from the registry", () => {
    expect(() =>
      enumerateAllTenantTargets([
        tenantRow(),
        enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-a"),
        enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-b"),
      ]),
    ).toThrow(/Duplicate active enterprise database target/);
  });

  it("resolves missing credentials per target without echoing values", () => {
    const specs = enumerateAllTenantTargets([
      tenantRow(),
      enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-1"),
    ]);
    const resolutions = resolveAllTenantTargets(
      specs,
      "development",
      developmentEnv({
        DATABASE_URL_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1: undefined,
      }),
    );

    expect(resolutions[0]?.ok).toBe(true);
    expect(resolutions[1]?.ok).toBe(false);
    if (resolutions[1] && !resolutions[1].ok) {
      expect(resolutions[1].error).toMatch(/No connection string is configured/);
      expect(resolutions[1].error).not.toContain("ent1-secret");
    }
  });
});

describe("all-tenant migration execution", () => {
  it("preflights every target before any writes and succeeds", async () => {
    const shared = new FakeDatabase(SHARED_IDENTITY);
    const ent1 = new FakeDatabase(ENT1_IDENTITY);
    const ent2 = new FakeDatabase(ENT2_IDENTITY);
    const output = captureLines();

    const result = await runAllTenantMigrations(
      { environment: "development", yes: true, dryRun: false, confirmProduction: false },
      {
        env: developmentEnv(),
        loadMigrations: async () => MIGRATIONS,
        loadRegistryRows: async () => [
          tenantRow(),
          enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-1"),
          enterpriseRow("HYPERDRIVE_ENT_2", "org-ent-2"),
        ],
        connect: connectWith(
          fakeSql({ shared, ent1, ent2 }),
        ),
        log: output.log,
      },
    );

    expect(result.ok).toBe(true);
    expect(result.results.map((item) => [item.binding, item.status])).toEqual([
      ["HYPERDRIVE", "OK"],
      ["HYPERDRIVE_ENT_1", "OK"],
      ["HYPERDRIVE_ENT_2", "OK"],
    ]);
    for (const database of [shared, ent1, ent2]) {
      expect([...database.applied.keys()]).toEqual([
        "0001_first.sql",
        "0002_second.sql",
      ]);
      expect(database.closed).toBe(true);
      expect(database.executedSql).toEqual(["SELECT 1;", "SELECT 2;"]);
      expect(
        database.indexOf((text) => text.includes("pg_advisory_lock")),
      ).toBeGreaterThanOrEqual(0);
      expect(database.calls.map((call) => call.text)).toContain("COMMIT");
    }

    const lastPreflight = Math.max(
      ...([shared, ent1, ent2].map((database) =>
        database.indexOf((text) => text.includes("to_regclass")),
      )),
    );
    const firstWrite = Math.min(
      ...[shared, ent1, ent2].flatMap((database) =>
        database.calls
          .map((call, index) =>
            call.text.startsWith("CREATE TABLE") ||
            call.text === "BEGIN" ||
            call.text === "SELECT 1;" ||
            call.text === "SELECT 2;"
              ? index
              : -1,
          )
          .filter((index) => index >= 0),
      ),
    );
    expect(firstWrite).toBeGreaterThan(lastPreflight);

    const text = output.lines.join("\n");
    expect(text).toContain("RESULT HYPERDRIVE (shared): OK");
    expect(text).toContain("RESULT HYPERDRIVE_ENT_1 (enterprise): OK");
    expect(text).toContain("RESULT HYPERDRIVE_ENT_2 (enterprise): OK");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("example.invalid");
  });

  it("rejects a wrong target identity before any target writes", async () => {
    const shared = new FakeDatabase(SHARED_IDENTITY);
    const ent1 = new FakeDatabase({
      database: "neondb",
      branch: "br-wrong-secret-branch",
    });
    const output = captureLines();

    const result = await runAllTenantMigrations(
      { environment: "development", yes: true, dryRun: false, confirmProduction: false },
      {
        env: developmentEnv(),
        loadMigrations: async () => MIGRATIONS,
        loadRegistryRows: async () => [
          tenantRow(),
          enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-1"),
        ],
        connect: connectWith(fakeSql({ shared, ent1 })),
        log: output.log,
      },
    );

    expect(result.ok).toBe(false);
    expect(result.results).toEqual([
      expect.objectContaining({ binding: "HYPERDRIVE", status: "NOT_ATTEMPTED" }),
      expect.objectContaining({
        binding: "HYPERDRIVE_ENT_1",
        status: "FAILED",
        failure: expect.stringMatching(/connected branch did not match/),
      }),
    ]);
    expect(shared.hasWriteActivity()).toBe(false);
    expect(ent1.hasWriteActivity()).toBe(false);
    const text = output.lines.join("\n");
    expect(text).not.toContain("br-wrong-secret-branch");
    expect(text).not.toContain("secret");
  });

  it("rejects duplicate connection targets before connecting", async () => {
    const connect = vi.fn();
    const output = captureLines();
    const env = developmentEnv({
      DATABASE_URL_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1: SHARED_URL,
    });

    const result = await runAllTenantMigrations(
      { environment: "development", yes: true, dryRun: false, confirmProduction: false },
      {
        env,
        loadMigrations: async () => MIGRATIONS,
        loadRegistryRows: async () => [
          tenantRow(),
          enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-1"),
        ],
        connect,
        log: output.log,
      },
    );

    expect(result.ok).toBe(false);
    expect(result.results.every((item) => item.status === "FAILED")).toBe(true);
    expect(result.results[0]?.failure).toMatch(/Duplicate database target/);
    expect(connect).not.toHaveBeenCalled();
    expect(output.lines.join("\n")).not.toContain("shared-secret");
  });

  it("rejects duplicate probed database identities even through different URLs", async () => {
    const shared = new FakeDatabase(SHARED_IDENTITY);
    const ent1 = new FakeDatabase(SHARED_IDENTITY);
    const output = captureLines();

    const result = await runAllTenantMigrations(
      { environment: "development", yes: true, dryRun: false, confirmProduction: false },
      {
        env: developmentEnv({
          EXPECTED_BRANCH_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1:
            SHARED_IDENTITY.branch,
        }),
        loadMigrations: async () => MIGRATIONS,
        loadRegistryRows: async () => [
          tenantRow(),
          enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-1"),
        ],
        connect: connectWith(fakeSql({ shared, ent1 })),
        log: output.log,
      },
    );

    expect(result.ok).toBe(false);
    expect(result.results[0]?.failure).toMatch(/Duplicate database target identity/);
    expect(result.results[1]?.failure).toMatch(/Duplicate database target identity/);
    expect(shared.hasWriteActivity()).toBe(false);
    expect(ent1.hasWriteActivity()).toBe(false);
  });

  it("fails safely when an active enterprise target has missing credentials", async () => {
    const connect = vi.fn();
    const output = captureLines();

    const result = await runAllTenantMigrations(
      { environment: "development", yes: true, dryRun: false, confirmProduction: false },
      {
        env: developmentEnv({
          DATABASE_URL_STEP07_DEVELOPMENT_HYPERDRIVE_ENT_1: "   ",
        }),
        loadMigrations: async () => MIGRATIONS,
        loadRegistryRows: async () => [
          tenantRow(),
          enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-1"),
        ],
        connect,
        log: output.log,
      },
    );

    expect(result.ok).toBe(false);
    expect(result.results).toEqual([
      expect.objectContaining({ binding: "HYPERDRIVE", status: "NOT_ATTEMPTED" }),
      expect.objectContaining({
        binding: "HYPERDRIVE_ENT_1",
        status: "FAILED",
        failure: expect.stringMatching(/No connection string is configured/),
      }),
    ]);
    expect(connect).not.toHaveBeenCalled();
    expect(output.lines.join("\n")).not.toContain("secret");
  });

  it("aborts all writes when any database is unreachable", async () => {
    const shared = new FakeDatabase(SHARED_IDENTITY);
    const output = captureLines();
    const map = fakeSql({ shared });

    const result = await runAllTenantMigrations(
      { environment: "development", yes: true, dryRun: false, confirmProduction: false },
      {
        env: developmentEnv(),
        loadMigrations: async () => MIGRATIONS,
        loadRegistryRows: async () => [
          tenantRow(),
          enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-1"),
        ],
        connect: connectWith(map),
        log: output.log,
      },
    );

    expect(result.ok).toBe(false);
    expect(result.results).toEqual([
      expect.objectContaining({ binding: "HYPERDRIVE", status: "NOT_ATTEMPTED" }),
      expect.objectContaining({
        binding: "HYPERDRIVE_ENT_1",
        status: "FAILED",
        failure: expect.stringMatching(/Could not connect/),
      }),
    ]);
    expect(shared.hasWriteActivity()).toBe(false);
    const text = output.lines.join("\n");
    expect(text).not.toContain("leaked-secret");
    expect(text).not.toContain("example.invalid");
  });

  it("aborts all writes on checksum drift in a preflight ledger", async () => {
    const shared = new FakeDatabase(SHARED_IDENTITY);
    const ent1 = new FakeDatabase(ENT1_IDENTITY, {
      applied: [
        { filename: "0001_first.sql", checksum: "changed-checksum" },
      ],
      schemaTableExists: true,
    });
    const output = captureLines();

    const result = await runAllTenantMigrations(
      { environment: "development", yes: true, dryRun: false, confirmProduction: false },
      {
        env: developmentEnv(),
        loadMigrations: async () => MIGRATIONS,
        loadRegistryRows: async () => [
          tenantRow(),
          enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-1"),
        ],
        connect: connectWith(fakeSql({ shared, ent1 })),
        log: output.log,
      },
    );

    expect(result.ok).toBe(false);
    expect(result.results[0]).toEqual(
      expect.objectContaining({ binding: "HYPERDRIVE", status: "NOT_ATTEMPTED" }),
    );
    expect(result.results[1]).toEqual(
      expect.objectContaining({
        binding: "HYPERDRIVE_ENT_1",
        status: "FAILED",
        failure: expect.stringMatching(/changed after it was applied/),
      }),
    );
    expect(shared.hasWriteActivity()).toBe(false);
    expect(ent1.hasWriteActivity()).toBe(false);
  });

  it("is idempotent on a second run and does not re-execute migrations", async () => {
    const shared = new FakeDatabase(SHARED_IDENTITY);
    const ent1 = new FakeDatabase(ENT1_IDENTITY);
    const map = fakeSql({ shared, ent1 });
    const run = async () =>
      runAllTenantMigrations(
        { environment: "development", yes: true, dryRun: false, confirmProduction: false },
        {
          env: developmentEnv(),
          loadMigrations: async () => MIGRATIONS,
          loadRegistryRows: async () => [
            tenantRow(),
            enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-1"),
          ],
          connect: connectWith(map),
          log: () => {},
        },
      );

    const first = await run();
    expect(first.ok).toBe(true);
    expect(shared.executedSql).toHaveLength(2);
    expect(ent1.executedSql).toHaveLength(2);
    const firstAppliedShared = [...shared.applied.entries()];

    const second = await run();
    expect(second.ok).toBe(true);
    expect(second.results.map((item) => item.applied)).toEqual([[], []]);
    expect(second.results.map((item) => item.skipped)).toEqual([
      ["0001_first.sql", "0002_second.sql"],
      ["0001_first.sql", "0002_second.sql"],
    ]);
    expect(shared.executedSql).toHaveLength(2);
    expect(ent1.executedSql).toHaveLength(2);
    expect([...shared.applied.entries()]).toEqual(firstAppliedShared);
  });

  it("reports a safe partial failure during apply with per-database results", async () => {
    const shared = new FakeDatabase(SHARED_IDENTITY);
    const ent1 = new FakeDatabase(ENT1_IDENTITY, { failOnSql: "SELECT 2;" });
    const output = captureLines();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const result = await runAllTenantMigrations(
        { environment: "development", yes: true, dryRun: false, confirmProduction: false },
        {
          env: developmentEnv(),
          loadMigrations: async () => MIGRATIONS,
          loadRegistryRows: async () => [
            tenantRow(),
            enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-1"),
          ],
          connect: connectWith(fakeSql({ shared, ent1 })),
          log: output.log,
        },
      );

      expect(result.ok).toBe(false);
      expect(result.results).toEqual([
        expect.objectContaining({
          binding: "HYPERDRIVE",
          status: "OK",
          applied: ["0001_first.sql", "0002_second.sql"],
        }),
        expect.objectContaining({
          binding: "HYPERDRIVE_ENT_1",
          status: "FAILED",
          applied: ["0001_first.sql"],
          failure: "Migration 0002_second.sql failed and was rolled back.",
        }),
      ]);
      expect([...ent1.applied.keys()]).toEqual(["0001_first.sql"]);
      const text = output.lines.join("\n");
      expect(text).toContain("RESULT HYPERDRIVE (shared): OK");
      expect(text).toContain("RESULT HYPERDRIVE_ENT_1 (enterprise): FAILED");
      expect(text).not.toContain("leaked-secret");
      expect(text).not.toContain("postgresql://");
    } finally {
      consoleError.mockRestore();
    }
  });

  it("dry run lists discovered targets without resolving credentials or connecting", async () => {
    const connect = vi.fn();
    const output = captureLines();

    const result = await runAllTenantMigrations(
      { environment: "production", yes: false, dryRun: true, confirmProduction: false },
      {
        env: {},
        loadMigrations: async () => MIGRATIONS,
        loadRegistryRows: async () => [
          tenantRow(),
          enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-1"),
        ],
        connect,
        log: output.log,
      },
    );

    expect(result.ok).toBe(true);
    expect(result.results.map((item) => item.status)).toEqual([
      "DRY_RUN",
      "DRY_RUN",
    ]);
    expect(connect).not.toHaveBeenCalled();
    const text = output.lines.join("\n");
    expect(text).toContain("DRY RUN 0001_first.sql");
    expect(text).toContain("Target HYPERDRIVE_ENT_1 (enterprise)");
  });
});

describe("all-tenant CLI arguments", () => {
  it("requires --yes and production confirmation for writes", () => {
    expect(() =>
      parseAllTenantMigrationArgs(["--target", "development"]),
    ).toThrow(/requires --yes/);
    expect(() =>
      parseAllTenantMigrationArgs(["--target", "production", "--yes"]),
    ).toThrow(/--confirm-production/);
    expect(
      parseAllTenantMigrationArgs([
        "--target",
        "production",
        "--yes",
        "--confirm-production",
      ]),
    ).toEqual({
      environment: "production",
      yes: true,
      dryRun: false,
      confirmProduction: true,
    });
    expect(
      parseAllTenantMigrationArgs(["--target", "production", "--dry-run"]),
    ).toEqual({
      environment: "production",
      yes: false,
      dryRun: true,
      confirmProduction: false,
    });
  });

  it("rejects unknown targets without echoing the supplied value", () => {
    const supplied = "postgresql://should-never-appear";
    let message = "";
    try {
      parseAllTenantMigrationArgs(["--target", supplied]);
    } catch (error) {
      expect(error).toBeInstanceOf(MigrationError);
      message = (error as Error).message;
    }
    expect(message).toContain("Unknown all-tenant migration target");
    expect(message).not.toContain(supplied);
  });

  it("returns exit code 0 for CLI dry-run and 1 for an unresolved configuration", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const connect = vi.fn();

    const dryRunCode = await main(
      ["--target", "development", "--dry-run"],
      {
        env: {},
        loadMigrations: async () => MIGRATIONS,
        loadRegistryRows: async () => [
          tenantRow(),
          enterpriseRow("HYPERDRIVE_ENT_1", "org-ent-1"),
        ],
        connect,
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      },
    );

    expect(dryRunCode).toBe(0);
    expect(connect).not.toHaveBeenCalled();
    expect(stdout.join("\n")).toContain("Target HYPERDRIVE_ENT_1 (enterprise)");

    const missingCode = await main(
      ["--target", "development", "--yes"],
      {
        env: {},
        loadMigrations: async () => MIGRATIONS,
        loadRegistryRows: async () => [tenantRow()],
        connect,
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      },
    );

    expect(missingCode).toBe(1);
    expect(connect).not.toHaveBeenCalled();
    expect(stdout.join("\n")).toContain("No connection string is configured");
    expect(stdout.join("\n")).not.toContain("secret");
  });
});
