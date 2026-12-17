import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const LOCAL_AUTH_URL = "http://localhost:8787";

export default defineConfig(({ mode }) => {
	// Vite evaluates this config in "production" mode for a deploy build,
	// "development" for cf dev, and "test" for the Vitest integration.
	// `cf deploy` builds by default, so a real deployment must supply its own
	// public origin instead of baking in someone else's workers.dev URL.
	const configuredAuthUrl = process.env.BETTER_AUTH_URL?.trim();
	if (mode === "production" && !configuredAuthUrl) {
		throw new Error(
			"BETTER_AUTH_URL is required for production deployment. Set it to your Worker's public origin, for example https://<worker>.<subdomain>.workers.dev",
		);
	}

	const authUrl = configuredAuthUrl ?? LOCAL_AUTH_URL;

	return {
		worker: {
			name: "learn-mcp-step-05",
			compatibilityDate: "2026-12-12",
			entrypoint,
			env: {
				BETTER_AUTH_URL: bindings.text(authUrl),
				BETTER_AUTH_SECRET: bindings.secret(),
				DATABASE_URL: bindings.secret(),
				AUTH_DB: bindings.d1({ name: "learn-mcp-step-05-auth" }),
			},
		},
	};
});
