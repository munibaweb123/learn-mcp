import { defineConfig } from "vitest/config";

// The migration runner is a Node.js script, not Worker code. Keep its unit
// tests out of the Workers runtime so they can use Node's filesystem APIs.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/migrations/**/*.test.ts", "test/scripts/**/*.test.ts"],
  },
});
