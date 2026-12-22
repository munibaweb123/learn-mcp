import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The auth tests run the real Better Auth instance against the local D1
// database, so they need a signing secret and the project's migrations.
// `readD1Migrations` runs here, in Node; `applyD1Migrations` runs in the tests.
const migrations = await readD1Migrations("./migrations");

// Tests run inside the Workers runtime (Miniflare), configured from cloudflare.config.ts.
export default defineConfig({
  test: {
    // Migration-runner tests use Node's filesystem APIs and run in their own
    // Node-environment Vitest config instead.
    exclude: [
      "test/migrations/**",
      "test/scripts/run-0006-isolated.test.ts",
      "test/scripts/load-customer-sources.test.ts",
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
          // Test-only value. The real secret comes from .dev.vars or a Worker secret.
          BETTER_AUTH_SECRET: "test-only-better-auth-secret-for-the-bootcamp-tests",
          TEST_MIGRATIONS: migrations,
        },
      },
    }),
  ],
});
