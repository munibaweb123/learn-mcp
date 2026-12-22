import { defineConfig } from "vitest/config";

// Mocked application and MCP handler tests: plain Node, with no Cloudflare
// plugin, so `cloudflare.config.ts` (and its required deployment resource ids)
// is never loaded. Tests that genuinely need the Workers runtime, D1, KV or
// Miniflare stay in `vitest.config.ts`, and migration/source tests stay in
// `vitest.migrations.config.ts`.
//
// The include list is explicit on purpose: a new test must be classified here
// deliberately, never pulled in by a broad glob.
export default defineConfig({
  test: {
    environment: "node",
    include: [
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
    ],
  },
});
