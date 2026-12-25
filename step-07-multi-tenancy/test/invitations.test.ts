import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createAuthFixture, signInCookie, type AuthFixture } from "./helpers/auth-fixtures";
import { acceptInvitation, issueInvitation, proveMailbox, matchesRemoval } from "../src/invitations";
import { prepareChallenge } from "../scripts/lib/mailbox-challenge";
import { createTenantStore } from "../src/tenant-store";
import type { TenantContext } from "../src/tenant";

const db = env.AUTH_DB;
const store = createTenantStore(db);
let admin: AuthFixture;
let actor: TenantContext;
const origin = env.BETTER_AUTH_URL;

beforeAll(async () => {
  admin = await createAuthFixture();
  const [member] = await store.listMemberships(admin.userId);
  actor = { userId: admin.userId, orgId: admin.orgId, tier: "shared",
    role: "admin", roleSnapshot: "admin", membershipId: member.id };
});

async function setup() {
  const guest = await createAuthFixture();
  const { id } = await issueInvitation(admin.auth, actor, guest.email);
  const challenge = await prepareChallenge(id);
  const delivery = await db.prepare(challenge.sql).first<{email: string}>();
  expect(delivery?.email).toBe(guest.email);
  return { guest, id, ...challenge };
}

async function status(id: string) {
  return db.prepare("SELECT status FROM invitation WHERE id=?").bind(id).first("status");
}

async function formFor(id: string, session: string) {
  const url = origin + "/invitations/accept?id=" + id;
  const response = await exports.default.fetch(url, { headers: { cookie: session } });
  const body = await response.text();
  const proof = response.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  const csrf = Object.fromEntries(Array.from(body.matchAll(/name="(csrf_\w+)" value="([^"]+)"/g), m => [m[1], m[2]]));
  const submit = (fields: Record<string,string>, source: string | null = origin, cookie = session + "; " + proof) =>
    exports.default.fetch(url, { method: "POST", headers: { cookie, ...(source === null ? {} : { origin: source }),
      "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...csrf, ...fields }).toString() });
  return { response, body, submit, proof, csrf };
}

describe("D1 member invitation lifecycle", () => {
  it("rejects invalid origins and CSRF proofs before spending a mailbox attempt", async () => {
    const { guest, id, code } = await setup();
    // Create two real sessions without spending the HTTP sign-in limit for other tests.
    const newSession = async () => {
      const response = await guest.auth.api.signInEmail({
        body: { email: guest.email, password: guest.password }, asResponse: true,
      });
      expect(response.status).toBe(200);
      return response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    };
    const session = await newSession();
    const form = await formFor(id, session);
    const { headers } = form.response;
    expect(headers.get("referrer-policy")).toBe("strict-origin");
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    const attempts = () => db.prepare("SELECT attempts FROM mailbox_challenge WHERE invitation_id=?")
      .bind(id).first("attempts");
    const verify = { action: "verify", code };
    for (const source of ["null", null, "https://other.example"]) {
      expect((await form.submit(verify, source)).status).toBe(403);
      expect(await attempts()).toBe(0);
    }
    expect((await form.submit(verify, origin, session)).status).toBe(403);
    expect((await form.submit(verify, origin, session + "; " + form.proof + "x")).status).toBe(403);
    const otherSession = await newSession();
    expect((await formFor(id, otherSession)).response.status).toBe(200);
    expect((await form.submit(verify, origin, otherSession + "; " + form.proof)).status).toBe(403);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Number(form.csrf.csrf_exp) * 1000);
    try {
      expect((await form.submit(verify)).status).toBe(403);
    } finally {
      clock.mockRestore();
    }
    expect(await attempts()).toBe(0);
    expect((await form.submit({ action: "verify", code: "incorrect" })).status).toBe(403);
    expect(await attempts()).toBe(1);
    expect((await form.submit(verify)).status).toBe(200);
    expect(await attempts()).toBe(2);
    const accept = await formFor(id, session);
    expect((await accept.submit({ ...form.csrf, action: "accept" })).status).toBe(403);
    expect(await status(id)).toBe("pending");
    expect((await accept.submit({ action: "accept" })).status).toBe(200);
  });

  it("requires the matching browser session, correct mailbox proof and deliberate CSRF-bound acceptance", async () => {
    const { guest, id, code, sql } = await setup();
    expect(sql).not.toContain(code);
    const record = await db.prepare("SELECT * FROM mailbox_challenge WHERE invitation_id=?").bind(id).first();
    expect(JSON.stringify(record)).not.toContain(code);
    expect((await formFor(id, "")).response.status).toBe(401);
    expect((await formFor(id, await signInCookie(admin))).response.status).toBe(403);
    const cookie = await signInCookie(guest);
    const first = await formFor(id, cookie);
    expect(first.response.status).toBe(200);
    expect(first.body).toContain("Verify email");
    expect((await first.submit({ action: "accept" })).status).toBe(403);
    expect((await first.submit({ action: "verify", code, csrf_sig: "invalid" })).status).toBe(403);
    expect((await first.submit({ action: "verify", code }, "https://other.example")).status).toBe(403);
    expect((await first.submit({ action: "verify", code })).status).toBe(200);
    expect(await status(id)).toBe("pending");
    expect(await proveMailbox(db, id, guest.userId, code)).toBe(false);
    const second = await formFor(id, cookie);
    expect(second.body).toContain("Accept as member");
    expect((await second.submit({ action: "accept", csrf_nonce: "wrong" })).status).toBe(403);
    expect((await second.submit({ action: "accept" })).status).toBe(200);
    expect((await second.submit({ action: "accept" })).status).toBe(403);
    expect(await status(id)).toBe("accepted");
    expect(await store.listCompanies(guest.userId)).toHaveLength(2);
    const [joined] = await store.findMemberships(guest.userId, actor.orgId);
    expect(joined.role).toBe("member");
    const input = { memberId: joined.id, organizationId: actor.orgId, userId: guest.userId,
      actorMembershipId: actor.membershipId, actorUserId: actor.userId, actorRoleSnapshot: "admin", expectedRole: "member" };
    expect(await matchesRemoval(admin.auth, input)).toBe(true);
    expect(await store.removeMember(input)).toBe(true);
    expect(await matchesRemoval(admin.auth, input)).toBe(false);
    expect(await store.listMemberships(guest.userId)).toHaveLength(1);
  });

  it("enforces expiry, five guesses and single use across simultaneous submissions", async () => {
    const { guest, id, code } = await setup();
    const prove = (value: string) => proveMailbox(db, id, guest.userId, value);
    await Promise.all(Array.from({length: 7}, () => prove("incorrect")));
    expect(await prove(code)).toBe(false);
    expect(await db.prepare("SELECT attempts FROM mailbox_challenge WHERE invitation_id=?").bind(id).first("attempts")).toBe(5);
    await db.prepare("UPDATE mailbox_challenge SET expires_at=0 WHERE invitation_id=?").bind(id).run();
    const fresh = await prepareChallenge(id);
    await db.prepare(fresh.sql).run();
    expect(await prove(code)).toBe(false);
    const results = await Promise.all([prove(fresh.code), prove(fresh.code)]);
    expect(results.sort()).toEqual([false, true]);
    const accept = () => acceptInvitation(db, id, guest.userId);
    expect((await Promise.all([accept(), accept()])).sort()).toEqual([false, true]);
    expect(await store.findMemberships(guest.userId, actor.orgId)).toHaveLength(1);
    await expect(db.prepare("INSERT INTO member VALUES (?, ?, ?, 'member', CURRENT_TIMESTAMP)")
      .bind(crypto.randomUUID(), actor.orgId, guest.userId).run()).rejects.toThrow(/UNIQUE/);
  });

  it("rejects expired challenges, changed mailboxes, expired and duplicate invitations", async () => {
    const { guest, id, code } = await setup();
    const invitation = await db.prepare("SELECT * FROM invitation WHERE id=?").bind(id).first<{createdAt:string; expiresAt:string}>();
    expect(Date.parse(invitation!.expiresAt)-Date.parse(invitation!.createdAt)).toBe(86_400_000);
    await expect(issueInvitation(admin.auth, actor, guest.email.toUpperCase())).rejects.toThrow();
    await db.prepare("UPDATE user SET email=? WHERE id=?").bind("changed@example.test", guest.userId).run();
    expect(await proveMailbox(db, id, guest.userId, code)).toBe(false);
    await db.prepare("UPDATE user SET email=? WHERE id=?").bind(guest.email, guest.userId).run();
    await db.prepare("UPDATE mailbox_challenge SET expires_at=0 WHERE invitation_id=?").bind(id).run();
    expect(await proveMailbox(db, id, guest.userId, code)).toBe(false);
    await db.prepare("UPDATE invitation SET expiresAt='2000-01-01' WHERE id=?").bind(id).run();
    expect(await acceptInvitation(db, id, guest.userId)).toBe(false);
    expect((await issueInvitation(admin.auth, actor, guest.email)).id).not.toBe(id);
    expect(await status(id)).toBe("canceled");
  });

  it("leaves proof unused on a failed Better Auth user update and rejects a verified different mailbox", async () => {
    const { guest, id, code } = await setup();
    await db.prepare("CREATE TRIGGER fail_proof BEFORE UPDATE OF emailVerified ON user BEGIN SELECT RAISE(ABORT,'forced failure'); END").run();
    try {
      await expect(proveMailbox(db, id, guest.userId, code)).rejects.toThrow();
      expect(await db.prepare("SELECT consumed FROM mailbox_challenge WHERE invitation_id=?").bind(id).first("consumed")).toBe(0);
    } finally {
      await db.prepare("DROP TRIGGER fail_proof").run();
    }
    expect(await proveMailbox(db, id, guest.userId, code)).toBe(true);
    const other = await setup();
    expect(await acceptInvitation(db, other.id, guest.userId)).toBe(false);
    expect(await status(other.id)).toBe("pending");
  });

  it("serializes concurrent invitations and fails closed after expiration even with a verified mailbox", async () => {
    const guest = await createAuthFixture();
    const invite = () => issueInvitation(admin.auth, actor, guest.email);
    const attempts = await Promise.allSettled([invite(), invite()]);
    expect(attempts.filter(x => x.status === "fulfilled")).toHaveLength(1);
    const success = attempts.find(x => x.status === "fulfilled")!;
    const id = success.value.id;
    const { code, sql } = await prepareChallenge(id);
    await db.prepare(sql).run();
    expect(await proveMailbox(db, id, guest.userId, code)).toBe(true);
    await db.prepare("UPDATE invitation SET expiresAt='2000-01-01' WHERE id=?").bind(id).run();
    expect(await acceptInvitation(db, id, guest.userId)).toBe(false);
    expect(await store.findMemberships(guest.userId, actor.orgId)).toHaveLength(0);
  });

  it("rolls back the status change on membership insertion failure", async () => {
    const { guest, id, code } = await setup();
    expect(await proveMailbox(db, id, guest.userId, code)).toBe(true);
    await db.prepare("CREATE TRIGGER fail_join BEFORE INSERT ON member BEGIN SELECT RAISE(ABORT,'forced failure'); END").run();
    try {
      await expect(acceptInvitation(db, id, guest.userId)).rejects.toThrow();
      expect(await status(id)).toBe("pending");
      expect(await store.findMemberships(guest.userId, actor.orgId)).toHaveLength(0);
    } finally {
      await db.prepare("DROP TRIGGER fail_join").run();
    }
  });

  it("rejects self invites, stale authority, suspended companies and demotion before acceptance", async () => {
    const { guest, id, code } = await setup();
    expect(await proveMailbox(db, id, guest.userId, code)).toBe(true);
    await expect(issueInvitation(admin.auth, actor, admin.email)).rejects.toThrow();
    const invite = () => issueInvitation(admin.auth, actor, "other@example.test");
    await db.prepare("UPDATE tenants SET status='suspended' WHERE org_id=?").bind(actor.orgId).run();
    try {
      await expect(invite()).rejects.toThrow();
      await expect(acceptInvitation(db, id, guest.userId)).rejects.toThrow();
    } finally {
      await db.prepare("UPDATE tenants SET status='active' WHERE org_id=?").bind(actor.orgId).run();
    }
    await db.prepare("UPDATE member SET role='member' WHERE id=?").bind(actor.membershipId).run();
    try {
      await expect(invite()).rejects.toThrow();
      await expect(acceptInvitation(db, id, guest.userId)).rejects.toThrow();
      expect(await status(id)).toBe("pending");
    } finally {
      await db.prepare("UPDATE member SET role='admin' WHERE id=?").bind(actor.membershipId).run();
    }
  });

  it("closes alternative browser organization write endpoints", async () => {
    const cookie = await signInCookie(admin);
    for (const path of ["invite-member", "accept-invitation", "remove-member", "update-member-role", "leave", "delete"]) {
      const response = await admin.auth.handler(new Request(origin + "/api/auth/organization/" + path, {
        method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: "{}",
      }));
      expect(response.status, path).toBe(404);
    }
  });
});
