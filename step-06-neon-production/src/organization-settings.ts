import { z } from "zod";

/**
 * Company-level display settings.
 *
 * The defaults are the approved Step 06 values. Both settings stay editable per
 * organization; these constants are only what a new or existing company starts
 * with.
 */
export const DEFAULT_ORGANIZATION_CURRENCY = "PKR";
export const DEFAULT_ORGANIZATION_TIMEZONE = "Asia/Karachi";

/**
 * Checks a three-letter code against the runtime's ISO 4217 data. Intl throws a
 * RangeError for a code it does not know, which is the same data the Worker and
 * Node both ship.
 */
export function isIso4217Currency(value: string): boolean {
  if (!/^[A-Z]{3}$/.test(value)) return false;

  try {
    new Intl.NumberFormat("en", { style: "currency", currency: value });
    return true;
  } catch {
    return false;
  }
}

/** Checks an IANA zone name against the runtime's time-zone database. */
export function isIanaTimezone(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;

  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const organizationCurrencySchema = z
  .string()
  .refine(isIso4217Currency, "Use a three-letter ISO 4217 currency code.");

export const organizationTimezoneSchema = z
  .string()
  .refine(isIanaTimezone, "Use a valid IANA time zone, such as Asia/Karachi.");
