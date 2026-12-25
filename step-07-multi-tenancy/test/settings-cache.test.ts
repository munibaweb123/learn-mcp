/**
 * Settings cache tests with a mocked KV binding (Node unit project).
 *
 * They prove key construction, TTL, validation and isolation. They do not
 * prove real KV behavior; that belongs to a Workers-runtime integration test.
 */
import { describe, expect, it } from "vitest";
import {
  createSettingsCache,
  SETTINGS_CACHE_TTL_SECONDS,
  settingsCacheKey,
} from "../src/settings-cache";
import { createFakeKV } from "./helpers/fake-bindings";

const settings = { fiscalYearStart: "01-01", salesThreshold: "0.00", currency: "USD", timezone: "America/New_York" };

describe("settingsCacheKey", () => {
  it("is always tenant-prefixed", () => {
    expect(settingsCacheKey({ orgId: "org-A" })).toBe("org:org-A:settings");
    expect(settingsCacheKey({ orgId: "org-B" })).toBe("org:org-B:settings");
  });

  it("refuses an invalid organization instead of building a global key", () => {
    expect(() => settingsCacheKey({ orgId: "org:A" })).toThrow();
    expect(() => settingsCacheKey({ orgId: "" })).toThrow();
  });
});

describe("createSettingsCache", () => {
  it("writes one tenant key with a 300 second TTL", async () => {
    const kv = createFakeKV();
    const cache = createSettingsCache(kv.namespace);

    await cache.set({ orgId: "org-A" }, settings);

    expect(kv.puts).toHaveLength(1);
    expect(kv.puts[0]?.key).toBe("org:org-A:settings");
    expect(JSON.parse(kv.puts[0]?.value ?? "{}")).toEqual(settings);
    expect(kv.puts[0]?.options).toEqual({ expirationTtl: 300 });
    expect(SETTINGS_CACHE_TTL_SECONDS).toBe(300);
  });

  it("rejects legacy entries and unexpected properties", async () => {
    const cache = createSettingsCache(createFakeKV({ initial: {
      "org:A:settings": JSON.stringify({ currency: "USD", timezone: "UTC" }),
      "org:B:settings": JSON.stringify({ ...settings, orgId: "A" }),
    } }).namespace);
    for (const orgId of ["A", "B"]) expect(await cache.get({ orgId })).toBeUndefined();
  });

  it("reads back only valid settings", async () => {
    const kv = createFakeKV({
      initial: {
        "org:org-A:settings": JSON.stringify(settings),
        "org:org-B:settings": "not json",
        "org:org-C:settings": JSON.stringify({ currency: "pkr", timezone: "Mars/Olympus" }),
      },
    });
    const cache = createSettingsCache(kv.namespace);

    expect(await cache.get({ orgId: "org-A" })).toEqual(settings);
    expect(await cache.get({ orgId: "org-B" })).toBeUndefined();
    expect(await cache.get({ orgId: "org-C" })).toBeUndefined();
    expect(await cache.get({ orgId: "org-D" })).toBeUndefined();
  });

  it("keeps each company's entry under its own key", async () => {
    const kv = createFakeKV();
    const cache = createSettingsCache(kv.namespace);

    await cache.set({ orgId: "org-A" }, settings);
    await cache.set({ orgId: "org-B" }, { ...settings, currency: "PKR", timezone: "Asia/Karachi" });

    expect(kv.puts.map((put) => put.key)).toEqual([
      "org:org-A:settings",
      "org:org-B:settings",
    ]);
    expect(await cache.get({ orgId: "org-A" })).toEqual(settings);
    expect(await cache.get({ orgId: "org-B" })).toEqual({
      ...settings, currency: "PKR",
      timezone: "Asia/Karachi",
    });
  });

  it("deletes only the requested company's key", async () => {
    const kv = createFakeKV({
      initial: {
        "org:org-A:settings": JSON.stringify(settings),
        "org:org-B:settings": JSON.stringify(settings),
      },
    });
    const cache = createSettingsCache(kv.namespace);

    await cache.invalidate({ orgId: "org-A" });

    expect(kv.deletes).toEqual(["org:org-A:settings"]);
    expect(kv.values.has("org:org-B:settings")).toBe(true);
  });

  it("refuses to write invalid settings", async () => {
    const kv = createFakeKV();
    const cache = createSettingsCache(kv.namespace);

    await expect(
      cache.set({ orgId: "org-A" }, { ...settings, currency: "pkr", timezone: "Asia/Karachi" }),
    ).rejects.toThrow();
    expect(kv.puts).toHaveLength(0);
  });
});
