import assert from "node:assert/strict";
import { describe, it } from "node:test";

const { fingerprintOAuthAuthorizationQuery } = await import(
  new URL("../src/oauth-query-fingerprint.ts", import.meta.url).href
);
const { fingerprintStableOAuthAuthorizationQuery } = await import(
  new URL("../src/oauth-query-fingerprint.ts", import.meta.url).href
);
const { createPendingOAuthOrgSelection } = await import(
  new URL("../src/oauth-org-selection-store.ts", import.meta.url).href
);

const claims = {
  userinfo: { email: { essential: true } },
  id_token: { acr: { values: ["urn:example:loa:2", "urn:example:loa:1"] } },
};

const verificationQuery = {
  client_id: "client-A",
  response_type: "code",
  redirect_uri: "https://client.example/callback",
  scope: "openid profile",
  state: "csrf-state-A",
  resource: ["https://api.example/a", "https://api.example/b"],
  code_challenge: "challenge-A",
  code_challenge_method: "S256",
  nonce: "nonce-A",
  max_age: 300,
  claims,
  login_hint: "user@example.test",
  extension: ["first", "second"],
};

function signedQuery(overrides: Record<string, string> = {}): URLSearchParams {
  const params = new URLSearchParams();
  params.set("client_id", "client-A");
  params.set("response_type", "code");
  params.set("redirect_uri", "https://client.example/callback");
  params.set("scope", "openid profile");
  params.set("state", "csrf-state-A");
  params.append("resource", "https://api.example/a");
  params.append("resource", "https://api.example/b");
  params.set("code_challenge", "challenge-A");
  params.set("code_challenge_method", "S256");
  params.set("nonce", "nonce-A");
  params.set("max_age", "300");
  params.set("claims", JSON.stringify(claims));
  params.set("login_hint", "user@example.test");
  params.append("extension", "first");
  params.append("extension", "second");
  params.set("exp", "1790000000");
  params.set("ba_iat", "1789990000000");
  const signedNames = [...new Set([...params.keys(), "ba_param"])].sort();
  for (const name of signedNames) params.append("ba_param", name);
  params.set("sig", "provider-signature");
  for (const [key, value] of Object.entries(overrides)) params.set(key, value);
  return params;
}

describe("OAuth authorization query fingerprint", () => {
  it("normalizes a provider-signed query and VerificationValue.query identically", async () => {
    assert.equal(
      await fingerprintOAuthAuthorizationQuery(signedQuery()),
      await fingerprintOAuthAuthorizationQuery(verificationQuery),
    );
  });

  for (const [field, value] of [
    ["state", "csrf-state-B"],
    ["client_id", "client-B"],
    ["redirect_uri", "https://client.example/other"],
    ["resource", "https://api.example/other"],
    ["scope", "openid email"],
    ["code_challenge", "challenge-B"],
    ["code_challenge_method", "plain"],
  ] as const) {
    it(`changes the fingerprint when ${field} changes`, async () => {
      const original = await fingerprintOAuthAuthorizationQuery(signedQuery());
      const changed = await fingerprintOAuthAuthorizationQuery(signedQuery({ [field]: value }));
      assert.notEqual(changed, original);
    });
  }

  it("preserves resource array order", async () => {
    const reordered = { ...verificationQuery, resource: [...verificationQuery.resource].reverse() };
    assert.notEqual(
      await fingerprintOAuthAuthorizationQuery(verificationQuery),
      await fingerprintOAuthAuthorizationQuery(reordered),
    );
  });

  it("sorts nested object keys without changing array order", async () => {
    const reorderedClaims = {
      extension: ["first", "second"],
      claims: {
        id_token: { acr: { values: ["urn:example:loa:2", "urn:example:loa:1"] } },
        userinfo: { email: { essential: true } },
      },
    };
    assert.equal(
      await fingerprintOAuthAuthorizationQuery({
        ...verificationQuery,
        claims: reorderedClaims.claims,
      }),
      await fingerprintOAuthAuthorizationQuery({
        ...verificationQuery,
        claims: claims,
      }),
    );
  });

  it("rejects a missing client ID", async () => {
    const malformed = signedQuery();
    malformed.delete("client_id");
    await assert.rejects(fingerprintOAuthAuthorizationQuery(malformed), /client_id/i);
  });

  it("rejects a missing response type and request URI", async () => {
    const malformed = signedQuery();
    malformed.delete("response_type");
    await assert.rejects(fingerprintOAuthAuthorizationQuery(malformed), /response_type|request_uri/i);
  });

  it("rejects an invalid max_age", async () => {
    await assert.rejects(
      fingerprintOAuthAuthorizationQuery(signedQuery({ max_age: "1.5" })),
      /max_age/i,
    );
  });

  it("rejects malformed claims JSON", async () => {
    await assert.rejects(
      fingerprintOAuthAuthorizationQuery(signedQuery({ claims: "{" })),
      /claims/i,
    );
  });

  it("rejects unsupported extension value types instead of dropping them", async () => {
    await assert.rejects(
      fingerprintOAuthAuthorizationQuery({ ...verificationQuery, extension: { value: true } }),
      /extension/i,
    );
  });

  it("distinguishes different top-level __proto__ values", async () => {
    const first = { ...verificationQuery };
    const second = { ...verificationQuery };
    Object.defineProperty(first, "__proto__", { enumerable: true, value: "first" });
    Object.defineProperty(second, "__proto__", { enumerable: true, value: "second" });
    assert.notEqual(
      await fingerprintOAuthAuthorizationQuery(first),
      await fingerprintOAuthAuthorizationQuery(second),
    );
  });

  it("distinguishes different nested __proto__ values", async () => {
    const firstClaims = JSON.parse('{"extension":{"__proto__":"first"}}') as object;
    const secondClaims = JSON.parse('{"extension":{"__proto__":"second"}}') as object;
    assert.notEqual(
      await fingerprintOAuthAuthorizationQuery({ ...verificationQuery, claims: firstClaims }),
      await fingerprintOAuthAuthorizationQuery({ ...verificationQuery, claims: secondClaims }),
    );
  });

  it("canonicalizes equivalent objects with different insertion order", async () => {
    const forward = JSON.parse('{"alpha":"a","beta":{"one":1,"two":2}}') as object;
    const reverse = JSON.parse('{"beta":{"two":2,"one":1},"alpha":"a"}') as object;
    assert.equal(
      await fingerprintOAuthAuthorizationQuery({ ...verificationQuery, claims: forward }),
      await fingerprintOAuthAuthorizationQuery({ ...verificationQuery, claims: reverse }),
    );
  });

  it("preserves ordering in nested arrays", async () => {
    const first = JSON.parse('{"nested":[["a","b"],["c"]]}') as object;
    const reordered = JSON.parse('{"nested":[["b","a"],["c"]]}') as object;
    assert.notEqual(
      await fingerprintOAuthAuthorizationQuery({ ...verificationQuery, claims: first }),
      await fingerprintOAuthAuthorizationQuery({ ...verificationQuery, claims: reordered }),
    );
  });

  it("preserves nested array structure and values", async () => {
    const nested = JSON.parse('{"nested":[["a","b"],["c"]]}') as object;
    const flattened = JSON.parse('{"nested":["a","b","c"]}') as object;
    assert.notEqual(
      await fingerprintOAuthAuthorizationQuery({ ...verificationQuery, claims: nested }),
      await fingerprintOAuthAuthorizationQuery({ ...verificationQuery, claims: flattened }),
    );
  });

  it("rejects sparse arrays and symbol-keyed query data", async () => {
    const sparse = new Array(2);
    await assert.rejects(
      fingerprintOAuthAuthorizationQuery({ ...verificationQuery, extension: sparse }),
    );

    const withSymbol = { ...verificationQuery } as Record<string | symbol, unknown>;
    withSymbol[Symbol("hidden-query-field")] = "value";
    await assert.rejects(fingerprintOAuthAuthorizationQuery(withSymbol));
  });
});

describe("stable OAuth authorization correlation projection (investigation)", () => {
  it("matches a provider-signed query shape and VerificationValue.query shape", async () => {
    assert.equal(
      await fingerprintStableOAuthAuthorizationQuery(signedQuery()),
      await fingerprintStableOAuthAuthorizationQuery(verificationQuery),
    );
  });

  it("is unchanged by default scope insertion", async () => {
    const withoutScope = { ...verificationQuery };
    delete (withoutScope as Partial<typeof verificationQuery>).scope;
    assert.equal(
      await fingerprintStableOAuthAuthorizationQuery(withoutScope),
      await fingerprintStableOAuthAuthorizationQuery(verificationQuery),
    );
  });

  it("is unchanged when a satisfied max_age is removed", async () => {
    const withoutMaxAge = { ...verificationQuery };
    delete (withoutMaxAge as Partial<typeof verificationQuery>).max_age;
    assert.equal(
      await fingerprintStableOAuthAuthorizationQuery(withoutMaxAge),
      await fingerprintStableOAuthAuthorizationQuery(verificationQuery),
    );
  });

  it("is unchanged by consent prompt, scope, and claims changes", async () => {
    const afterConsent = {
      ...verificationQuery,
      prompt: "consent",
      scope: "openid",
      claims: { userinfo: { email: { essential: true } } },
    };
    assert.equal(
      await fingerprintStableOAuthAuthorizationQuery(afterConsent),
      await fingerprintStableOAuthAuthorizationQuery(verificationQuery),
    );
  });

  for (const [field, value] of [
    ["client_id", "client-B"],
    ["redirect_uri", "https://client.example/other"],
    ["state", "csrf-state-B"],
    ["code_challenge", "challenge-B"],
  ] as const) {
    it(`changes the projection when ${field} changes`, async () => {
      assert.notEqual(
        await fingerprintStableOAuthAuthorizationQuery(verificationQuery),
        await fingerprintStableOAuthAuthorizationQuery({ ...verificationQuery, [field]: value }),
      );
    });
  }

  it("rejects a PKCE method the installed provider does not support", async () => {
    await assert.rejects(
      fingerprintStableOAuthAuthorizationQuery({ ...verificationQuery, code_challenge_method: "plain" }),
      /S256/i,
    );
  });

  it("rejects missing or empty state and missing PKCE values", async () => {
    for (const invalid of [
      { ...verificationQuery, state: "" },
      { ...verificationQuery, state: undefined },
      { ...verificationQuery, code_challenge: undefined },
      { ...verificationQuery, code_challenge_method: undefined },
    ]) {
      await assert.rejects(fingerprintStableOAuthAuthorizationQuery(invalid));
    }
  });

  it("keeps two authorization attempts in one session distinct", async () => {
    const secondAttempt = { ...verificationQuery, state: "state-B", code_challenge: "challenge-B" };
    assert.notEqual(
      await fingerprintStableOAuthAuthorizationQuery(verificationQuery),
      await fingerprintStableOAuthAuthorizationQuery(secondAttempt),
    );
  });

  it("rejects reusing the same state and challenge through the unique flow key", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(`CREATE TABLE oauth_org_selection (
        id TEXT PRIMARY KEY,
        flow_hash TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        organization_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`);
      const adapter = {
        prepare(sql: string) {
          return {
            bind(...values: unknown[]) {
              return {
                async run() {
                  const result = database.prepare(sql).run(...(values as never[]));
                  return { meta: { changes: Number(result.changes) } };
                },
                async first<T>() {
                  return database.prepare(sql).get(...(values as never[])) as T | undefined ?? null;
                },
              };
            },
          };
        },
      };
      const flowHash = await fingerprintStableOAuthAuthorizationQuery(verificationQuery);
      const record = {
        flowHash,
        userId: "user-A",
        sessionId: "session-A",
        organizationId: "org-A",
        clientId: "client-A",
        createdAt: 1_000,
        expiresAt: 2_000,
      };
      assert.equal((await createPendingOAuthOrgSelection(adapter, record)).ok, true);
      await assert.rejects(createPendingOAuthOrgSelection(adapter, record), /UNIQUE constraint failed/i);
    } finally {
      database.close();
    }
  });
});
