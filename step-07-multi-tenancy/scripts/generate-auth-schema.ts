import { mkdir, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { getMigrations } from "better-auth/db/migration";
import { buildAuthOptions } from "../src/auth-options.ts";
import type { TenantStore } from "../src/tenant-store.ts";

// Schema generation never runs hooks or token claims, so this store is never
// called. It exists only to satisfy the same configuration the Worker builds.
const tenants: TenantStore = {
  listMemberships: async () => [],
  listCompanies: async () => [],
  listOrganizationMembers: async () => [],
  findMemberRows: async () => [],
  removeMember: async () => false,
  findMemberships: async () => [],
  firstOrganizationId: async () => undefined,
  getOrganizationSettings: async () => undefined,
  updateOrganizationSettings: async () => ({ ok: false, reason: "not-found" }),
  ensurePersonalCompany: async () => ({ ok: false, reason: "unavailable" }),
};

const database = new DatabaseSync(":memory:");

try {
  const config = buildAuthOptions(database, "http://localhost", tenants);
  const migrations = await getMigrations(config);
  const sql = await migrations.compileMigrations();
  const outputPath = resolve("migrations", "0001_auth_schema.sql");

  await mkdir(resolve("migrations"), { recursive: true });
  try {
    await writeFile(outputPath, sql, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
      throw new Error(`Refusing to overwrite existing schema SQL at ${outputPath}; it was not overwritten.`, {
        cause: error,
      });
    }
    throw error;
  }
  console.log(`Wrote schema SQL to ${outputPath}`);
} finally {
  database.close();
}
