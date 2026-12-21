import { describe, expect, it, vi } from "vitest";
import {
  forTenant,
  runTenantTransaction,
  type TenantClientHandle,
} from "../src/db/client";

function fakeQueryClient() {
  const calls: Array<{ text: string; values?: unknown[] }> = [];
  const client = {
    query: vi.fn(async (text: string, values?: unknown[]) => {
      calls.push({ text, values });
      return { rows: [] as Array<Record<string, unknown>> };
    }),
  };
  return { client, calls };
}

describe("runTenantTransaction", () => {
  it("uses BEGIN READ ONLY for reads and BEGIN for writes", async () => {
    const read = fakeQueryClient();
    await runTenantTransaction(
      read.client,
      { orgId: "org-1" },
      async () => undefined,
      { readOnly: true },
    );
    expect(read.calls[0]?.text).toBe("BEGIN READ ONLY");

    const write = fakeQueryClient();
    await runTenantTransaction(write.client, { orgId: "org-1" }, async () => undefined);
    expect(write.calls[0]?.text).toBe("BEGIN");
  });

  it("sets the tenant with parameterized transaction-local SQL", async () => {
    const { client, calls } = fakeQueryClient();

    await runTenantTransaction(client, { orgId: "org-42" }, async () => undefined);

    expect(calls[1]).toEqual({
      text: "SELECT set_config('app.tenant_id', $1, true)",
      values: ["org-42"],
    });
    // No session-level SET, and no non-local set_config.
    expect(calls.some((call) => /^\s*SET\b/i.test(call.text))).toBe(false);
    expect(
      calls.some(
        (call) => call.text.includes("set_config") && !call.text.includes(", true)"),
      ),
    ).toBe(false);
  });

  it("runs every callback query on the same client", async () => {
    const { client, calls } = fakeQueryClient();

    await runTenantTransaction(client, { orgId: "org-1" }, async (transaction) => {
      await transaction.query("SELECT 1");
      await transaction.query("SELECT 2");
    });

    const texts = calls.map((call) => call.text);
    expect(texts).toContain("SELECT 1");
    expect(texts).toContain("SELECT 2");
  });

  it("commits a successful callback", async () => {
    const { client, calls } = fakeQueryClient();

    await expect(
      runTenantTransaction(client, { orgId: "org-1" }, async () => "done"),
    ).resolves.toBe("done");

    expect(calls.map((call) => call.text)).toContain("COMMIT");
    expect(calls.map((call) => call.text)).not.toContain("ROLLBACK");
  });

  it("rolls back and rethrows the callback error", async () => {
    const { client, calls } = fakeQueryClient();
    const failure = new Error("tool failed");

    await expect(
      runTenantTransaction(client, { orgId: "org-1" }, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(calls.map((call) => call.text)).toContain("ROLLBACK");
    expect(calls.map((call) => call.text)).not.toContain("COMMIT");
  });

  it("keeps the original error when rollback also fails", async () => {
    const failure = new Error("tool failed");
    const client = {
      query: vi.fn(async (text: string) => {
        if (text === "ROLLBACK") throw new Error("rollback failed");
        return { rows: [] };
      }),
    };

    await expect(
      runTenantTransaction(client, { orgId: "org-1" }, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });

  it("rejects a missing tenant before any query", async () => {
    const { client, calls } = fakeQueryClient();

    await expect(
      runTenantTransaction(client, { orgId: "   " }, async () => undefined),
    ).rejects.toBeDefined();

    expect(calls).toEqual([]);
  });
});

describe("forTenant", () => {
  function fakeHandle() {
    const { client, calls } = fakeQueryClient();
    const handle: TenantClientHandle = {
      ...client,
      connect: vi.fn(async () => {}),
      end: vi.fn(async () => {}),
      on: vi.fn(),
    };
    return { handle, calls };
  }

  it("connects once and closes the client exactly once", async () => {
    const { handle } = fakeHandle();

    await forTenant("sentinel-connection", { orgId: "org-1" }, async () => undefined, {
      createClient: () => handle,
    });

    expect(handle.connect).toHaveBeenCalledTimes(1);
    expect(handle.end).toHaveBeenCalledTimes(1);
  });

  it("closes the client exactly once after a failure", async () => {
    const { handle } = fakeHandle();

    await expect(
      forTenant(
        "sentinel-connection",
        { orgId: "org-1" },
        async () => {
          throw new Error("boom");
        },
        { createClient: () => handle },
      ),
    ).rejects.toThrow("boom");

    expect(handle.end).toHaveBeenCalledTimes(1);
  });
});
