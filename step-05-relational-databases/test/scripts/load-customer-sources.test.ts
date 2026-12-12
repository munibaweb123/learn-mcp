import { describe, expect, it, vi } from "vitest";
import { createCustomerCandidateKey } from "../../scripts/lib/customer-candidate-key.ts";
import {
  buildCustomerSourcePayload,
  classifyExistingSource,
  LoaderError,
  parseLoaderArgs,
  runLoader,
  type CustomerSourceRow,
  type LoaderArgs,
  type LoaderClient,
} from "../../scripts/load-customer-sources.ts";
import { resolveConnectionString } from "../../scripts/migrate.ts";

const ORG_ID = "org-review";
const SOURCE_ROW: CustomerSourceRow = {
  org_id: ORG_ID,
  line_id: "241",
  customer_name: "  Example User ",
  customer_email: " User@Example.com ",
  customer_city: " Example City ",
  row_id: "241",
};

function fakeClient(options: {
  sourceRows?: CustomerSourceRow[];
  existingByLine?: Record<string, Array<Record<string, unknown>>>;
  insertError?: unknown;
} = {}) {
  const calls: Array<{ text: string; values?: unknown[] }> = [];
  const client: LoaderClient = {
    query: vi.fn(async (text, values) => {
      calls.push({ text, values });

      if (text.includes("FROM staging.sales_lines")) {
        return {
          rows: (options.sourceRows ?? [SOURCE_ROW]) as unknown as Array<
            Record<string, unknown>
          >,
        };
      }
      if (text.includes("FROM identity.identity_sources")) {
        const lineId = String(values?.[1] ?? "");
        return { rows: options.existingByLine?.[lineId] ?? [] };
      }
      if (text.includes("INSERT INTO identity.identity_sources")) {
        if (options.insertError) throw options.insertError;
        return { rows: [] };
      }
      return { rows: [] };
    }),
  };

  return { client, calls };
}

async function runWithClient(
  client: LoaderClient,
  overrides: Partial<LoaderArgs> = {},
) {
  return runLoader(
    { target: "test", orgId: ORG_ID, yes: true, dryRun: false, ...overrides },
    {
      resolveConnection: () => "sentinel-connection",
      openClient: async (_connection, work) => work(client),
      log: () => {},
    },
  );
}

function existingRow(
  payload: ReturnType<typeof buildCustomerSourcePayload>,
  overrides: Record<string, unknown> = {},
) {
  return {
    candidate_key: payload.candidateKey,
    candidate_key_version: payload.candidateKeyVersion,
    display_values: payload.displayValues,
    provenance: payload.provenance,
    ...overrides,
  };
}

describe("customer source loader arguments", () => {
  it("rejects a missing target", () => {
    expect(() => parseLoaderArgs(["--org-id", ORG_ID])).toThrow(LoaderError);
  });

  it("rejects an invalid target", () => {
    expect(() =>
      parseLoaderArgs(["--target", "production", "--org-id", ORG_ID]),
    ).toThrow(LoaderError);
  });

  it("rejects a missing organization", () => {
    expect(() => parseLoaderArgs(["--target", "test"])).toThrow(LoaderError);
  });

  it("rejects an empty or whitespace-only organization", () => {
    expect(() =>
      parseLoaderArgs(["--target", "test", "--org-id", ""]),
    ).toThrow(LoaderError);
    expect(() =>
      parseLoaderArgs(["--target", "test", "--org-id", "   "]),
    ).toThrow(LoaderError);
  });

  it("rejects duplicate target and organization options", () => {
    expect(() =>
      parseLoaderArgs([
        "--target",
        "test",
        "--target",
        "development",
        "--org-id",
        ORG_ID,
      ]),
    ).toThrow(/Duplicate option/);

    expect(() =>
      parseLoaderArgs([
        "--target",
        "test",
        "--org-id",
        ORG_ID,
        "--org-id",
        "org-other",
      ]),
    ).toThrow(/Duplicate option/);
  });

  it("defaults to dry-run and requires --yes for writes", () => {
    expect(parseLoaderArgs(["--target", "test", "--org-id", ORG_ID]).dryRun).toBe(
      true,
    );
    expect(
      parseLoaderArgs(["--target", "test", "--org-id", ORG_ID, "--yes"]).dryRun,
    ).toBe(false);
    expect(
      parseLoaderArgs([
        "--target",
        "test",
        "--org-id",
        ORG_ID,
        "--yes",
        "--dry-run",
      ]).dryRun,
    ).toBe(true);
  });

  it("requires --yes for non-test targets", () => {
    expect(() =>
      parseLoaderArgs(["--target", "development", "--org-id", ORG_ID]),
    ).toThrow(LoaderError);
    expect(
      parseLoaderArgs([
        "--target",
        "development",
        "--org-id",
        ORG_ID,
        "--yes",
      ]).target,
    ).toBe("development");
  });
});

describe("customer source loader target mapping", () => {
  it("uses only DATABASE_URL_TEST for the test target", () => {
    expect(
      resolveConnectionString("test", {
        DATABASE_URL_TEST: "test-only",
        DATABASE_URL: "development-only",
        DATABASE_URL_STEP05: "step-05-only",
      }),
    ).toBe("test-only");
  });

  it("does not fall back when DATABASE_URL_TEST is absent", () => {
    expect(() =>
      resolveConnectionString("test", {
        DATABASE_URL: "development-only",
        DATABASE_URL_STEP05: "step-05-only",
      }),
    ).toThrow();
  });
});

describe("customer source payload", () => {
  it("integrates the candidate-key helper", () => {
    const payload = buildCustomerSourcePayload(SOURCE_ROW);
    const expected = createCustomerCandidateKey({
      name: SOURCE_ROW.customer_name,
      email: SOURCE_ROW.customer_email,
      city: SOURCE_ROW.customer_city,
    });

    expect(payload.candidateKey).toBe(expected.candidateKey);
    expect(payload.candidateKeyVersion).toBe("customer-v1");
  });

  it("preserves display values and stable provenance", () => {
    const payload = buildCustomerSourcePayload(SOURCE_ROW);

    expect(payload.displayValues).toEqual({
      name: "  Example User ",
      email: " User@Example.com ",
      city: " Example City ",
    });
    expect(payload.provenance).toEqual({
      loader: "customer-source-v1",
      source_table: "staging.sales_lines",
      source_line_id: "241",
      flat_sales_row_id: "241",
    });
  });
});

describe("customer source idempotency", () => {
  it("skips an identical existing source", async () => {
    const payload = buildCustomerSourcePayload(SOURCE_ROW);
    const { client } = fakeClient({
      existingByLine: { "241": [existingRow(payload)] },
    });

    await expect(runWithClient(client)).resolves.toEqual({
      scanned: 1,
      inserted: 0,
      skipped: 1,
    });
  });

  it("inserts when no existing source row is found", async () => {
    const { client, calls } = fakeClient();

    await expect(runWithClient(client)).resolves.toEqual({
      scanned: 1,
      inserted: 1,
      skipped: 0,
    });
    expect(
      calls.some((call) => call.text.includes("INSERT INTO identity.identity_sources")),
    ).toBe(true);
  });

  it("aborts without inserting when multiple existing rows match", async () => {
    const payload = buildCustomerSourcePayload(SOURCE_ROW);
    const { client, calls } = fakeClient({
      existingByLine: {
        "241": [existingRow(payload), existingRow(payload)],
      },
    });

    await expect(runWithClient(client)).rejects.toBeInstanceOf(LoaderError);
    expect(
      calls.some((call) => call.text.includes("INSERT INTO identity.identity_sources")),
    ).toBe(false);
  });

  it.each([
    ["display values", { display_values: { name: "Changed" } }],
    ["provenance", { provenance: { source: "changed" } }],
    ["candidate-key version", { candidate_key_version: "customer-v2" }],
    ["candidate key", { candidate_key: "different" }],
  ])("aborts when %s changed", async (_label, override) => {
    const payload = buildCustomerSourcePayload(SOURCE_ROW);
    const { client } = fakeClient({
      existingByLine: { "241": [existingRow(payload, override)] },
    });

    await expect(runWithClient(client)).rejects.toBeInstanceOf(LoaderError);
  });

  it("accounts for every scanned row", async () => {
    const payload = buildCustomerSourcePayload(SOURCE_ROW);
    const secondRow = { ...SOURCE_ROW, line_id: "242", row_id: "242" };
    const { client } = fakeClient({
      sourceRows: [SOURCE_ROW, secondRow],
      existingByLine: { "241": [existingRow(payload)] },
    });

    const summary = await runWithClient(client);
    expect(summary).toEqual({ scanned: 2, inserted: 1, skipped: 1 });
    expect(summary.inserted + summary.skipped).toBe(summary.scanned);
  });

  it("classifies a changed source as a conflict", () => {
    const payload = buildCustomerSourcePayload(SOURCE_ROW);

    expect(
      classifyExistingSource(
        {
          candidateKey: "different",
          candidateKeyVersion: payload.candidateKeyVersion,
          displayValues: payload.displayValues,
          provenance: payload.provenance,
        },
        payload,
      ),
    ).toBe("conflict");
  });
});

describe("customer source SQL safety", () => {
  it("scopes source reads, existing lookups and inserts by organization", async () => {
    const { client, calls } = fakeClient();

    await runWithClient(client);

    const source = calls.find((call) => call.text.includes("FROM staging.sales_lines"));
    const existing = calls.find((call) =>
      call.text.includes("FROM identity.identity_sources"),
    );
    const insert = calls.find((call) =>
      call.text.includes("INSERT INTO identity.identity_sources"),
    );

    expect(source?.text).toContain("WHERE s.org_id = $1");
    expect(source?.values).toEqual([ORG_ID]);
    expect(existing?.values?.[0]).toBe(ORG_ID);
    expect(insert?.values?.[0]).toBe(ORG_ID);
  });

  it("acquires the advisory lock after BEGIN", async () => {
    const { client, calls } = fakeClient();

    await runWithClient(client);

    const begin = calls.findIndex((call) => call.text === "BEGIN");
    const lock = calls.findIndex((call) =>
      call.text.includes("pg_advisory_xact_lock"),
    );
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(lock).toBeGreaterThan(begin);
  });

  it("passes values as parameters, not SQL text", async () => {
    const { client, calls } = fakeClient();

    await runWithClient(client);

    const insert = calls.find((call) =>
      call.text.includes("INSERT INTO identity.identity_sources"),
    );
    expect(insert?.text).toContain("$1");
    expect(insert?.text).not.toContain("Example User");
    expect(insert?.values).toContain(
      JSON.stringify({
        name: "  Example User ",
        email: " User@Example.com ",
        city: " Example City ",
      }),
    );
  });

  it("never updates a source or creates a customer entity", async () => {
    const { client, calls } = fakeClient();

    await runWithClient(client);

    expect(calls.some((call) => /^\s*UPDATE/i.test(call.text))).toBe(false);
    expect(
      calls.some((call) =>
        /\b(INSERT INTO|UPDATE|DELETE FROM)\s+customers\b/i.test(call.text),
      ),
    ).toBe(false);
  });
});

describe("customer source transactions", () => {
  it("rolls back when an insert fails", async () => {
    const { client, calls } = fakeClient({ insertError: new Error("insert failed") });

    await expect(runWithClient(client)).rejects.toThrow();

    expect(calls.some((call) => call.text === "BEGIN")).toBe(true);
    expect(calls.some((call) => call.text === "ROLLBACK")).toBe(true);
    expect(calls.some((call) => call.text === "COMMIT")).toBe(false);
  });

  it("retries one 23505 conflict in a new transaction", async () => {
    const conflict = Object.assign(new Error("unique"), { code: "23505" });
    const first = fakeClient({ insertError: conflict });
    const second = fakeClient();
    let attempts = 0;

    await runLoader(
      { target: "test", orgId: ORG_ID, yes: true, dryRun: false },
      {
        resolveConnection: () => "sentinel-connection",
        openClient: async (_connection, work) => {
          attempts += 1;
          return work(attempts === 1 ? first.client : second.client);
        },
        log: () => {},
      },
    );

    expect(attempts).toBe(2);
    expect(first.calls.some((call) => call.text === "ROLLBACK")).toBe(true);
    expect(first.calls.some((call) => call.text === "COMMIT")).toBe(false);
    expect(second.calls.some((call) => call.text === "COMMIT")).toBe(true);
  });

  it("still fails after the bounded retry for an unrelated unique violation", async () => {
    const conflict = Object.assign(new Error("unique"), {
      code: "23505",
      constraint: "other_unique_constraint",
    });
    let attempts = 0;

    await expect(
      runLoader(
        { target: "test", orgId: ORG_ID, yes: true, dryRun: false },
        {
          resolveConnection: () => "sentinel-connection",
          openClient: async (_connection, work) => {
            attempts += 1;
            return work(fakeClient({ insertError: conflict }).client);
          },
          log: () => {},
        },
      ),
    ).rejects.toThrow();

    expect(attempts).toBe(2);
  });

  it("does not resolve credentials or open a client during dry-run", async () => {
    const resolveConnection = vi.fn(() => {
      throw new Error("credentials should not be read");
    });
    const openClient = vi.fn(async () => {
      throw new Error("client should not be opened");
    });

    await expect(
      runLoader(
        { target: "test", orgId: ORG_ID, yes: false, dryRun: true },
        { resolveConnection, openClient, log: () => {} },
      ),
    ).resolves.toEqual({ scanned: 0, inserted: 0, skipped: 0 });

    expect(resolveConnection).not.toHaveBeenCalled();
    expect(openClient).not.toHaveBeenCalled();
  });
});
