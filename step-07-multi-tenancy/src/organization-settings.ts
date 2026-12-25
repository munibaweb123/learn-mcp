import { z } from "zod";

/** Initial values for personal-company provisioning. */
export const DEFAULT_ORGANIZATION_CURRENCY = "PKR";
export const DEFAULT_ORGANIZATION_TIMEZONE = "Asia/Karachi";

// Keep the accepted currency list aligned with migration 0026.
const currencies = new Set("AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XCG XDR XOF XPF XSU YER ZAR ZMW ZWG ZWL".split(" "));
export function isIso4217Currency(value: string): boolean {
  return currencies.has(value);
}

/** Checks an IANA zone name against the runtime's time-zone database. */
export function isIanaTimezone(value: string): boolean {
  if (!/^[A-Za-z]/.test(value) || value.length > 64) return false;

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

export const companySettingsSchema = z.strictObject({
  currency: organizationCurrencySchema,
  timezone: organizationTimezoneSchema,
  fiscalYearStart: z.string().regex(/^\d{2}-\d{2}$/).refine(value => {
    const [month, day] = value.split("-").map(Number);
    return day >= 1 && day <= [0,31,28,31,30,31,30,31,31,30,31,30,31][month];
  }, "Use MM-DD valid every year."),
  salesThreshold: z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/)
    .describe("Exact nonnegative decimal string with at most two fractional digits."),
});
export type CompanySettings = z.infer<typeof companySettingsSchema>;
export const settingsPatch = companySettingsSchema.partial();
