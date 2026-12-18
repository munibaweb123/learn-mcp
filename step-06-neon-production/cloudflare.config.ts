import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const LOCAL_AUTH_URL = "http://localhost:8787";

// Replace with the Hyperdrive configuration ID from `cf hyperdrive create`.
// It is clearly not a real resource, so it cannot be mistaken for one.
const HYPERDRIVE_ID =
	process.env.HYPERDRIVE_ID ?? "REPLACE_WITH_YOUR_HYPERDRIVE_ID";

// Local development only. The real value comes from
// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE (shell or .env,
// never .dev.vars). The fallback is an obvious placeholder so the local test
// pool can start without pretending to be a real database; nothing in the
// tests ever connects through it.
const LOCAL_HYPERDRIVE_CONNECTION_STRING =
	process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
	"postgres://placeholder:placeholder@127.0.0.1:5432/placeholder";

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
			name: "learn-mcp-step-06",
			compatibilityDate: "2026-12-18",
			entrypoint,
			env: {
				BETTER_AUTH_URL: bindings.text(authUrl),
				BETTER_AUTH_SECRET: bindings.secret(),
				// Query caching must be disabled on the Hyperdrive configuration
				// itself, not here:
				//   cf hyperdrive edit <ID> --caching-disabled
				// A cached result is keyed by query text, not by app.tenant_id, so
				// caching could hand one company another company's rows.
				//
				// Local development reads its connection string from
				// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE (shell
				// or .env, never .dev.vars), as the Hyperdrive docs describe.
				HYPERDRIVE: bindings.hyperdrive({
					id: HYPERDRIVE_ID,
					dev: { connectionString: LOCAL_HYPERDRIVE_CONNECTION_STRING },
				}),
				AUTH_DB: bindings.d1({ name: "learn-mcp-step-06-auth" }),
			},
		},
	};
});
