import { describe, expect, it, vi } from "vitest";
import {
  RLS_IDENTITY_SQL,
  RLS_OPT_IN_VARIABLE,
  RLS_TEST_DATABASE,
  RLS_TEST_ROLE,
  RLS_TEST_URL_VARIABLE,
  RlsTestConfigError,
  assertRlsIdentity,
  isRlsTestEnabled,
  shouldRunRlsSuite,
  openRlsTestClient,
  resolveRlsTestConnection,
  setTenantContext,
  withRlsTestClient,
  withRlsTransaction,
  withSavepoint,
  type RlsQueryResult,
} from "../helpers/rls-test-database";

/**
 * Unit tests for the RLS test harness, all with mocked clients: no database is
 * contacted. The harness itself is the only subject here - no fixtures and no
 * behavioral RLS assertions.
 */

// A fake value with a unique marker, used only to prove it is never echoed.
const FAKE_PASSWORD = "fake-password-never-real";
const VALID_URL = `postgresql://${RLS_TEST_ROLE}:${FAKE_PASSWORD}@127.0.0.1:55432/${RLS_TEST_DATABASE}`;
const OWNER_URL = `postgresql://step07_owner:${FAKE_PASSWORD}@127.0.0.1:55432/${RLS_TEST_DATABASE}`;
const OPT_IN_URL_ENV = {
  [RLS_OPT_IN_VARIABLE]: "true",
  [RLS_TEST_URL_VARIABLE]: VALID_URL,
};

function identityRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    database_name: RLS_TEST_DATABASE,
    current_user: RLS_TEST_ROLE,
    session_user: RLS_TEST_ROLE,
    ...overrides,
  };
}

function fakeClient(
  options: {
    identity?: Record<string, unknown>;
    connectError?: Error;
    endError?: Error;
    failOn?: (text: string) => Error | undefined;
  } = {},
) {
  const calls: Array<{ text: string; values?: unknown[] }> = [];

  const query = vi.fn(
    async (text: string, values?: unknown[]): Promise<RlsQueryResult> => {
      calls.push({ text, values });
      const failure = options.failOn?.(text);
      if (failure) throw failure;
      if (text === RLS_IDENTITY_SQL) {
        return { rows: [options.identity ?? identityRow()] };
      }
      return { rows: [] };
    },
  );
  const connect = vi.fn(async () => {
    if (options.connectError) throw options.connectError;
  });
  const end = vi.fn(async () => {
    if (options.endError) throw options.endError;
  });

  return { client: { query, connect, end }, calls, query, connect, end };
}

function createClientFactory() {
  return vi.fn((_config: { connectionString: string; applicationName: string }) =>
    fakeClient().client,
  );
}

describe("RLS test connection guard", () => {
  it("skips when the opt-in is missing and never touches the URL", async () => {
    const createClient = createClientFactory();

    const client = await openRlsTestClient({ environment: {}, createClient });

    expect(client).toBeNull();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("skips when the opt-in is not exactly true", () => {
    expect(isRlsTestEnabled({ [RLS_OPT_IN_VARIABLE]: "TRUE" })).toBe(false);
    expect(isRlsTestEnabled({ [RLS_OPT_IN_VARIABLE]: "1" })).toBe(false);
    expect(isRlsTestEnabled({ [RLS_OPT_IN_VARIABLE]: "true" })).toBe(true);
    expect(resolveRlsTestConnection({})).toEqual({
      run: false,
      reason: `${RLS_OPT_IN_VARIABLE} is not "true".`,
    });
  });

  it("runs the suite only when the opt-in and the one RLS URL are present", () => {
    expect(shouldRunRlsSuite({})).toBe(false);
    expect(shouldRunRlsSuite({ [RLS_OPT_IN_VARIABLE]: "true" })).toBe(false);
    expect(
      shouldRunRlsSuite({ [RLS_OPT_IN_VARIABLE]: "true", [RLS_TEST_URL_VARIABLE]: "   " }),
    ).toBe(false);
    // A different URL variable never enables the suite.
    expect(
      shouldRunRlsSuite({ [RLS_OPT_IN_VARIABLE]: "true", DATABASE_URL_LOCAL_TEST: VALID_URL }),
    ).toBe(false);
    expect(
      shouldRunRlsSuite({ [RLS_OPT_IN_VARIABLE]: "true", [RLS_TEST_URL_VARIABLE]: VALID_URL }),
    ).toBe(true);
  });

  it("reads no fallback URL when the RLS URL is missing", async () => {    const createClient = createClientFactory();

    await expect(
      openRlsTestClient({
        environment: {
          [RLS_OPT_IN_VARIABLE]: "true",
          DATABASE_URL_LOCAL_TEST: OWNER_URL,
          DATABASE_URL_TEST: OWNER_URL,
        },
        createClient,
      }),
    ).rejects.toThrow(new RlsTestConfigError(`${RLS_TEST_URL_VARIABLE} is missing.`));

    expect(createClient).not.toHaveBeenCalled();
  });

  it("rejects an invalid URL without echoing it", async () => {
    const createClient = createClientFactory();

    const failure = openRlsTestClient({
      environment: {
        [RLS_OPT_IN_VARIABLE]: "true",
        [RLS_TEST_URL_VARIABLE]: `${FAKE_PASSWORD} is not a url`,
      },
      createClient,
    });

    await expect(failure).rejects.toThrow(/is not a valid URL/);
    await expect(failure).rejects.not.toThrow(new RegExp(FAKE_PASSWORD));
    expect(createClient).not.toHaveBeenCalled();
  });

  it.each([
    ["wrong protocol", `mysql://${RLS_TEST_ROLE}:${FAKE_PASSWORD}@127.0.0.1:55432/${RLS_TEST_DATABASE}`],
    ["non-exact loopback name", `postgresql://${RLS_TEST_ROLE}:${FAKE_PASSWORD}@localhost:55432/${RLS_TEST_DATABASE}`],
    ["wrong host", `postgresql://${RLS_TEST_ROLE}:${FAKE_PASSWORD}@10.0.0.1:55432/${RLS_TEST_DATABASE}`],
    ["wrong port", `postgresql://${RLS_TEST_ROLE}:${FAKE_PASSWORD}@127.0.0.1:5432/${RLS_TEST_DATABASE}`],
    ["missing port", `postgresql://${RLS_TEST_ROLE}:${FAKE_PASSWORD}@127.0.0.1/${RLS_TEST_DATABASE}`],
    ["wrong database", `postgresql://${RLS_TEST_ROLE}:${FAKE_PASSWORD}@127.0.0.1:55432/another_database`],
    ["host query parameter", `${VALID_URL}?host=10.0.0.1`],
    ["port query parameter", `${VALID_URL}?port=5432`],
    ["user query parameter", `${VALID_URL}?user=step07_owner`],
    ["any other query parameter", `${VALID_URL}?sslmode=disable`],
    ["fragment", `${VALID_URL}#tenant-a`],
  ])("rejects a %s before connecting", async (_label, url) => {
    const createClient = createClientFactory();

    const failure = openRlsTestClient({
      environment: {
        [RLS_OPT_IN_VARIABLE]: "true",
        [RLS_TEST_URL_VARIABLE]: url,
      },
      createClient,
    });

    await expect(failure).rejects.toBeInstanceOf(RlsTestConfigError);
    await expect(failure).rejects.not.toThrow(new RegExp(FAKE_PASSWORD));
    expect(createClient).not.toHaveBeenCalled();
  });

  it("opens a verified client for the exact target", async () => {
    const fake = fakeClient();
    const createClient = vi.fn(() => fake.client);

    const client = await openRlsTestClient({
      environment: {
        [RLS_OPT_IN_VARIABLE]: "true",
        [RLS_TEST_URL_VARIABLE]: VALID_URL,
      },
      createClient,
    });

    expect(client).toBe(fake.client);
    expect(createClient).toHaveBeenCalledWith({
      connectionString: VALID_URL,
      applicationName: expect.any(String),
    });
    expect(fake.connect).toHaveBeenCalledTimes(1);
    expect(fake.query).toHaveBeenCalledWith(RLS_IDENTITY_SQL);
  });

  it.each([
    ["wrong database", identityRow({ database_name: "postgres" })],
    ["owner as current user", identityRow({ current_user: "step07_owner" })],
    ["owner as both users", identityRow({ current_user: "step07_owner", session_user: "step07_owner" })],
    ["connector as current user", identityRow({ current_user: "mcp_connector" })],
    ["superuser as session user", identityRow({ session_user: "postgres" })],
    ["only the session user matches", identityRow({ current_user: "step07_owner" })],
  ])("rejects a connection with the %s", async (_label, identity) => {
    const fake = fakeClient({ identity });

    await expect(
      openRlsTestClient({
        environment: {
          [RLS_OPT_IN_VARIABLE]: "true",
          [RLS_TEST_URL_VARIABLE]: VALID_URL,
        },
        createClient: () => fake.client,
      }),
    ).rejects.toThrow(/Refusing to run RLS tests/);

    expect(fake.end).toHaveBeenCalledTimes(1);
  });

  it("accepts the exact identity", () => {
    expect(() => assertRlsIdentity(identityRow())).not.toThrow();
  });

  it("wraps a connection failure without the URL or password", async () => {
    const fake = fakeClient({
      connectError: Object.assign(new Error(`could not connect to ${VALID_URL}`), {
        code: "ECONNREFUSED",
      }),
    });

    const failure = openRlsTestClient({
      environment: {
        [RLS_OPT_IN_VARIABLE]: "true",
        [RLS_TEST_URL_VARIABLE]: VALID_URL,
      },
      createClient: () => fake.client,
    });

    await expect(failure).rejects.toThrow(/Could not open the local RLS test connection \(ECONNREFUSED\)/);
    await expect(failure).rejects.not.toThrow(new RegExp(FAKE_PASSWORD));
    await expect(failure).rejects.not.toThrow(/127\.0\.0\.1/);
    expect(fake.end).toHaveBeenCalledTimes(1);
  });
});

describe("client lifecycle", () => {
  it("closes the verified client after a successful callback", async () => {
    const fake = fakeClient();

    const result = await withRlsTestClient(
      { environment: OPT_IN_URL_ENV, createClient: () => fake.client },
      async (client) => {
        expect(client).toBe(fake.client);
        return "done";
      },
    );

    expect(result).toBe("done");
    expect(fake.end).toHaveBeenCalledTimes(1);
  });

  it("closes the client and rethrows after a failed callback", async () => {
    const fake = fakeClient();
    const failure = new Error("test failed");

    await expect(
      withRlsTestClient(
        { environment: OPT_IN_URL_ENV, createClient: () => fake.client },
        async () => {
          throw failure;
        },
      ),
    ).rejects.toBe(failure);

    expect(fake.end).toHaveBeenCalledTimes(1);
  });

  it("aggregates the callback and close errors", async () => {
    const callbackFailure = new Error("test failed");
    const closeFailure = new Error("close failed");
    const fake = fakeClient({ endError: closeFailure });

    const failure = withRlsTestClient(
      { environment: OPT_IN_URL_ENV, createClient: () => fake.client },
      async () => {
        throw callbackFailure;
      },
    );

    await expect(failure).rejects.toBeInstanceOf(AggregateError);
    await expect(failure).rejects.toMatchObject({
      errors: [callbackFailure, closeFailure],
    });
  });

  it("returns null without the opt-in and creates no client", async () => {
    const createClient = createClientFactory();

    await expect(
      withRlsTestClient({ environment: {}, createClient }, async () => "unreachable"),
    ).resolves.toBeNull();
    expect(createClient).not.toHaveBeenCalled();
  });
});

describe("tenant context", () => {
  it("sets the tenant with one parameter and a transaction-local flag", async () => {
    const fake = fakeClient();

    await setTenantContext(fake.client, "org-a");

    expect(fake.calls).toEqual([
      { text: "SELECT set_config('app.tenant_id', $1, true)", values: ["org-a"] },
    ]);
  });

  it("refuses an empty tenant id without querying", async () => {
    const fake = fakeClient();

    await expect(setTenantContext(fake.client, "  ")).rejects.toBeInstanceOf(
      RlsTestConfigError,
    );
    expect(fake.query).not.toHaveBeenCalled();
  });
});

describe("transaction helper", () => {
  it("rolls back after success", async () => {
    const fake = fakeClient();

    const result = await withRlsTransaction(fake.client, async () => "done");

    expect(result).toBe("done");
    expect(fake.calls.map((call) => call.text)).toEqual(["BEGIN", "ROLLBACK"]);
  });

  it("rolls back and rethrows after failure", async () => {
    const fake = fakeClient();
    const failure = new Error("assertion failed");

    await expect(
      withRlsTransaction(fake.client, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(fake.calls.map((call) => call.text)).toEqual(["BEGIN", "ROLLBACK"]);
  });

  it("reports a rollback failure after success", async () => {
    const rollbackFailure = new Error("rollback failed");
    const client = {
      query: vi.fn(async (text: string) => {
        if (text === "ROLLBACK") throw rollbackFailure;
        return { rows: [] };
      }),
    };

    await expect(withRlsTransaction(client, async () => "done")).rejects.toBe(
      rollbackFailure,
    );
  });

  it("keeps both errors when the test and the rollback fail", async () => {
    const testFailure = new Error("test failed");
    const rollbackFailure = new Error("rollback failed");
    const client = {
      query: vi.fn(async (text: string) => {
        if (text === "ROLLBACK") throw rollbackFailure;
        return { rows: [] };
      }),
    };

    const failure = withRlsTransaction(client, async () => {
      throw testFailure;
    });

    await expect(failure).rejects.toBeInstanceOf(AggregateError);
    await expect(failure).rejects.toMatchObject({
      errors: [testFailure, rollbackFailure],
    });
  });
  it("sends no rollback when BEGIN itself fails", async () => {
    const beginFailure = new Error("begin failed");
    const fake = fakeClient({
      failOn: (text) => (text === "BEGIN" ? beginFailure : undefined),
    });
    const work = vi.fn(async () => "done");

    await expect(withRlsTransaction(fake.client, work)).rejects.toBe(beginFailure);

    expect(work).not.toHaveBeenCalled();
    expect(fake.calls.map((call) => call.text)).toEqual(["BEGIN"]);
  });

  it("rolls back when the callback throws a non-Error value", async () => {
    const fake = fakeClient();
    let caught: unknown;

    try {
      await withRlsTransaction(fake.client, async () => {
        throw "plain value";
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe("plain value");
    expect(fake.calls.map((call) => call.text)).toEqual(["BEGIN", "ROLLBACK"]);
  });
});

describe("savepoint helper", () => {
  it("releases the savepoint after success", async () => {
    const fake = fakeClient();

    const result = await withSavepoint(fake.client, "expected_error", async () => 42);

    expect(result).toBe(42);
    expect(fake.calls.map((call) => call.text)).toEqual([
      "SAVEPOINT expected_error",
      "RELEASE SAVEPOINT expected_error",
    ]);
  });

  it("rolls back to the savepoint and rethrows after an expected error", async () => {
    const fake = fakeClient();
    const sqlError = Object.assign(new Error("new row violates row-level security policy"), {
      code: "42501",
    });

    await expect(
      withSavepoint(fake.client, "expected_error", async () => {
        throw sqlError;
      }),
    ).rejects.toBe(sqlError);

    expect(fake.calls.map((call) => call.text)).toEqual([
      "SAVEPOINT expected_error",
      "ROLLBACK TO SAVEPOINT expected_error",
      "RELEASE SAVEPOINT expected_error",
    ]);
  });

  it("rejects an invalid savepoint name without querying", async () => {
    const fake = fakeClient();

    await expect(
      withSavepoint(fake.client, "bad name; DROP TABLE sales.orders", async () => 1),
    ).rejects.toBeInstanceOf(RlsTestConfigError);
    expect(fake.query).not.toHaveBeenCalled();
  });

  it("keeps the original and cleanup errors when rollback to savepoint fails", async () => {
    const original = new Error("original failure");
    const cleanup = new Error("cleanup failure");
    const fake = fakeClient({
      failOn: (text) =>
        text.startsWith("ROLLBACK TO SAVEPOINT") ? cleanup : undefined,
    });

    const failure = withSavepoint(fake.client, "expected_error", async () => {
      throw original;
    });

    await expect(failure).rejects.toBeInstanceOf(AggregateError);
    await expect(failure).rejects.toMatchObject({ errors: [original, cleanup] });
  });
});
