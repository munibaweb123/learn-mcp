import { z } from "zod";
import type { createAuth } from "./auth";
import type { TenantContext } from "./tenant";
import type { MemberRemoval } from "./tenant-store";

type Auth = ReturnType<typeof createAuth>;
export const invitationEmail = z.string().trim().max(254).pipe(z.email()).transform(s => s.toLowerCase());
export const invitationId = z.uuid();

export async function issueInvitation(auth: Auth, ctx: TenantContext, recipient: string) {
  if (!["admin", "owner"].includes(ctx.roleSnapshot)) throw new Error("Admin required");
  const email = invitationEmail.parse(recipient);
  const { adapter } = await auth.$context;
  const id = crypto.randomUUID();
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + 86_400_000);
  // The insert trigger checks current authority and active status at write time.
  const saved = await adapter.create({
    model: "invitation", forceAllowId: true,
    data: { id, organizationId: ctx.orgId, inviterId: ctx.userId,
      inviterMembershipId: ctx.membershipId, email, role: "member",
      status: "pending", createdAt, expiresAt },
  });
  if (saved.id !== id) throw new Error("Invitation identity mismatch");
  return { id, expiresAt: expiresAt.toISOString() };
}

// D1's Better Auth adapter has no interactive transactions. Resolve the exact
// plugin row through the adapter and keep the final conditional DELETE in D1.
export async function matchesRemoval(auth: Auth, input: MemberRemoval) {
  const { adapter } = await auth.$context;
  return !!await adapter.findOne({
    model: "member",
    where: [
      { field: "id", value: input.memberId },
      { field: "organizationId", value: input.organizationId },
      { field: "userId", value: input.userId },
      { field: "role", value: input.expectedRole },
    ],
  });
}

export async function invitationDetails(db: D1Database, id: string, userId: string) {
  return db.prepare(`SELECT o.name, u.emailVerified AS verified
    FROM invitation i JOIN user u ON lower(u.email)=i.email
    JOIN organization o ON o.id=i.organizationId
    JOIN tenants t ON t.org_id=o.id AND t.status='active'
    JOIN member m ON m.id=i.inviterMembershipId AND m.userId=i.inviterId
      AND m.organizationId=o.id AND m.role IN ('admin','owner')
    WHERE i.id=? AND i.status='pending' AND i.role='member'
      AND unixepoch(i.expiresAt)>unixepoch() AND u.id=?`)
    .bind(id, userId).first<{ name: string; verified: number }>();
}

export async function proveMailbox(db: D1Database, id: string, userId: string, code: string) {
  const bytes = new TextEncoder().encode(id + ":" + code.trim().slice(0, 256));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const digest = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("");
  // Both wrong and successful submissions consume an attempt. Only the
  // transition to consumed fires the emailVerified update in this statement.
  const row = await db.prepare(`UPDATE mailbox_challenge
    SET attempts=attempts+1, consumed=(digest=?)
    WHERE invitation_id=? AND user_id=? AND attempts<5 AND consumed=0
      AND expires_at>unixepoch() AND EXISTS (
        SELECT 1 FROM invitation i JOIN user u ON u.id=mailbox_challenge.user_id
        WHERE i.id=mailbox_challenge.invitation_id AND i.email=mailbox_challenge.email
          AND lower(u.email)=i.email AND u.emailVerified=0
          AND i.status='pending' AND unixepoch(i.expiresAt)>unixepoch()
      ) RETURNING consumed`).bind(digest, id, userId).first<{ consumed: number }>();
  return row?.consumed === 1;
}

export async function acceptInvitation(db: D1Database, id: string, userId: string) {
  // invitation_join enforces active tenant and inviter authority and inserts
  // exactly one member. A failed insert aborts the status change.
  const result = await db.prepare(`UPDATE invitation SET status='accepted'
    WHERE id=? AND status='pending' AND role='member'
      AND unixepoch(expiresAt)>unixepoch()
      AND EXISTS (SELECT 1 FROM user u WHERE u.id=? AND u.emailVerified=1
        AND lower(u.email)=invitation.email)
      AND NOT EXISTS (SELECT 1 FROM member m
        WHERE m.organizationId=invitation.organizationId AND m.userId=?)
    RETURNING id`).bind(id, userId, userId).first<{id: string}>();
  return result?.id === id;
}
