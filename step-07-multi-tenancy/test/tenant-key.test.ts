/**
 * Tenant-scoped name tests.
 *
 * Pure functions with no binding, database or network: each case proves one
 * segment rule from TENANCY.md section D.
 */
import { describe, expect, it } from "vitest";
import { TenantKeyError, tenantKey, type TenantContext } from "../src/tenant";

const context: TenantContext = {
  orgId: "org-1",
  userId: "user-1",
  role: "member",
  tier: "shared",
  membershipId: "member-1",
  roleSnapshot: "member",
};

describe("tenantKey", () => {
  it("prefixes the company and joins the parts with colons", () => {
    expect(tenantKey(context, "settings")).toBe("org:org-1:settings");
    expect(tenantKey(context, "draft", "order")).toBe("org:org-1:draft:order");
  });

  it("keeps two companies apart for the same part", () => {
    expect(tenantKey(context, "settings")).not.toBe(
      tenantKey({ ...context, orgId: "org-2" }, "settings"),
    );
  });

  it.each([
    ["empty", ""],
    ["with a colon", "org:1"],
    ["with a slash", "org/1"],
    ["with a space", "org 1"],
    ["with a line break", "org\n1"],
    ["too long", "a".repeat(129)],
  ])("rejects an organization id that is %s", (_label, orgId) => {
    expect(() => tenantKey({ ...context, orgId }, "settings")).toThrow(TenantKeyError);
  });

  it.each([
    ["empty", ""],
    ["with a colon", "set:tings"],
    ["with a slash", "set/tings"],
    ["with a space", "set tings"],
    ["too long", "a".repeat(129)],
  ])("rejects a part that is %s", (_label, part) => {
    expect(() => tenantKey(context, part)).toThrow(TenantKeyError);
  });

  it("requires at least one part", () => {
    expect(() => tenantKey(context)).toThrow(TenantKeyError);
  });

  it("rejects a missing context instead of using a default company", () => {
    expect(() => tenantKey(undefined, "settings")).toThrow(TenantKeyError);
    expect(() => tenantKey(null, "settings")).toThrow(TenantKeyError);
  });

  it("never puts the rejected value in the error message", () => {
    try {
      tenantKey({ ...context, orgId: "org:1" }, "settings");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TenantKeyError);
      expect((error as Error).message).not.toContain("org:1");
    }
  });
});
