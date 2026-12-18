import { betterAuth } from "better-auth";
import { buildAuthOptions } from "./auth-options";
import { createTenantStore } from "./tenant-store";

/** Create the auth instance from this request's Worker bindings. */
export function createAuth(
  env: Pick<Env, "AUTH_DB" | "BETTER_AUTH_URL" | "BETTER_AUTH_SECRET">,
) {
  return betterAuth({
    ...buildAuthOptions(env.AUTH_DB, env.BETTER_AUTH_URL, createTenantStore(env.AUTH_DB)),
    secret: env.BETTER_AUTH_SECRET,
  });
}
