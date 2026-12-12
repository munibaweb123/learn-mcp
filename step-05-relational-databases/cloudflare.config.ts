import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-12",
		entrypoint,
		env: {
			BETTER_AUTH_URL: bindings.text(
				"https://learn-mcp-step-05.shonni-munni.workers.dev",
			),
			BETTER_AUTH_SECRET: bindings.secret(),
			DATABASE_URL: bindings.secret(),
			AUTH_DB: bindings.d1({ name: "learn-mcp-step-05-auth" }),
			NOTES: bindings.kv(),
		},
	},
});
