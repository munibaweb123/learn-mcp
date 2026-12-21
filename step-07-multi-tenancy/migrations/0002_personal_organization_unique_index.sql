CREATE UNIQUE INDEX "organization_personalOwnerId_unique"
ON "organization" ("personalOwnerId")
WHERE "isPersonal" = 1
  AND "personalOwnerId" IS NOT NULL;