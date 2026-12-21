/**
 * Resolves the Better Auth origin from BETTER_AUTH_URL.
 *
 * Production accepts only a plain HTTPS origin for a public host: the value is
 * trimmed, parsed, checked, and normalized to `url.origin`. Error messages are
 * fixed and never repeat the supplied value, which could contain credentials.
 *
 * Local development (cf dev, tests) keeps the previous behaviour: the
 * configured value is used as-is, or http://localhost:8787 when it is missing.
 */

export const LOCAL_AUTH_URL = "http://localhost:8787";

const MISSING_PRODUCTION_URL =
  "BETTER_AUTH_URL is required for production deployment. Set it to the deployed Worker's public HTTPS origin.";

const INVALID_PRODUCTION_URL =
  "BETTER_AUTH_URL is not a safe production origin. Use the deployed Worker's HTTPS origin only: no credentials, path, query, fragment, or local address.";

/** Expands an IPv6 URL host ([...]) into its eight 16-bit groups. */
function parseIpv6Groups(hostname: string): number[] | undefined {
  if (!hostname.startsWith("[") || !hostname.endsWith("]")) return undefined;

  // WHATWG URL parsing leaves only hex groups and one optional "::".
  const text = hostname.slice(1, -1).toLowerCase();
  if (!/^[0-9a-f:]+$/.test(text)) return undefined;

  const parts = text.split("::");
  if (parts.length > 2) return undefined;

  const toGroups = (value: string): number[] | undefined => {
    if (value.length === 0) return [];
    const groups: number[] = [];
    for (const part of value.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
      groups.push(parseInt(part, 16));
    }
    return groups;
  };

  const left = toGroups(parts[0]);
  const right = parts.length === 2 ? toGroups(parts[1]) : [];
  if (!left || !right) return undefined;

  if (parts.length === 1) return left.length === 8 ? left : undefined;

  const fill = 8 - left.length - right.length;
  if (fill < 1) return undefined;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
}

/** Loopback, unspecified and localhost names, after URL normalization. */
function isLocalHostname(hostname: string): boolean {
  // A trailing dot is the same host (for example "foo.localhost.").
  const host = hostname.toLowerCase().replace(/\.$/, "");

  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "0.0.0.0") return true;

  // WHATWG URL parsing already normalizes forms such as 127.1 and 2130706433.
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;

  const groups = parseIpv6Groups(host);
  if (!groups) return false;

  // ::1 (loopback) and :: (unspecified).
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] <= 1) {
    return true;
  }

  // IPv4-mapped ::ffff:a.b.c.d, and the deprecated IPv4-compatible ::a.b.c.d.
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  const compatible = groups.slice(0, 6).every((g) => g === 0);

  if (mapped || compatible) {
    const a = groups[6] >> 8;
    const b = groups[6] & 0xff;
    const c = groups[7] >> 8;
    const d = groups[7] & 0xff;

    if (a === 127) return true;
    if (mapped && a === 0 && b === 0 && c === 0 && d === 0) return true;
  }

  return false;
}

function parseUrl(value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new Error(INVALID_PRODUCTION_URL);
  }
}

export function resolveAuthUrl(
  value: string | undefined,
  production: boolean,
): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    if (production) throw new Error(MISSING_PRODUCTION_URL);
    return LOCAL_AUTH_URL;
  }

  if (!production) return trimmed;

  const url = parseUrl(trimmed);

  if (
    url.protocol !== "https:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    url.pathname !== "/" ||
    isLocalHostname(url.hostname)
  ) {
    throw new Error(INVALID_PRODUCTION_URL);
  }

  return url.origin;
}
