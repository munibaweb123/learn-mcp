import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The auth tests run the real Better Auth instance against the local D1
// database, so they need a signing secret and the project's migrations.
// `readD1Migrations` runs here, in Node; `applyD1Migrations` runs in the tests.
const migrations = await readD1Migrations("./migrations");

// Tests run inside the Workers runtime (Miniflare), configured from wrangler.jsonc.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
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
