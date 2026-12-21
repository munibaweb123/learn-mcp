/**
 * The company settings cache in Workers KV (TENANCY.md, section H).
 *
 * Every key is built by `tenantKey`, so it always starts with the verified
 * company: `org:<orgId>:settings`. There is no global or default key to fall
 * back to, because a shared entry would hand one company another's settings.
 *
 * KV is a cache only. The `organization` row in D1 stays the source of truth,
 * and a stale or missing entry is always safe to read past.
 */
import { z } from "zod";
import {
  organizationCurrencySchema,
  organizationTimezoneSchema,
} from "./organization-settings";
import { tenantKey } from "./tenant";
import type { OrganizationSettings } from "./tenant-store";

/** Five minutes, as approved in TENANCY.md section H. */
export const SETTINGS_CACHE_TTL_SECONDS = 300;

/** Only a complete, valid settings object is ever cached or returned. */
const cachedSettingsSchema = z.object({
  currency: organizationCurrencySchema,
  timezone: organizationTimezoneSchema,
});

/** The only context a cache key needs: a verified organization. */
export type SettingsCacheContext = { orgId: string };

export type SettingsCache = {
  /** The cached settings, or undefined when absent, expired or malformed. */
  get(ctx: SettingsCacheContext): Promise<OrganizationSettings | undefined>;
  /** Stores validated settings for five minutes. */
  set(ctx: SettingsCacheContext, settings: OrganizationSettings): Promise<void>;
  /** Deletes this company's one settings key. */
  invalidate(ctx: SettingsCacheContext): Promise<void>;
};

export function settingsCacheKey(ctx: SettingsCacheContext): string {
  return tenantKey(ctx, "settings");
}

export function createSettingsCache(kv: KVNamespace): SettingsCache {
  return {
    async get(ctx) {
      const raw = await kv.get(settingsCacheKey(ctx));
      if (raw === null) return undefined;

      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        return undefined;
      }

      const parsed = cachedSettingsSchema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    },

    async set(ctx, settings) {
      // Validate before writing: an invalid value must never enter the cache.
      const parsed = cachedSettingsSchema.parse(settings);
      await kv.put(settingsCacheKey(ctx), JSON.stringify(parsed), {
        expirationTtl: SETTINGS_CACHE_TTL_SECONDS,
      });
    },

    async invalidate(ctx) {
      await kv.delete(settingsCacheKey(ctx));
    },
  };
}
