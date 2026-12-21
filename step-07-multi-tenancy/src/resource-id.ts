/**
 * Resource-identifier validation for the Step 07 configuration.
 *
 * Pure functions with no imports, so they can be tested on their own. The
 * rules are deliberately strict and identical in every CLI mode: a Step 06
 * identifier, a placeholder or a malformed value must never become a binding,
 * and `cf deploy --mode development` must not change that.
 */

export type ResourceKind = "d1" | "kv" | "hyperdrive";

/** Formats observed for these resources on the verified Step 06 account. */
const ID_FORMATS: Record<ResourceKind, RegExp> = {
  // D1 database IDs are UUIDs (cf d1 list shows them in 8-4-4-4-12 form).
  d1: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  // KV namespace IDs are 32 hexadecimal characters (cf kv namespaces list).
  kv: /^[0-9a-f]{32}$/i,
  // Hyperdrive configuration IDs are 32 hexadecimal characters (cf hyperdrive
  // list; the installed @cloudflare/config schema only says "string").
  hyperdrive: /^[0-9a-f]{32}$/i,
};

const FORMAT_HINTS: Record<ResourceKind, string> = {
  d1: "a UUID such as 8-4-4-4-12 hexadecimal groups",
  kv: "32 hexadecimal characters",
  hyperdrive: "32 hexadecimal characters",
};

/**
 * Canonical form used only for comparison. It never becomes a returned value:
 * an identifier is validated in its original form, then compared like this.
 */
export function comparableId(value: string): string {
  return value.trim().toLowerCase().replaceAll("-", "");
}

/** The Step 06 resources this project must never bind to again. */
const STEP06_RESOURCE_IDS = new Set(
  [
    "c5363e02-a0f0-4705-95c9-b3325cace783", // Step 06 D1 (AUTH_DB)
    "f2bc759677334e1da547f1eddca51f80", // Step 06 Hyperdrive
  ].map(comparableId),
);

/** True for a Step 06 identifier in any case/hyphenation, or an all-zero sentinel. */
export function isStep06OrSentinel(value: string): boolean {
  const comparable = comparableId(value);
  if (STEP06_RESOURCE_IDS.has(comparable)) return true;
  // "00000000-0000-0000-0000-000000000000" and its variants are placeholders.
  return /^0+$/.test(comparable);
}

/**
 * Returns one real Step 07 identifier or throws.
 *
 * The error names the variable and the expected format, and never repeats the
 * supplied value (it could be a credential pasted by mistake).
 */
export function requireResourceId(
  value: string | undefined,
  variable: string,
  kind: ResourceKind,
): string {
  const id = value?.trim();

  if (!id) {
    throw new Error(
      `${variable} is required. Provide the Step 07 ${kind} identifier (${FORMAT_HINTS[kind]}).`,
    );
  }

  if (!ID_FORMATS[kind].test(id)) {
    throw new Error(
      `${variable} must be the Step 07 ${kind} identifier (${FORMAT_HINTS[kind]}). The supplied value was not used.`,
    );
  }

  if (isStep06OrSentinel(id)) {
    throw new Error(
      `${variable} must be a Step 07 resource identifier, not a Step 06 identifier or a placeholder. The supplied value was not used.`,
    );
  }

  return id;
}

/** Unset means the optional slot is omitted; a set value must pass fully. */
export function optionalResourceId(
  value: string | undefined,
  variable: string,
  kind: ResourceKind,
): string | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  return requireResourceId(value, variable, kind);
}
