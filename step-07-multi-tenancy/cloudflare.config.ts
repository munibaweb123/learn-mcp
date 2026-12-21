import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { resolveAuthUrl } from "./src/auth-url.ts";
import { optionalResourceId, requireResourceId } from "./src/resource-id.ts";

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

	// Resource IDs are validated identically in every mode. `--mode` is a
	// global cf flag, so mode alone cannot prove this is not a deployment:
	// there is no placeholder branch to fall into. The installed config
	// context exposes only `mode` and `isPreview`, no build/serve signal.
	//
	// IDs are supplied by the shell (never committed):
	//   HYPERDRIVE_SHARED_ID, AUTH_DB_ID, TENANT_CACHE_ID,
	//   HYPERDRIVE_ENT_<n>_ID for each provisioned enterprise slot.
	// Local runs therefore need well-formed, non-Step-06 values too; local
	// Hyperdrive traffic still uses the dev connection string below.
	const sharedHyperdriveId = requireResourceId(
		process.env.HYPERDRIVE_SHARED_ID,
		"HYPERDRIVE_SHARED_ID",
		"hyperdrive",
	);
	const authDbId = requireResourceId(process.env.AUTH_DB_ID, "AUTH_DB_ID", "d1");
	const tenantCacheId = requireResourceId(
		process.env.TENANT_CACHE_ID,
		"TENANT_CACHE_ID",
		"kv",
	);

	// Only provisioned enterprise slots are declared. An absent slot means the
	// binding does not exist in this deployment, and the router must refuse a
	// tenant that names it instead of falling back to the shared database.
	const enterpriseBindings: Record<
		string,
		ReturnType<typeof bindings.hyperdrive>
	> = {};
	for (const slot of [1, 2, 3] as const) {
		const id = optionalResourceId(
			process.env[`HYPERDRIVE_ENT_${slot}_ID`],
			`HYPERDRIVE_ENT_${slot}_ID`,
			"hyperdrive",
		);
		if (!id) continue;

		const localConnectionString =
			process.env[
				`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENT_${slot}`
			];
		enterpriseBindings[`HYPERDRIVE_ENT_${slot}`] = bindings.hyperdrive({
			id,
			...(localConnectionString
				? { dev: { connectionString: localConnectionString } }
				: {}),
		});
	}

	return {
		worker: {
			name: "learn-mcp-step-07",
			compatibilityDate: "2026-12-18",
			entrypoint,
			env: {
				BETTER_AUTH_URL: bindings.text(authUrl),
				BETTER_AUTH_SECRET: bindings.secret(),
				// Query caching must be disabled on each Hyperdrive configuration
				// itself, not here:
				//   cf hyperdrive edit <ID> --caching-disabled
				// A cached result is keyed by query text, not by app.tenant_id, so
				// caching could hand one company another company's rows.
				//
				// Local development reads its connection string from
				// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE (shell
				// or .env, never .dev.vars), as the Hyperdrive docs describe.
				HYPERDRIVE: bindings.hyperdrive({
					id: sharedHyperdriveId,
					dev: { connectionString: LOCAL_HYPERDRIVE_CONNECTION_STRING },
				}),
				...enterpriseBindings,
				AUTH_DB: bindings.d1({
					id: authDbId,
					name: "learn-mcp-step-07-auth",
				}),
				TENANT_CACHE: bindings.kv({ id: tenantCacheId }),
			},
		},
	};
});
