-- One enterprise company per Hyperdrive slot.
--
-- The registry maps an organization to the binding its dedicated database is
-- reached through. Two enterprise organizations on one binding would share a
-- database, so the slot is unique among enterprise rows. Shared-tier rows all
-- use HYPERDRIVE and are deliberately outside this index.
--
-- A closed enterprise row keeps reserving its binding until an operator
-- removes or archives it.
CREATE UNIQUE INDEX "tenants_enterprise_binding_unique"
ON "tenants" ("database_binding")
WHERE "tier" = 'enterprise';
