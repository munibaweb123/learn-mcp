import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { resolveAuthUrl } from "./src/auth-url.ts";

// The approved Step 06 Hyperdrive configuration
// (learn-mcp-step-06-hyperdrive). An environment that needs a different
// config can still override it with HYPERDRIVE_ID.
const HYPERDRIVE_ID =
	process.env.HYPERDRIVE_ID ?? "f2bc759677334e1da547f1eddca51f80";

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
	// Production requires a safe public HTTPS origin; local development keeps
	// the http://localhost:8787 fallback (see src/auth-url.ts).
	const authUrl = resolveAuthUrl(process.env.BETTER_AUTH_URL, mode === "production");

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
				AUTH_DB: bindings.d1({
					id: "c5363e02-a0f0-4705-95c9-b3325cace783",
					name: "learn-mcp-step-06-auth",
				}),
			},
		},
	};
});
