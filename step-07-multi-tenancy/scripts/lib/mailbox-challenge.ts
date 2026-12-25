// Shared by the operator and local D1 tests. No raw code in SQL or storage.
import { z } from "zod";

export async function prepareChallenge(invitation: string) {
  const id = z.uuid().parse(invitation);
  const hex = (bytes: Uint8Array) =>
    Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  const code = hex(crypto.getRandomValues(new Uint8Array(16)));
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id + ":" + code));
  const digest = hex(new Uint8Array(hash));
  // Only UUID and hex constants cross the operator CLI boundary.
  const sql = `INSERT INTO mailbox_challenge(invitation_id,user_id,email,digest,expires_at)
    SELECT i.id,u.id,i.email,'${digest}',min(unixepoch()+900,unixepoch(i.expiresAt))
    FROM invitation i JOIN user u ON lower(u.email)=i.email
    JOIN tenants t ON t.org_id=i.organizationId AND t.status='active'
    JOIN member m ON m.organizationId=t.org_id AND m.id=i.inviterMembershipId
      AND m.userId=i.inviterId AND m.role IN ('owner','admin')
    WHERE i.id='${id}' AND i.status='pending' AND i.role='member'
      AND unixepoch(i.expiresAt)>unixepoch() AND u.emailVerified=0
      AND (SELECT count(*) FROM user WHERE lower(email)=i.email)=1
    ON CONFLICT(invitation_id) DO UPDATE SET digest=excluded.digest,
      user_id=excluded.user_id,email=excluded.email,expires_at=excluded.expires_at,attempts=0
    WHERE consumed=0 AND expires_at<=unixepoch()
    RETURNING email`.replace(/\s+/g, " ");
  return { code, sql };
}
