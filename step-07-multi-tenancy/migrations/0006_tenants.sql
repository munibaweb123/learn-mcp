-- Tenant registry: which companies this server knows, their isolation tier
-- and the allowlisted database destination.
--
-- It holds no credentials. Connection strings live only in Hyperdrive.
-- Better Auth remains the source of membership and roles: this table has no
-- member data and no foreign key that could cascade a routing decision away.
--
-- status:
--   provisioning  the organization exists but its database is not ready yet
--   active        the only state that may serve traffic
--   suspended     temporarily refused (for example a billing hold)
--   closing       data removal in progress; refused
--   closed        kept for the record; refused
CREATE TABLE "tenants" (
  "org_id" TEXT NOT NULL PRIMARY KEY,
  "tier" TEXT NOT NULL CHECK ("tier" IN ('shared', 'enterprise')),
  -- An opaque binding name, never a connection string. Uppercase segments only.
  "database_binding" TEXT NOT NULL CHECK (
    "database_binding" <> '' AND "database_binding" NOT GLOB '*[^A-Z0-9_]*'
  ),
  "status" TEXT NOT NULL CHECK (
    "status" IN ('provisioning', 'active', 'suspended', 'closing', 'closed')
  ),
  "created_at" INTEGER NOT NULL CHECK ("created_at" >= 0),
  "updated_at" INTEGER NOT NULL CHECK ("updated_at" >= "created_at"),
  -- The shared tier is exactly the shared binding; enterprise is another one.
  CHECK (
    ("tier" = 'shared' AND "database_binding" = 'HYPERDRIVE')
    OR ("tier" = 'enterprise' AND "database_binding" <> 'HYPERDRIVE')
  )
);

CREATE INDEX "tenants_status_idx" ON "tenants" ("status");
