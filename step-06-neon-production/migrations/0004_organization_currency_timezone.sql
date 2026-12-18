-- Company-level display settings for Step 06.
--
-- SQLite can only check the shape of a currency code and that a time zone name
-- is present. The Worker validates the full ISO 4217 and IANA lists before a
-- value is written (src/organization-settings.ts).

ALTER TABLE "organization"
  ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'PKR'
  CHECK (length("currency") = 3 AND "currency" GLOB '[A-Z][A-Z][A-Z]');

ALTER TABLE "organization"
  ADD COLUMN "timezone" TEXT NOT NULL DEFAULT 'Asia/Karachi'
  CHECK (length(trim("timezone")) > 0);
