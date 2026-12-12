import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createWorkerFetch } from "../src/index";

type AuthFactory = NonNullable<Parameters<typeof createWorkerFetch>[0]>;
type McpHandler = NonNullable<Parameters<typeof createWorkerFetch>[1]>;
type Protect = NonNullable<Parameters<typeof createWorkerFetch>[2]>;

function fakeAuthFactory(authHandler: (request: Request) => Promise<Response>): AuthFactory {
  return vi.fn(() => ({ handler: authHandler })) as unknown as AuthFactory;
}

function fakeMcpHandler(response: Response = new Response("mcp")): McpHandler {
  return Object.assign(vi.fn(async () => response), {
    fetch: vi.fn(async () => response),
    notify: {
      resourcesChanged: vi.fn(),
      toolsChanged: vi.fn(),
      promptsChanged: vi.fn(),
      resourceUpdated: vi.fn(),
    },
  }) as unknown as McpHandler;
}

describe("Worker request routing", () => {
  it.each(["/api/auth", "/api/auth/get-session"])(
    "routes %s to Better Auth and preserves its response",
    async (path) => {
      const authResponse = new Response("auth response", {
        status: 302,
        headers: {
          location: "https://login.example.test/continue",
          "set-cookie": "better-auth.session_token=test; HttpOnly; Secure; SameSite=Lax",
        },
      });
      const authHandler = vi.fn(async (_request: Request) => authResponse);
      const authFactory = fakeAuthFactory(authHandler);
      const mcpHandler = fakeMcpHandler();
      const protect = vi.fn() as unknown as Protect;
      const fetch = createWorkerFetch(authFactory, mcpHandler, protect);

      const request = new Request(`https://learn-mcp-step-04.example.test${path}`, {
        headers: {
          authorization: "Bearer incoming-access-token",
          cookie: "better-auth.session_token=incoming; theme=dark",
          origin: "https://client.example.test",
        },
      });

      const response = await fetch(request, env, {} as ExecutionContext);

      expect(authFactory).toHaveBeenCalledOnce();
      expect(authHandler).toHaveBeenCalledOnce();
      expect(authHandler).toHaveBeenCalledWith(request);
      expect(authHandler.mock.calls[0]?.[0]).toBe(request);
      expect(authHandler.mock.calls[0]?.[0].headers.get("authorization")).toBe(
        "Bearer incoming-access-token",
      );
      expect(authHandler.mock.calls[0]?.[0].headers.get("cookie")).toBe(
        "better-auth.session_token=incoming; theme=dark",
      );
      expect(authHandler.mock.calls[0]?.[0].headers.get("origin")).toBe(
        "https://client.example.test",
      );
      expect(protect).not.toHaveBeenCalled();
      expect(response).toBe(authResponse);
      expect(response.headers.get("location")).toBe("https://login.example.test/continue");
      expect(response.headers.get("set-cookie")).toContain("better-auth.session_token=test");
    },
  );

  it("routes the protected-resource discovery paths to Better Auth", async () => {
    const authResponse = new Response("metadata");
    const authHandler = vi.fn(async (_request: Request) => authResponse);
    const authFactory = fakeAuthFactory(authHandler);
    const fetch = createWorkerFetch(authFactory, fakeMcpHandler(), vi.fn() as unknown as Protect);

    const response = await fetch(
      new Request(
        "https://learn-mcp-step-04.example.test/.well-known/oauth-protected-resource/mcp",
      ),
      env,
      {} as ExecutionContext,
    );

    expect(authFactory).toHaveBeenCalledOnce();
    expect(response).toBe(authResponse);
  });

  it("protects /mcp with the auth instance, D1 and this origin's resource", async () => {
    const authFactory = fakeAuthFactory(async () => new Response("auth"));
    const mcpHandler = fakeMcpHandler();
    const protectedResponse = new Response("protected mcp");

    let seen: { resource: string; db: unknown; handler: unknown } | undefined;
    const protect: Protect = (dependencies) => {
      seen = {
        resource: dependencies.resource,
        db: dependencies.db,
        handler: dependencies.handler,
      };
      return async () => protectedResponse;
    };

    const fetch = createWorkerFetch(authFactory, mcpHandler, protect);
    const response = await fetch(
      new Request("https://learn-mcp-step-04.example.test/mcp", { method: "POST" }),
      env,
      {} as ExecutionContext,
    );

    expect(response).toBe(protectedResponse);
    expect(seen?.resource).toBe(`${env.BETTER_AUTH_URL}/mcp`);
    expect(seen?.db).toBe(env.AUTH_DB);
    expect(seen?.handler).toBe(mcpHandler);
  });

  it("returns 404 for unrelated paths", async () => {
    const authFactory = vi.fn() as unknown as AuthFactory;
    const mcpHandler = fakeMcpHandler();
    const protect = vi.fn() as unknown as Protect;
    const fetch = createWorkerFetch(authFactory, mcpHandler, protect);

    const response = await fetch(
      new Request("https://learn-mcp-step-04.example.test/unrelated"),
      env,
      {} as ExecutionContext,
    );

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not Found");
    expect(authFactory).not.toHaveBeenCalled();
    expect(mcpHandler).not.toHaveBeenCalled();
    expect(protect).not.toHaveBeenCalled();
  });
});
