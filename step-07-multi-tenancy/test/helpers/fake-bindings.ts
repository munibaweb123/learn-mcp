/**
 * Mocked D1 and KV bindings for Node unit tests.
 *
 * These are plain in-memory fakes: they record every SQL statement and KV call
 * so a test can prove what the code tried to do. They are not Miniflare and not
 * the real Cloudflare services, so they prove logic and isolation, never the
 * real runtime's behavior.
 */

export type OrganizationRow = { currency: string; timezone: string };

export type RecordedStatement = { sql: string; params: unknown[] };

export type FakeD1Options = {
  organizations?: Map<string, OrganizationRow>;
  /** Throw from every UPDATE, to simulate a database failure. */
  failUpdates?: boolean;
};

export function createFakeD1(options: FakeD1Options = {}) {
  const organizations = options.organizations ?? new Map<string, OrganizationRow>();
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

              const organizationId = String(params[params.length - 1]);
              const row = organizations.get(organizationId);
              if (!row) return { success: true, meta: { changes: 0 } };

              // Column names come from the statement the store built.
              const columns = [...sql.matchAll(/"(\w+)"\s*=\s*\?/g)].map(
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

  return { database, organizations, statements };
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
