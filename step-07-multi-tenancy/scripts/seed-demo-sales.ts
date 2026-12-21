import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import {
  Client,
  StreamableHTTPClientTransport,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";

/**
 * Learner-facing seed client.
 *
 * It never accepts an organization, token or connection string. The Worker
 * derives the company from the OAuth access token and the admin role from its
 * verified membership, then performs the write.
 *
 * The Worker URL is required: pass --url with your own /mcp endpoint. There is
 * no default endpoint, so a missing URL can never target someone else's Worker.
 *
 * @modelcontextprotocol/client is present transitively in this repo; a clean
 * install should pin it as a direct devDependency.
 */

const CALLBACK_PORT = 33418;
const CALLBACK_PATH = "/callback";
const CALLBACK_URL = `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`;
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;

/** A command-line mistake whose message is safe to show. */
class SeedCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedCliError";
  }
}

type SeedToolResult = {
  structuredContent?: {
    dryRun?: boolean;
    alreadySeeded?: boolean;
    conflict?: boolean;
    target?: Record<string, unknown>;
  };
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
};

class BrowserOAuthProvider implements OAuthClientProvider {
  private verifier = "";
  private clientInfo: StoredOAuthClientInformation | undefined;
  private tokenSet: StoredOAuthTokens | undefined;
  private readonly stateValue = randomUUID();

  constructor(
    private readonly callbackUrl: string,
    private readonly onAuthorization: (url: URL) => void,
  ) {}

  get redirectUrl(): string {
    return this.callbackUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "learn-mcp seed demo sales",
      redirect_uris: [this.callbackUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "mcp",
    };
  }

  state(): string {
    return this.stateValue;
  }

  clientInformation(): StoredOAuthClientInformation | undefined {
    return this.clientInfo;
  }

  saveClientInformation(info: StoredOAuthClientInformation): void {
    this.clientInfo = info;
  }

  tokens(): StoredOAuthTokens | undefined {
    return this.tokenSet;
  }

  saveTokens(tokens: StoredOAuthTokens): void {
    this.tokenSet = tokens;
  }

  redirectToAuthorization(url: URL): void {
    this.onAuthorization(url);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.verifier = codeVerifier;
  }

  codeVerifier(): string {
    return this.verifier;
  }
}

function openBrowser(url: string): void {
  if (process.platform === "win32") {
    spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true }).unref();
    return;
  }
  if (process.platform === "darwin") {
    spawn("open", [url], { stdio: "ignore", detached: true }).unref();
    return;
  }
  spawn("xdg-open", [url], { stdio: "ignore", detached: true }).unref();
}

function waitForAuthorizationCode(
  expectedState: string,
): { code: Promise<string>; close: () => void } {
  let resolveCode: (code: string) => void = () => {};
  let rejectCode: (error: Error) => void = () => {};
  const code = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://localhost:${CALLBACK_PORT}`);
    if (url.pathname !== CALLBACK_PATH) {
      response.statusCode = 404;
      response.end();
      return;
    }

    const error = url.searchParams.get("error");
    if (error) {
      response.end("Authorization failed. You can close this window.");
      server.close();
      rejectCode(new Error("Authorization failed."));
      return;
    }

    const state = url.searchParams.get("state");
    const authorizationCode = url.searchParams.get("code");
    if (!authorizationCode || state !== expectedState) {
      response.statusCode = 400;
      response.end("Invalid authorization callback.");
      return;
    }

    response.end("Authorization received. You can close this window.");
    server.close();
    resolveCode(authorizationCode);
  });

  server.listen(CALLBACK_PORT);
  return { code, close: () => server.close() };
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      setTimeout(() => reject(new Error("Timed out waiting for browser sign-in.")), milliseconds);
    }),
  ]);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      confirm: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
    strict: true,
  });

  const rawUrl = values.url?.trim();
  if (!rawUrl) {
    throw new SeedCliError(
      "--url is required, for example --url https://<worker>.<subdomain>.workers.dev/mcp",
    );
  }

  let endpoint: URL;
  try {
    endpoint = new URL(rawUrl);
  } catch {
    throw new SeedCliError(
      "--url is not a valid URL, for example --url https://<worker>.<subdomain>.workers.dev/mcp",
    );
  }

  if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
    throw new SeedCliError(
      "--url must use http or https, for example --url https://<worker>.<subdomain>.workers.dev/mcp",
    );
  }

  const confirm = values.confirm === true && values["dry-run"] !== true;

  console.log(confirm ? "Seeding for your company..." : "Previewing for your company...");

  let authorizationUrl: URL | undefined;
  const provider = new BrowserOAuthProvider(CALLBACK_URL, (url) => {
    authorizationUrl = url;
    console.log("Sign in in the browser window that opened.");
    openBrowser(url.href);
  });

  const callback = waitForAuthorizationCode(provider.state());
  const transport = new StreamableHTTPClientTransport(endpoint, {
    authProvider: provider,
  });
  const client = new Client(
    { name: "learn-mcp-seed-demo-sales", version: "1.0.0" },
    { capabilities: {} },
  );

  try {
    try {
      await client.connect(transport);
    } catch (error) {
      if (!authorizationUrl) throw error;
      const code = await withTimeout(callback.code, SIGN_IN_TIMEOUT_MS);
      await transport.finishAuth(code);
      await client.connect(transport);
    }

    const result = (await client.callTool({
      name: "seed_demo_sales",
      arguments: { confirm },
    })) as SeedToolResult;

    if (result.isError) {
      console.error(result.content?.[0]?.text ?? "The seed request failed.");
      process.exitCode = 1;
      return;
    }

    console.log(
      JSON.stringify(
        {
          dryRun: result.structuredContent?.dryRun,
          alreadySeeded: result.structuredContent?.alreadySeeded,
          conflict: result.structuredContent?.conflict,
          target: result.structuredContent?.target,
        },
        null,
        2,
      ),
    );

    if (result.structuredContent?.dryRun && result.structuredContent?.conflict !== true) {
      console.log("Run again with --confirm to seed this company.");
    }
  } finally {
    callback.close();
    await client.close().catch(() => {});
  }
}

main().catch((error) => {
  if (error instanceof SeedCliError) {
    console.error(error.message);
  } else {
    console.error("The seed client failed. Nothing was changed by this message.");
  }
  process.exitCode = 1;
});
