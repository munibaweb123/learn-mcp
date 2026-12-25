import { readFileSync } from "node:fs";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Miniflare can override dev.connectionString from the shell. Pin every
// local endpoint in this Vitest process, including any inherited overrides.
for (const name of ["HYPERDRIVE", "HYPERDRIVE_ENT_1", "HYPERDRIVE_ENT_2", "HYPERDRIVE_ENT_3"]) {
  process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${name}`] =
    `postgres://vitest:vitest@127.0.0.1:1/${name}`;
}

// The auth tests run the real Better Auth instance against the local D1
// database, so they need a signing secret and the project's migrations.
// `readD1Migrations` runs here, in Node; `applyD1Migrations` runs in the tests.
const migrations = await readD1Migrations("./migrations");

// Tests run inside the Workers runtime (Miniflare), configured from cloudflare.config.ts.
export default defineConfig({
  test: {
    // vitest.migrations.config.ts runs migration and operator CLI tests in Node.
    exclude: [
      "test/migrations/**",
      "test/tenancy/postgres.integration.test.ts",
      "test/scripts/**",
      // These run in the Node unit project (vitest.unit.config.ts); keeping
      // them out here avoids executing them twice.
      "test/auth-url.test.ts",
      "test/for-tenant.test.ts",
      "test/sales-server.test.ts",
      "test/sales-store.test.ts",
      "test/settings-cache.test.ts",
      "test/tenant-key.test.ts",
      "test/tenant-router.test.ts",
      "test/tenant-store.test.ts",
      "test/tenant.test.ts",
      "test/update-company-settings.test.ts",
      "**/node_modules/**",
      "**/.git/**",
    ],
  },
  plugins: [
    cloudflareTest({
      config: true,
      miniflare: {
        bindings: {
          TEST_ENTERPRISE_SLOT_1: Boolean(process.env.HYPERDRIVE_ENT_1_ID),
          // Test-only value. The real secret comes from .dev.vars or a Worker secret.
          BETTER_AUTH_SECRET: "test-only-better-auth-secret-for-the-bootcamp-tests",
          CUTOVER_INSTALL: readFileSync("scripts/cutover/install/install.sql", "utf8").trim().split(/(?=CREATE TRIGGER)/),
          CUTOVER_REMOVE: readFileSync("scripts/cutover/remove/remove.sql", "utf8").trim().split(/\r?\n/),
          TEST_MIGRATIONS: migrations,
        },
      },
    }),
  ],
});
