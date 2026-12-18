import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, it } from "node:test";
import type {
  CreatePendingOAuthOrgSelectionInput,
  OAuthOrgSelectionDatabase,
} from "../src/oauth-org-selection-store";

type StoreModule = typeof import("../src/oauth-org-selection-store");

const store = (await import(
  new URL("../src/oauth-org-selection-store.ts", import.meta.url).href
)) as StoreModule;

class SQLiteD1Adapter implements OAuthOrgSelectionDatabase {
  private readonly sqlite: DatabaseSync;

  constructor(sqlite: DatabaseSync) {
    this.sqlite = sqlite;
  }

  prepare(query: string) {
    const sqlite = this.sqlite;
    return {
      bind(...values: unknown[]) {
        const sqlValues = values as unknown as SQLInputValue[];
        return {
          async run() {
            const result = sqlite.prepare(query).run(...sqlValues);
            return { meta: { changes: Number(result.changes) } };
          },
          async first<T = Record<string, unknown>>() {
            const row = sqlite.prepare(query).get(...sqlValues) as T | undefined;
            return row ?? null;
          },
        };
      },
    };
  }
}

const MIGRATIONS = [
  "../migrations/0001_auth_schema.sql",
  "../migrations/0002_personal_organization_unique_index.sql",
  "../migrations/0003_oauth_org_selection.sql",
] as const;

function openDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  const foreignKeys = sqlite.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
  assert.equal(foreignKeys.foreign_keys, 1);
  try {
    for (const path of MIGRATIONS) {
      sqlite.exec(readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8"));
    }
  } catch (error) {
    sqlite.close();
    throw error;
  }
  return { sqlite, database: new SQLiteD1Adapter(sqlite) };
}

function seedFixtures(sqlite: DatabaseSync) {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const insertUser = sqlite.prepare(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
  );
  insertUser.run("user-A", "User A", "user-a@example.test", timestamp, timestamp);
  insertUser.run("user-B", "User B", "user-b@example.test", timestamp, timestamp);

  const insertSession = sqlite.prepare(
    'INSERT INTO "session" ("id", "token", "userId", "expiresAt", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
  );
  insertSession.run("session-A", "session-token-A", "user-A", "2027-01-01", timestamp, timestamp);
  insertSession.run("session-B", "session-token-B", "user-B", "2027-01-01", timestamp, timestamp);

  const insertOrganization = sqlite.prepare(
    'INSERT INTO "organization" ("id", "name", "slug", "createdAt", "isPersonal", "personalOwnerId") VALUES (?, ?, ?, ?, 1, ?)',
  );
  insertOrganization.run("org-A", "Org A", "org-a", timestamp, "user-A");
  insertOrganization.run("org-B", "Org B", "org-b", timestamp, "user-B");
}

const selection: CreatePendingOAuthOrgSelectionInput = {
  flowHash: "fingerprint-A",
  userId: "user-A",
  sessionId: "session-A",
  organizationId: "org-A",
  clientId: "client-A",
  createdAt: 1_000,
  expiresAt: 2_000,
};

async function withDatabase(
  run: (sqlite: DatabaseSync, database: OAuthOrgSelectionDatabase) => Promise<void>,
) {
  const { sqlite, database } = openDatabase();
  try {
    seedFixtures(sqlite);
    await run(sqlite, database);
  } finally {
    sqlite.close();
  }
}

describe("OAuth organization selection store (local SQLite)", () => {
  it("creates a pending selection", async () => {
    await withDatabase(async (_sqlite, database) => {
      const result = await store.createPendingOAuthOrgSelection(database, selection);
      assert.equal(result.ok, true);
      if (result.ok) assert.notEqual(result.id, "");
    });
  });

  it("rejects a duplicate flow hash", async () => {
    await withDatabase(async (_sqlite, database) => {
      await store.createPendingOAuthOrgSelection(database, selection);
      await assert.rejects(
        store.createPendingOAuthOrgSelection(database, selection),
        /UNIQUE constraint failed/i,
      );
    });
  });

  it("successfully consumes a matching unexpired selection", async () => {
    await withDatabase(async (_sqlite, database) => {
      await store.createPendingOAuthOrgSelection(database, selection);
      const result = await store.consumePendingOAuthOrgSelection(database, {
        ...selection,
        now: 1_500,
      });
      assert.equal(result.ok, true);
    });
  });

  it("rejects a second consumption", async () => {
    await withDatabase(async (_sqlite, database) => {
      await store.createPendingOAuthOrgSelection(database, selection);
      const input = { ...selection, now: 1_500 };
      assert.equal((await store.consumePendingOAuthOrgSelection(database, input)).ok, true);
      assert.deepEqual(await store.consumePendingOAuthOrgSelection(database, input), {
        ok: false,
        reason: "not-pending-or-mismatch",
      });
    });
  });

  it("rejects an expired selection", async () => {
    await withDatabase(async (_sqlite, database) => {
      await store.createPendingOAuthOrgSelection(database, selection);
      const result = await store.consumePendingOAuthOrgSelection(database, {
        ...selection,
        now: 2_000,
      });
      assert.deepEqual(result, {
        ok: false,
        reason: "not-pending-or-mismatch",
      });
    });
  });

  it("rejects a future-dated selection with the normal failure result", async () => {
    await withDatabase(async (_sqlite, database) => {
      const futureSelection = { ...selection, createdAt: 1_600, expiresAt: 2_200 };
      await store.createPendingOAuthOrgSelection(database, futureSelection);
      const result = await store.consumePendingOAuthOrgSelection(database, {
        ...futureSelection,
        now: 1_500,
      });
      assert.deepEqual(result, {
        ok: false,
        reason: "not-pending-or-mismatch",
      });
    });
  });

  it("rejects a mismatched flow hash", async () => {
    await withDatabase(async (_sqlite, database) => {
      await store.createPendingOAuthOrgSelection(database, selection);
      const result = await store.consumePendingOAuthOrgSelection(database, {
        ...selection,
        flowHash: "fingerprint-B",
        now: 1_500,
      });
      assert.deepEqual(result, {
        ok: false,
        reason: "not-pending-or-mismatch",
      });
    });
  });

  it("rejects missing user, session, and organization foreign-key targets", async () => {
    await withDatabase(async (_sqlite, database) => {
      await assert.rejects(
        store.createPendingOAuthOrgSelection(database, {
          ...selection,
          flowHash: "invalid-user",
          userId: "missing-user",
        }),
        /FOREIGN KEY constraint failed/i,
      );
      await assert.rejects(
        store.createPendingOAuthOrgSelection(database, {
          ...selection,
          flowHash: "invalid-session",
          sessionId: "missing-session",
        }),
        /FOREIGN KEY constraint failed/i,
      );
      await assert.rejects(
        store.createPendingOAuthOrgSelection(database, {
          ...selection,
          flowHash: "invalid-organization",
          organizationId: "missing-organization",
        }),
        /FOREIGN KEY constraint failed/i,
      );
    });
  });
  it("rejects a mismatched user", async () => {
    await assertMismatch({ userId: "user-B" });
  });

  it("rejects a mismatched session", async () => {
    await assertMismatch({ sessionId: "session-B" });
  });

  it("rejects a mismatched organization", async () => {
    await assertMismatch({ organizationId: "org-B" });
  });

  it("rejects a mismatched OAuth client", async () => {
    await assertMismatch({ clientId: "client-B" });
  });

  it("looks up a matching pending selection without consuming it", async () => {
    await withDatabase(async (_sqlite, database) => {
      await store.createPendingOAuthOrgSelection(database, selection);
      const lookup = {
        flowHash: selection.flowHash,
        userId: selection.userId,
        sessionId: selection.sessionId,
        clientId: selection.clientId,
        now: 1_500,
      };

      assert.deepEqual(await store.findPendingOAuthOrgSelection(database, lookup), {
        ok: true,
        organizationId: "org-A",
      });
      assert.equal(
        (await store.consumePendingOAuthOrgSelection(database, { ...selection, now: 1_500 })).ok,
        true,
      );
    });
  });

  it("rejects lookup of expired or future-dated selections", async () => {
    await withDatabase(async (_sqlite, database) => {
      await store.createPendingOAuthOrgSelection(database, selection);
      await store.createPendingOAuthOrgSelection(database, {
        ...selection,
        flowHash: "future-selection",
        createdAt: 1_600,
        expiresAt: 2_200,
      });

      assert.deepEqual(
        await store.findPendingOAuthOrgSelection(database, {
          flowHash: selection.flowHash,
          userId: selection.userId,
          sessionId: selection.sessionId,
          clientId: selection.clientId,
          now: 2_000,
        }),
        { ok: false, reason: "not-pending-or-mismatch" },
      );
      assert.deepEqual(
        await store.findPendingOAuthOrgSelection(database, {
          flowHash: "future-selection",
          userId: selection.userId,
          sessionId: selection.sessionId,
          clientId: selection.clientId,
          now: 1_500,
        }),
        { ok: false, reason: "not-pending-or-mismatch" },
      );
    });
  });

  it("rejects lookup of a consumed selection", async () => {
    await withDatabase(async (_sqlite, database) => {
      await store.createPendingOAuthOrgSelection(database, selection);
      await store.consumePendingOAuthOrgSelection(database, { ...selection, now: 1_500 });
      assert.deepEqual(
        await store.findPendingOAuthOrgSelection(database, {
          flowHash: selection.flowHash,
          userId: selection.userId,
          sessionId: selection.sessionId,
          clientId: selection.clientId,
          now: 1_500,
        }),
        { ok: false, reason: "not-pending-or-mismatch" },
      );
    });
  });

  it("rejects lookup with a mismatched flow hash", async () => {
    await assertLookupMismatch({ flowHash: "fingerprint-B" });
  });
  it("rejects lookup with a mismatched user", async () => {
    await assertLookupMismatch({ userId: "user-B" });
  });
  it("rejects lookup with a mismatched session", async () => {
    await assertLookupMismatch({ sessionId: "session-B" });
  });
  it("rejects lookup with a mismatched client", async () => {
    await assertLookupMismatch({ clientId: "client-B" });
  });
});

async function assertMismatch(
  override: Partial<Pick<typeof selection, "userId" | "sessionId" | "organizationId" | "clientId">>,
) {
  await withDatabase(async (_sqlite, database) => {
    await store.createPendingOAuthOrgSelection(database, selection);
    const result = await store.consumePendingOAuthOrgSelection(database, {
      ...selection,
      ...override,
      now: 1_500,
    });
    assert.deepEqual(result, {
      ok: false,
      reason: "not-pending-or-mismatch",
    });
  });
}

async function assertLookupMismatch(
  override: Partial<Pick<typeof selection, "flowHash" | "userId" | "sessionId" | "clientId">>,
) {
  await withDatabase(async (_sqlite, database) => {
    await store.createPendingOAuthOrgSelection(database, selection);
    assert.deepEqual(
      await store.findPendingOAuthOrgSelection(database, {
        flowHash: selection.flowHash,
        userId: selection.userId,
        sessionId: selection.sessionId,
        clientId: selection.clientId,
        now: 1_500,
        ...override,
      }),
      { ok: false, reason: "not-pending-or-mismatch" },
    );
  });
}
