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
import type { createAuth } from "./auth";
import { readIdentityClaims, resolveTenantContext } from "./tenant";
import {
  selectTenantConnection,
  TenantRoutingError,
  type HyperdriveBindings,
} from "./tenant-router";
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
  /** Hyperdrive bindings, so a routing refusal can be answered before the SDK. */
  hyperdrive: HyperdriveBindings;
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
 *
 * 403 is a refusal about the caller; 503 is only for an infrastructure failure
 * (the limiter/registry could not decide), with a generic message.
 */
export function forbiddenJsonRpc(message: string, status: 403 | 503 = 403): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    }),
    {
      status,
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

      // Identity comes only from the claims requireMcpAuth verified. The
      // tenant module then re-checks membership, role and the registry on
      // every request; nothing here reads request parameters or tool args.
      let resolution: Awaited<ReturnType<typeof resolveTenantContext>>;
      try {
        resolution = await resolveTenantContext({
          db: dependencies.db,
          identity: readIdentityClaims(accessTokenClaims),
          memberships: tenants,
        });
      } catch (error) {
        // Infrastructure failure: refuse without details or a fallback.
        console.error(
          "[mcp] tenant resolution failed:",
          error instanceof Error ? error.name : "unknown error",
        );
        return forbiddenJsonRpc(
          "The server could not verify your company right now. Try again.",
          503,
        );
      }

      if (!resolution.ok) return forbiddenJsonRpc(resolution.message);

      // The SDK turns a rejected async factory into its own HTTP 500, so a
      // routing refusal is detected here, where the Worker owns the response.
      // The factory repeats the check as defense in depth. No fallback exists.
      try {
        selectTenantConnection({
          context: resolution.context,
          record: resolution.record,
          env: dependencies.hyperdrive,
        });
      } catch (error) {
        if (error instanceof TenantRoutingError) {
          return forbiddenJsonRpc(
            "The server could not handle this request right now. Try again.",
            503,
          );
        }
        throw error;
      }

      const { orgId, userId, role, tier, membershipId, roleSnapshot } =
        resolution.context;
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
        // The trusted context only: org, user, current role, registry tier,
        // and the exact membership row the role was read from.
        extra: { userId, orgId, role, tier, membershipId, roleSnapshot },
      };

      try {
        return await dependencies.handler.fetch(request, { authInfo });
      } catch (error) {
        // A factory or handler failure is infrastructure, not a tenant
        // decision: refuse generically and never try another destination.
        console.error(
          "[mcp] request handling failed:",
          error instanceof Error ? error.name : "unknown error",
        );
        return forbiddenJsonRpc(
          "The server could not handle this request right now. Try again.",
          503,
        );
      }
    },
    { resource: dependencies.resource },
  );
}
