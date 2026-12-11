CREATE TABLE "oauth_org_selection" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "flow_hash" TEXT NOT NULL UNIQUE,
  "user_id" TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "session_id" TEXT NOT NULL REFERENCES "session" ("id") ON DELETE CASCADE,
  "organization_id" TEXT NOT NULL REFERENCES "organization" ("id") ON DELETE CASCADE,
  "client_id" TEXT NOT NULL,
  "created_at" INTEGER NOT NULL,
  "expires_at" INTEGER NOT NULL,
  "consumed_at" INTEGER,
  CHECK ("expires_at" > "created_at"),
  CHECK ("consumed_at" IS NULL OR "consumed_at" >= "created_at")
);

CREATE INDEX "oauth_org_selection_pending_expiry_idx"
ON "oauth_org_selection" ("expires_at")
WHERE "consumed_at" IS NULL;
