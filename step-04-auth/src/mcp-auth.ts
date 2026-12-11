/**
 * The gate in front of /mcp.
 *
 * `requireMcpAuth` proves that the bearer token was signed by this server, is
 * meant for this MCP resource and has not expired. It says nothing about the
 * company in the token: this module then re-reads the membership from D1, so a
 * removed or demoted user cannot keep using an old token.
 *
 * The company and user always come from the verified token, never from a tool
 * argument (AGENTS.md, "Multi-tenancy").
 */
import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { parseRoles } from "better-auth/plugins/organization";
import type { createAuth } from "./auth";
import { createTenantStore, type TenantStore } from "./tenant-store";

/** The claims `requireMcpAuth` hands to its handler, read defensively. */
export type AccessTokenClaims = { [claim: string]: unknown };

/** The part of the MCP handler this gate needs. */
export type McpFetchHandler = {
  fetch(request: Request, options?: { authInfo?: AuthInfo }): Promise<Response>;
};

export type ProtectMcpDependencies = {
  auth: ReturnType<typeof createAuth>;
  db: D1Database;
  handler: McpFetchHandler;
  /** Canonical MCP resource URL, also the token audience. */
  resource: string;
  /** Injected in tests; by default the store is built from `db`. */
  tenants?: TenantStore;
};

export type ProtectMcp = (
  dependencies: ProtectMcpDependencies,
) => (request: Request) => Promise<Response>;

/** The canonical MCP resource identifier for this origin. */
export function mcpResource(baseURL: string): string {
  return new URL("/mcp", baseURL).toString();
}

/**
 * Same JSON-RPC envelope `requireMcpAuth` uses for its challenges, so a client
 * sees one error shape whether the token or the membership failed.
 */
export function forbiddenJsonRpc(message: string): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    }),
    {
      status: 403,
      headers: { "content-type": "application/json" },
    },
  );
}

function nonEmptyString(claims: AccessTokenClaims, name: string): string | undefined {
  const value = claims[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function bearerToken(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1] ?? "";
}

export function protectMcpRequest(dependencies: ProtectMcpDependencies) {
  const tenants = dependencies.tenants ?? createTenantStore(dependencies.db);

  return requireMcpAuth(
    dependencies.auth,
    async (request, claims) => {
      const accessTokenClaims = claims as AccessTokenClaims;
      const userId = nonEmptyString(accessTokenClaims, "sub");
      const orgId = nonEmptyString(accessTokenClaims, "org_id");

      if (!userId || !orgId) {
        return forbiddenJsonRpc(
          "The access token does not identify a company. Sign in again and choose a company.",
        );
      }

      const memberships = await tenants.findMemberships(userId, orgId);

      // Zero rows: the user was removed, or the company is not theirs.
      // More than one row: the database cannot say which role applies, and
      // guessing would be a privilege decision. Both fail closed.
      if (memberships.length === 0) {
        return forbiddenJsonRpc("You are not a member of this company.");
      }
      if (memberships.length > 1) {
        return forbiddenJsonRpc(
          "Your membership in this company is ambiguous. Contact an administrator.",
        );
      }

      const membership = memberships[0] as { role: string };
      const role = parseRoles(membership.role);
      const grantedScopes =
        typeof accessTokenClaims.scope === "string"
          ? accessTokenClaims.scope.split(" ").filter((scope) => scope.length > 0)
          : [];

      const authInfo: AuthInfo = {
        token: bearerToken(request),
        clientId: nonEmptyString(accessTokenClaims, "azp") ?? "",
        scopes: grantedScopes,
        expiresAt:
          typeof accessTokenClaims.exp === "number" ? accessTokenClaims.exp : undefined,
        resource: new URL(dependencies.resource),
        extra: { userId, orgId, role },
      };

      return dependencies.handler.fetch(request, { authInfo });
    },
    { resource: dependencies.resource },
  );
}
