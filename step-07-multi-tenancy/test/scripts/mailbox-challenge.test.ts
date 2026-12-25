import { describe, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { prepareChallenge } from "../../scripts/lib/mailbox-challenge.ts";
import { buildCfSubprocessInvocation } from "../../scripts/lib/operator-seed.ts";

describe("manual verification challenge", () => {
  it("creates independent 128-bit codes, with only the invitation-bound digest in SQL", async () => {
    const id = randomUUID();
    const first = await prepareChallenge(id);
    const next = await prepareChallenge(id);
    expect(first.code).toMatch(/^[0-9a-f]{32}$/);
    expect(first.code).not.toBe(next.code);
    expect(first.sql).not.toContain(first.code);
    expect(first.sql).toContain(createHash("sha256").update(id + ":" + first.code).digest("hex"));
    expect(first.sql).not.toMatch(/emailVerified\s*=\s*1/);
    expect(first.sql).toContain("unixepoch()+900");
    const cli = buildCfSubprocessInvocation("cf", ["d1", "query", "test", "--sql", first.sql], {platform: "win32"});
    expect(cli.args.join(" ")).not.toContain(first.code);
  });

  it.each(["", "x' OR 1=1 --", "not-an-id", "https://example.test/?id=" + randomUUID()])(
    "rejects non-UUID invitation input %s before building SQL", async id => {
      await expect(prepareChallenge(id)).rejects.toThrow();
    });
});
