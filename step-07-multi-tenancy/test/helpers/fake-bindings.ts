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
  /** Membership rows the conditional settings UPDATE can see. */
  members?: MemberRow[];
  /** Registry rows keyed by org id. Defaults to every organization active. */
  tenants?: Map<string, TenantRow>;
  /** Throw from every UPDATE, to simulate a database failure. */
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
            async run() {
              statements.push({ sql, params });

              if (!/^\s*UPDATE\s+"organization"/i.test(sql)) {
                return { success: true, meta: { changes: 0 } };
              }
              if (options.failUpdates) throw new Error("D1 exploded");

              // The store binds settings values first, then the organization,
              // the membership id, the user and the raw role: all parameters.
              const organizationId = String(params[params.length - 4]);
              const membershipId = String(params[params.length - 3]);
              const actorUserId = String(params[params.length - 2]);
              const roleSnapshot = String(params[params.length - 1]);
              const row = organizations.get(organizationId);
              if (!row) return { success: true, meta: { changes: 0 } };

              // Simulates the single EXISTS predicate: the exact membership row
              // must still match organization, user and raw role.
              const actor = members.find(
                (member) =>
                  member.id === membershipId &&
                  member.organizationId === organizationId &&
                  member.userId === actorUserId &&
                  member.role === roleSnapshot,
              );
              const tenant = tenants.get(organizationId);

              if (!actor || tenant?.status !== "active") {
                return { success: true, meta: { changes: 0 } };
              }

              // Column names come from the SET clause the store built.
              const setClause = sql.match(/\bSET\b([\s\S]*?)\bWHERE\b/i)?.[1] ?? "";
              const columns = [...setClause.matchAll(/"(\w+)"\s*=\s*\?/g)].map(
                (match) => match[1],
              );
              columns.forEach((column, index) => {
                if (column === "currency" || column === "timezone") {
                  row[column] = String(params[index]);
                }
              });

              return { success: true, meta: { changes: 1 } };
            },
            async first<T>() {
              statements.push({ sql, params });

              if (/SELECT "currency", "timezone"/.test(sql)) {
                return (organizations.get(String(params[0])) ?? null) as T | null;
              }
              return null as T | null;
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
