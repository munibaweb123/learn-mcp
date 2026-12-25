import { requireEligible, type CompanyFlow } from "./company-selection";
import { betterAuth } from "better-auth";
import { buildAuthOptions } from "./auth-options";
import { createTenantStore } from "./tenant-store";

/** Fixed message: it never includes the secret or any part of it. */
const MISSING_AUTH_SECRET =
  "BETTER_AUTH_SECRET is missing or empty. Set it as a Worker secret in production (or in .dev.vars locally) before starting the server.";

/**
 * Validates the Better Auth signing secret. Missing, empty and
 * whitespace-only values fail closed; no fallback secret is generated and the
 * value is never logged or put into the error.
 */
export function requireAuthSecret(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(MISSING_AUTH_SECRET);
  }
  return value;
}

/** Create the auth instance from this request's Worker bindings. */
export function createAuth(
  env: Pick<Env, "AUTH_DB" | "BETTER_AUTH_URL" | "BETTER_AUTH_SECRET">,
  flow?: CompanyFlow,
) {
  return betterAuth({
    ...buildAuthOptions(
      env.AUTH_DB, env.BETTER_AUTH_URL, createTenantStore(env.AUTH_DB), flow,
      (userId, orgId) => requireEligible(env.AUTH_DB, userId, orgId),
    ),
    secret: requireAuthSecret(env.BETTER_AUTH_SECRET),
  });
}
