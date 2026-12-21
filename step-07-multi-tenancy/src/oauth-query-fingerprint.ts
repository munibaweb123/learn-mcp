type OAuthAuthorizationQuery = Record<string, unknown>;

const PROVIDER_QUERY_FIELDS = new Set([
  "response_type",
  "request",
  "request_uri",
  "redirect_uri",
  "scope",
  "state",
  "client_id",
  "prompt",
  "display",
  "ui_locales",
  "max_age",
  "acr_values",
  "login_hint",
  "id_token_hint",
  "code_challenge",
  "code_challenge_method",
  "nonce",
  "claims",
  "dpop_jkt",
  "resource",
]);

const SIGNED_QUERY_FIELDS = new Set(["sig", "exp", "ba_iat", "ba_param", "ba_pl"]);

/**
 * Hashes the provider's signed page query or its stored VerificationValue.query
 * into the same representation. Callers must verify a signed page query with
 * Better Auth before using its fingerprint to create a selection.
 */
export async function fingerprintOAuthAuthorizationQuery(
  input: string | URLSearchParams | OAuthAuthorizationQuery,
): Promise<string> {
  const params =
    typeof input === "string"
      ? new URLSearchParams(input.startsWith("?") ? input.slice(1) : input)
      : input instanceof URLSearchParams
        ? new URLSearchParams(input)
        : null;

  const query = params ? queryFromSearchParams(params) : queryFromObject(input);
  validateRequiredFields(query);

  const canonical = JSON.stringify(sortObjectKeys({ version: 1, query }));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Creates a candidate correlation hash from fields that remain stable across
 * the provider's scope, max_age, prompt, and consent transformations.
 * This is not a provider-issued flow ID; callers must still bind the hash to
 * the authenticated user and session and reject duplicate pending records.
 */
export async function fingerprintStableOAuthAuthorizationQuery(
  input: string | URLSearchParams | OAuthAuthorizationQuery,
): Promise<string> {
  const params =
    typeof input === "string"
      ? new URLSearchParams(input.startsWith("?") ? input.slice(1) : input)
      : input instanceof URLSearchParams
        ? new URLSearchParams(input)
        : null;
  const query = params ? queryFromSearchParams(params) : queryFromObject(input);
  validateRequiredFields(query);

  if (typeof query.redirect_uri !== "string" || query.redirect_uri.length === 0) {
    throw new TypeError("OAuth authorization query requires a non-empty redirect_uri.");
  }
  if (typeof query.state !== "string" || query.state.length === 0) {
    throw new TypeError("OAuth authorization query requires a non-empty state.");
  }
  if (typeof query.code_challenge !== "string" || query.code_challenge.length === 0) {
    throw new TypeError("OAuth authorization query requires a non-empty PKCE code_challenge.");
  }
  if (query.code_challenge_method !== "S256") {
    throw new TypeError("OAuth authorization query requires code_challenge_method=S256.");
  }

  const canonical = JSON.stringify([
    1,
    query.client_id,
    query.redirect_uri,
    query.state,
    query.code_challenge,
    query.code_challenge_method,
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function queryFromSearchParams(params: URLSearchParams): OAuthAuthorizationQuery {
  const query = Object.create(null) as OAuthAuthorizationQuery;
  const values = new Map<string, string[]>();
  const signedNames = params.getAll("ba_param");

  if (
    params.getAll("sig").length !== 1 ||
    params.getAll("exp").length !== 1 ||
    params.getAll("ba_iat").length !== 1 ||
    signedNames.length === 0 ||
    new Set(signedNames).size !== signedNames.length
  ) {
    throw new TypeError("Signed OAuth query is missing or has duplicate Better Auth signature fields.");
  }

  const signedNameSet = new Set(signedNames);
  if (!signedNameSet.has("ba_param") || !signedNameSet.has("exp") || !signedNameSet.has("ba_iat")) {
    throw new TypeError("Signed OAuth query does not declare all Better Auth signature fields.");
  }

  for (const [key, value] of params) {
    if (SIGNED_QUERY_FIELDS.has(key)) continue;
    if (!signedNameSet.has(key)) {
      throw new TypeError(`OAuth query field ${key} is not covered by the Better Auth signature.`);
    }
    const existing = values.get(key);
    if (existing) existing.push(value);
    else values.set(key, [value]);
  }

  for (const key of signedNames) {
    if (key !== "ba_param" && !params.has(key)) {
      throw new TypeError(`Signed OAuth query declares missing field ${key}.`);
    }
  }

  for (const [key, entries] of values) {
    if (key === "resource") {
      defineOwn(query, key, entries);
    } else if (entries.length === 1) {
      defineOwn(query, key, entries[0]);
    } else {
      defineOwn(query, key, entries);
    }
  }

  return normalizeQuery(query, true);
}

function queryFromObject(input: string | URLSearchParams | OAuthAuthorizationQuery): OAuthAuthorizationQuery {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("OAuth authorization query must be a query string, URLSearchParams, or object.");
  }
  assertPlainEnumerableKeys(input);
  return normalizeQuery(input as OAuthAuthorizationQuery, false);
}

function normalizeQuery(
  input: OAuthAuthorizationQuery,
  fromSearchParams: boolean,
): OAuthAuthorizationQuery {
  const query = Object.create(null) as OAuthAuthorizationQuery;

  for (const [key, value] of Object.entries(input)) {
    if (SIGNED_QUERY_FIELDS.has(key)) {
      if (fromSearchParams) continue;
      throw new TypeError(`OAuth query contains reserved provider field: ${key}.`);
    }
    if (value === undefined || value === null) {
      throw new TypeError(`OAuth query field ${key} has no serializable value.`);
    }

    if (key === "max_age") {
      const maxAge =
        typeof value === "number"
          ? value
          : typeof value === "string" && /^\d+$/.test(value)
            ? Number(value)
            : NaN;
      if (!Number.isSafeInteger(maxAge) || maxAge < 0) {
        throw new TypeError("OAuth max_age must be a non-negative safe integer.");
      }
      defineOwn(query, key, maxAge);
      continue;
    }

    if (key === "claims") {
      defineOwn(query, key, normalizeClaims(value));
      continue;
    }

    if (key === "resource") {
      const resources = typeof value === "string" ? [value] : value;
      if (!Array.isArray(resources) || !isDenseArray(resources) || resources.length === 0 || resources.some((item) => typeof item !== "string" || item.length === 0)) {
        throw new TypeError("OAuth resource must be a non-empty string or an array of non-empty strings.");
      }
      // The URL form repeats resource values; a scalar and a one-item array
      // therefore have the same wire representation. Preserve list ordering.
      defineOwn(query, key, resources);
      continue;
    }

    if (PROVIDER_QUERY_FIELDS.has(key)) {
      if (typeof value !== "string") {
        throw new TypeError(`OAuth query field ${key} must be a string.`);
      }
      defineOwn(query, key, value);
      continue;
    }

    if (typeof value === "string") {
      defineOwn(query, key, value);
    } else if (Array.isArray(value) && isDenseArray(value) && value.every((item) => typeof item === "string")) {
      defineOwn(query, key, [...value]);
    } else {
      throw new TypeError(`OAuth extension field ${key} must be a string or an ordered string array.`);
    }
  }

  return query;
}

function normalizeClaims(value: unknown): unknown {
  let claims = value;
  if (typeof claims === "string") {
    try {
      claims = JSON.parse(claims) as unknown;
    } catch {
      throw new TypeError("OAuth claims must contain valid JSON.");
    }
  }
  if (claims === null || typeof claims !== "object" || Array.isArray(claims)) {
    throw new TypeError("OAuth claims must be a JSON object or its JSON string representation.");
  }
  return sortObjectKeys(claims);
}

function validateRequiredFields(query: OAuthAuthorizationQuery): void {
  if (typeof query.client_id !== "string" || query.client_id.length === 0) {
    throw new TypeError("OAuth authorization query requires a non-empty client_id.");
  }
  if (query.response_type !== "code" && typeof query.request_uri !== "string") {
    throw new TypeError("OAuth authorization query requires response_type=code or a request_uri.");
  }
  if (query.response_type !== undefined && query.response_type !== "code") {
    throw new TypeError("OAuth response_type must be code.");
  }
  if (query.request_uri === "") {
    throw new TypeError("OAuth request_uri must not be empty.");
  }
  if (query.redirect_uri !== undefined && query.redirect_uri === "") {
    throw new TypeError("OAuth redirect_uri must not be empty when present.");
  }
  if ((query.code_challenge === undefined) !== (query.code_challenge_method === undefined)) {
    throw new TypeError("OAuth code_challenge and code_challenge_method must appear together.");
  }
}

function sortObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (!isDenseArray(value) || Object.getOwnPropertySymbols(value).length > 0) {
      throw new TypeError("OAuth claims arrays must be dense JSON arrays without symbol properties.");
    }
    return value.map(sortObjectKeys);
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object") {
    throw new TypeError("OAuth claims contain a value that cannot be represented in JSON.");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("OAuth claims must contain only JSON objects and arrays.");
  }
  assertPlainEnumerableKeys(value);

  const sorted = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value).sort()) {
    if ((value as Record<string, unknown>)[key] === undefined) {
      throw new TypeError("OAuth claims contain an undefined value.");
    }
    defineOwn(sorted, key, sortObjectKeys((value as Record<string, unknown>)[key]));
  }
  return sorted;
}

function isDenseArray(value: unknown[]): boolean {
  const names = Object.getOwnPropertyNames(value);
  if (names.length !== value.length + 1 || names.some((name) => name !== "length" && !/^(0|[1-9]\d*)$/.test(name))) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return false;
  }
  return true;
}

function assertPlainEnumerableKeys(value: object): void {
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError("OAuth query objects cannot contain symbol properties.");
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (!Object.getOwnPropertyDescriptor(value, key)?.enumerable) {
      throw new TypeError("OAuth query objects cannot contain non-enumerable properties.");
    }
  }
}

function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}
