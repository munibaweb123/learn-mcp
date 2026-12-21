/**
 * Shared setup for the auth tests.
 *
 * Tests run in the Workers runtime against the real Better Auth instance and
 * the local D1 database from wrangler.jsonc. `vitest.config.ts` reads the
 * project's own migrations and passes them in as TEST_MIGRATIONS; nothing here
 * invents a schema or a second database.
 */
import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { createAuth } from "../../src/auth";
import { createTenantStore } from "../../src/tenant-store";

export type D1Migration = { name: string; queries: string[] };

export type AuthFixture = {
  auth: ReturnType<typeof createAuth>;
  userId: string;
  orgId: string;
  email: string;
  password: string;
};

let migration: Promise<void> | undefined;

/** Applies the real migrations once per test file (each file has its own D1). */
export function migrateDatabase(): Promise<void> {
  migration ??= (async () => {
    const migrations = (env as unknown as { TEST_MIGRATIONS?: D1Migration[] }).TEST_MIGRATIONS;
    if (!migrations) throw new Error("TEST_MIGRATIONS is missing from the test bindings");
    await applyD1Migrations(env.AUTH_DB, migrations);
  })();
  return migration;
}

/** Signs up one user, which also runs the personal-company after hook. */
export async function createAuthFixture(): Promise<AuthFixture> {
  await migrateDatabase();

  const auth = createAuth(env);
  const email = `user-${crypto.randomUUID()}@example.test`;
  const password = "correct-horse-battery-staple";

  const { user } = await auth.api.signUpEmail({
    body: { email, password, name: "Test User" },
  });

  const memberships = await createTenantStore(env.AUTH_DB).listMemberships(user.id);
  const orgId = memberships[0]?.organizationId;
  if (!orgId) throw new Error("sign-up did not create a personal company");

  // The MCP gate refuses companies with no registry row. Test companies use
  // the shared tier; nothing here is a production resource.
  const now = Math.floor(Date.now() / 1000);
  await env.AUTH_DB.prepare(
    `INSERT INTO "tenants" ("org_id","tier","database_binding","status","created_at","updated_at")
     VALUES (?, 'shared', 'HYPERDRIVE', 'active', ?, ?)
     ON CONFLICT("org_id") DO NOTHING`,
  )
    .bind(orgId, now, now)
    .run();

  return { auth, userId: user.id, orgId, email, password };
}

/**
 * Mints a real token with the project's own signing key. Claims are explicit,
 * so each test can break exactly one thing (expiry, audience, company).
 */
export async function mintAccessToken(
  fixture: AuthFixture,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  // The OAuth provider issues tokens with this issuer (the auth endpoint base).
  const issuer = (await fixture.auth.$context).baseURL;

  const { token } = await fixture.auth.api.signJWT({
    body: {
      payload: {
        sub: fixture.userId,
        org_id: fixture.orgId,
        azp: "test-client",
        aud: new URL("/mcp", env.BETTER_AUTH_URL).toString(),
        iss: issuer,
        scope: "openid profile",
        iat: now,
        exp: now + 300,
        ...overrides,
      },
    },
  });

  return token;
}

/** A real session cookie, to prove a cookie is never accepted as a bearer token. */
export async function signInCookie(fixture: AuthFixture): Promise<string> {
  const response = await fixture.auth.handler(
    new Request(`${env.BETTER_AUTH_URL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: fixture.email, password: fixture.password }),
    }),
  );

  const cookies = response.headers.getSetCookie();
  if (cookies.length === 0) throw new Error("sign-in returned no session cookie");
  return cookies.map((cookie) => cookie.split(";")[0]).join("; ");
}
