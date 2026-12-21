/**
 * Rate limiting for the custom /login form.
 *
 * Better Auth's HTTP rate limiter runs only in its router's `onRequest` hook
 * (better-auth/dist/api/index.mjs), and the login form calls `auth.api`
 * directly, which never passes through that router. This module enforces its
 * own limits before any credential is checked.
 *
 * Counters live in D1 (`login_rate_limit`) and are updated with one atomic
 * UPSERT per key. For sign-in both counters are consumed in a single
 * `db.batch()`, which D1 runs as one SQLite transaction, so either both
 * increment or neither does.
 *
 * The counters measure attempts, not failures: they are consumed before
 * authentication, and nothing resets them on success. A reset would have to
 * delete rows after sign-in, and a concurrent failed attempt could be erased
 * with them.
 */
import { isValidIP, normalizeIP } from "@better-auth/core/utils/ip";

/** Sign-in attempts allowed per IP in one window. */
export const SIGNIN_IP_WINDOW_SECONDS = 600;
export const SIGNIN_IP_MAX = 20;

/** Sign-in attempts allowed per account in one window. */
export const SIGNIN_ACCOUNT_WINDOW_SECONDS = 600;
export const SIGNIN_ACCOUNT_MAX = 10;

/** Sign-up attempts allowed per IP in one window. */
export const SIGNUP_IP_WINDOW_SECONDS = 3600;
export const SIGNUP_IP_MAX = 5;

/** The longest window, used to decide when a counter row is safe to delete. */
const MAX_WINDOW_SECONDS = Math.max(
  SIGNIN_IP_WINDOW_SECONDS,
  SIGNIN_ACCOUNT_WINDOW_SECONDS,
  SIGNUP_IP_WINDOW_SECONDS,
);

// Domain separation: an IP can never produce an account key, or vice versa.
const IP_DOMAIN = "login-rate-limit:ip:v1\n";
const ACCOUNT_DOMAIN = "login-rate-limit:acct:v1\n";

const textEncoder = new TextEncoder();

export type LimitDecision =
  | { allowed: true }
  | { allowed: false; retryAfter: number };

type CounterRow = { count: number; window_start: number };

type CounterRule = { key: string; window: number; max: number };

/**
 * Increments (or starts) one counter and returns its new state. The CASE
 * expressions keep an unexpired window_start fixed, so blocked requests can
 * never extend a lockout, and they reset count to 1 once the window expired.
 */
const UPSERT_COUNTER = `
INSERT INTO "login_rate_limit" ("key", "count", "window_start")
VALUES (?, 1, ?)
ON CONFLICT("key") DO UPDATE SET
  "count" = CASE
    WHEN login_rate_limit."window_start" <= ? THEN 1
    ELSE login_rate_limit."count" + 1
  END,
  "window_start" = CASE
    WHEN login_rate_limit."window_start" <= ? THEN excluded."window_start"
    ELSE login_rate_limit."window_start"
  END
RETURNING "count", "window_start"
`;

const DELETE_EXPIRED = `DELETE FROM "login_rate_limit" WHERE "window_start" < ?`;

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function hmac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, textEncoder.encode(message));
  return toBase64Url(new Uint8Array(signature));
}

/**
 * Canonicalizes a client IP, or returns undefined when it is not one
 * trustworthy address. Only a single valid IPv4/IPv6 value is accepted: a
 * comma (forwarded chain), empty value or malformed address is rejected rather
 * than choosing one of several.
 *
 * normalizeIP groups IPv6 by /64 by default, matching how an IPv6 client is
 * usually assigned addresses.
 */
export function normalizeClientIp(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  if (value.length === 0 || value.includes(",")) return undefined;
  if (!isValidIP(value)) return undefined;
  return normalizeIP(value, { ipv6Subnet: 64 });
}

/**
 * The account identifier for the limiter. Better Auth lowercases emails
 * before lookup (sign-in.mjs, sign-up.mjs), and the login handler trims, so
 * trim().toLowerCase() names the same account it will authenticate.
 */
export function accountKey(secret: string, email: string): Promise<string> {
  return hmac(secret, ACCOUNT_DOMAIN + email.trim().toLowerCase());
}

/**
 * The IP identifier for the limiter. The address is validated and normalized
 * here, so no caller can store a raw or malformed IP. Invalid input rejects
 * with a fixed message that never repeats the value; the login route turns
 * that into its generic 503.
 */
export async function ipKey(secret: string, ip: string): Promise<string> {
  const normalized = normalizeClientIp(ip);
  if (!normalized) {
    throw new TypeError("A valid client IP is required for the rate limiter.");
  }
  return hmac(secret, IP_DOMAIN + normalized);
}

function counterStatement(
  db: D1Database,
  rule: CounterRule,
  now: number,
): D1PreparedStatement {
  const cutoff = now - rule.window;
  return db.prepare(UPSERT_COUNTER).bind(rule.key, now, cutoff, cutoff);
}

function retryAfterFor(
  row: CounterRow | undefined,
  rule: CounterRule,
  now: number,
): number {
  if (!row) return rule.window;
  return Math.max(1, row.window_start + rule.window - now);
}

function decide(
  rows: Array<CounterRow | undefined>,
  rules: CounterRule[],
  now: number,
): LimitDecision {
  let allowed = true;
  let retryAfter = 0;

  rows.forEach((row, index) => {
    const rule = rules[index] as CounterRule;
    // An unexpected empty result also denies: never authenticate without a
    // confirmed counter decision.
    if (!row || row.count > rule.max) {
      allowed = false;
      retryAfter = Math.max(retryAfter, retryAfterFor(row, rule, now));
    }
  });

  return allowed ? { allowed: true } : { allowed: false, retryAfter: Math.max(1, retryAfter) };
}

/** Best effort: a stale row only takes space, so a failure is ignored. */
async function pruneExpiredCounters(db: D1Database, now: number): Promise<void> {
  try {
    await db
      .prepare(DELETE_EXPIRED)
      .bind(now - 2 * MAX_WINDOW_SECONDS)
      .run();
  } catch {
    // Ignored by design.
  }
}

async function consumeCounters(
  db: D1Database,
  rules: CounterRule[],
): Promise<LimitDecision> {
  const now = Math.floor(Date.now() / 1000);
  const statements = rules.map((rule) => counterStatement(db, rule, now));

  // One transaction: both counters commit together or neither does. A throw
  // here propagates, and the route must then refuse to authenticate.
  const results = await db.batch<CounterRow>(statements);
  const rows = rules.map((_, index) => results[index]?.results?.[0]);
  const decision = decide(rows, rules, now);

  // Prune only when a window just (re)started, so it stays off the hot path.
  if (rows.some((row) => row?.count === 1)) await pruneExpiredCounters(db, now);

  return decision;
}

/**
 * Consumes one sign-in attempt against both the IP and the account limits.
 * Both counters always increment, even when one is already over its limit.
 */
export function consumeSignInLimits(
  db: D1Database,
  keys: { ip: string; account: string },
): Promise<LimitDecision> {
  return consumeCounters(db, [
    {
      key: `signin:ip:${keys.ip}`,
      window: SIGNIN_IP_WINDOW_SECONDS,
      max: SIGNIN_IP_MAX,
    },
    {
      key: `signin:acct:${keys.account}`,
      window: SIGNIN_ACCOUNT_WINDOW_SECONDS,
      max: SIGNIN_ACCOUNT_MAX,
    },
  ]);
}

/** Consumes one sign-up attempt against the IP limit. */
export function consumeSignUpLimit(db: D1Database, ip: string): Promise<LimitDecision> {
  return consumeCounters(db, [
    {
      key: `signup:ip:${ip}`,
      window: SIGNUP_IP_WINDOW_SECONDS,
      max: SIGNUP_IP_MAX,
    },
  ]);
}
