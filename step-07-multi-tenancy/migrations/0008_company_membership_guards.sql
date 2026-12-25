-- Fail on ambiguous legacy rows. Never silently merge memberships.
ALTER TABLE invitation ADD COLUMN inviterMembershipId TEXT;
CREATE UNIQUE INDEX member_company_user ON member(organizationId, userId);
CREATE UNIQUE INDEX invitation_pending_email
  ON invitation(organizationId, lower(email)) WHERE status = 'pending';

-- Better Auth generates the invitation ID and serializes dates as ISO strings.
CREATE TRIGGER invitation_guard BEFORE INSERT ON invitation
BEGIN
  SELECT CASE WHEN NEW.role IS NOT 'member' OR NEW.status <> 'pending'
    OR NEW.email <> lower(trim(NEW.email))
    OR unixepoch(NEW.expiresAt) IS NULL
    OR unixepoch(NEW.expiresAt) NOT BETWEEN unixepoch()+1 AND unixepoch()+86400
    OR NOT EXISTS (
      SELECT 1 FROM member m JOIN tenants t ON t.org_id=m.organizationId
      WHERE m.organizationId=NEW.organizationId AND m.userId=NEW.inviterId AND m.id=NEW.inviterMembershipId
        AND m.role IN ('owner','admin') AND t.status='active'
    ) OR EXISTS (
      SELECT 1 FROM member m JOIN user u ON u.id=m.userId
      WHERE m.organizationId=NEW.organizationId AND lower(u.email)=NEW.email
    ) THEN RAISE(ABORT,'invitation refused') END;
  UPDATE invitation SET status='canceled'
    WHERE organizationId=NEW.organizationId AND lower(email)=NEW.email
      AND status='pending' AND unixepoch(expiresAt)<=unixepoch();
END;

-- The guarded transition and member creation are one SQLite statement.
-- An insertion failure aborts the transition too.
CREATE TRIGGER invitation_join AFTER UPDATE OF status ON invitation
WHEN NEW.status='accepted'
BEGIN
  SELECT CASE WHEN OLD.status <> 'pending' OR NEW.role IS NOT 'member'
    OR coalesce(unixepoch(NEW.expiresAt),0)<=unixepoch()
    OR NOT EXISTS (
      SELECT 1 FROM tenants t JOIN member m ON m.organizationId=t.org_id
      WHERE t.org_id=NEW.organizationId AND t.status='active'
        AND m.userId=NEW.inviterId AND m.id=NEW.inviterMembershipId AND m.role IN ('owner','admin')
    ) OR (SELECT count(*) FROM user WHERE lower(email)=NEW.email)<>1
    THEN RAISE(ABORT,'invalid invitation') END;
  INSERT INTO member(id,organizationId,userId,role,createdAt)
    SELECT lower(hex(randomblob(16))),NEW.organizationId,id,'member',
           strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM user WHERE lower(email)=NEW.email AND emailVerified=1;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'membership refused') END;
END;

-- Better Auth's generic verification table lacks atomic attempt accounting.
CREATE TABLE mailbox_challenge (
  invitation_id TEXT PRIMARY KEY NOT NULL REFERENCES invitation(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=64),
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0,1))
);

CREATE TRIGGER mailbox_proof AFTER UPDATE OF consumed ON mailbox_challenge
WHEN OLD.consumed=0 AND NEW.consumed=1
BEGIN
  UPDATE user SET emailVerified=1, updatedAt=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE id=NEW.user_id AND lower(email)=NEW.email AND emailVerified=0;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'mailbox proof refused') END;
END;
