import { createHash } from "node:crypto";

export type CustomerIdentityInput = {
  name: string | null | undefined;
  email: string | null | undefined;
  city: string | null | undefined;
};

export type CustomerCandidateKey = {
  candidateKey: string;
  candidateKeyVersion: "customer-v1";
  canonicalJson: string;
};

const CUSTOMER_KEY_VERSION = "customer-v1" as const;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const WHITESPACE = /\s+/gu;

/**
 * Normalize one display field for matching only.
 *
 * The original value stays in the source table. This never tries to prove that
 * two records are the same person: equal output is only a review candidate.
 */
function normalizeField(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;

  const normalized = value
    .normalize("NFKC")
    .replace(CONTROL_CHARACTERS, " ")
    .replace(WHITESPACE, " ")
    .trim()
    .toLowerCase();

  return normalized.length === 0 ? null : normalized;
}

/**
 * Build the versioned advisory key for a customer source tuple.
 *
 * The key is a SHA-256 digest of low-entropy personal data. Treat it as
 * pseudonymous sensitive data, not as anonymized data, and never log the
 * canonical JSON or the input values.
 */
export function createCustomerCandidateKey(
  input: CustomerIdentityInput,
): CustomerCandidateKey {
  const normalized = {
    name: normalizeField(input.name),
    email: normalizeField(input.email),
    city: normalizeField(input.city),
  };

  const canonicalJson = JSON.stringify([
    "customer",
    CUSTOMER_KEY_VERSION,
    normalized.name,
    normalized.email,
    normalized.city,
  ]);

  const candidateKey = createHash("sha256")
    .update(canonicalJson, "utf8")
    .digest("hex");

  return {
    candidateKey,
    candidateKeyVersion: CUSTOMER_KEY_VERSION,
    canonicalJson,
  };
}
