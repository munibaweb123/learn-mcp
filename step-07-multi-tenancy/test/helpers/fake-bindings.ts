/**
 * Mocked D1 and KV bindings for Node unit tests.
 *
 * These are plain in-memory fakes: they record every SQL statement and KV call
 * so a test can prove what the code tried to do. They are not Miniflare and not
 * the real Cloudflare services, so they prove logic and isolation, never the
 * real runtime's behavior.
 */

export type OrganizationRow = { currency: string; timezone: string };

export type MemberRow = {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
};

export type TenantRow = { status: string };

export type RecordedStatement = { sql: string; params: unknown[] };

export type FakeD1Options = {
  organizations?: Map<string, OrganizationRow>;
  /** Membership rows the settings authorization query can see. */
  members?: MemberRow[];
  /** Registry rows keyed by org id. Defaults to every organization active. */
  tenants?: Map<string, TenantRow>;
  /** Throw from the authorization query, to simulate a database failure. */
  failUpdates?: boolean;
};

export function createFakeD1(options: FakeD1Options = {}) {
  const organizations = options.organizations ?? new Map<string, OrganizationRow>();
  const members = options.members ?? [];
  const tenants =
    options.tenants ??
    new Map([...organizations.keys()].map((id) => [id, { status: "active" }]));
  const statements: RecordedStatement[] = [];

  const database = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return {
            async first<T>() {
              statements.push({ sql, params });
              if (/SELECT "currency", "timezone"/.test(sql)) {
                return (organizations.get(String(params[0])) ?? null) as T | null;
              }
              if (!sql.includes("SELECT 1 WHERE EXISTS")) return null;
              if (options.failUpdates) throw new Error("D1 unavailable");
              const [tier, binding, org, id, user, role] = params;
              return tier === "shared" && binding === "HYPERDRIVE" &&
                tenants.get(String(org))?.status === "active" &&
                members.some(m => m.id === id && m.organizationId === org &&
                  m.userId === user && m.role === role) ? {} as T : null;
            },
            async all<T>() {
              statements.push({ sql, params });
              return { results: [] as T[], success: true, meta: {} };
            },
          };
        },
      };
    },
  } as unknown as D1Database;

  return { database, organizations, members, tenants, statements };
}

export type FakeKVOptions = {
  initial?: Record<string, string>;
  /** Throw from every delete, to simulate KV being unavailable. */
  failDeletes?: boolean;
};

export function createFakeKV(options: FakeKVOptions = {}) {
  const values = new Map<string, string>(Object.entries(options.initial ?? {}));
  const gets: string[] = [];
  const puts: Array<{ key: string; value: string; options?: unknown }> = [];
  const deletes: string[] = [];

  const namespace = {
    async get(key: string) {
      gets.push(key);
      return values.get(key) ?? null;
    },
    async put(key: string, value: string, putOptions?: unknown) {
      puts.push({ key, value, options: putOptions });
      values.set(key, value);
    },
    async delete(key: string) {
      if (options.failDeletes) throw new Error("KV delete failed");
      deletes.push(key);
      values.delete(key);
    },
  } as unknown as KVNamespace;

  return { namespace, values, gets, puts, deletes };
}
