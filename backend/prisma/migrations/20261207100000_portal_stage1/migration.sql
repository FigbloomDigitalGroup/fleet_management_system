-- ERP portal, stage 1 (ERP PORTAL_CONTRACT.md 11.3): a Figbloom (platform) company is never linked to two Fleet
-- companies. platform.module.enabled sets a company up from the platform (lib/platform/moduleEnabled.js); with two
-- deliveries at the same moment, the second link fails here and rolls back.
--
-- Additive and safe on start: if links that break the rule exist already (none are expected: each Fleet company
-- registers its own platform company), the index is not made and a warning is logged, so the API still starts. The
-- set-up also takes a lock per platform company while it makes one, so the rule holds without the index too.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "PlatformLink"
     WHERE "kind" = 'tenant' AND "platformId" IS NOT NULL
     GROUP BY "platformId" HAVING COUNT(*) > 1
  ) THEN
    RAISE WARNING 'PlatformLink: one platform company is linked to several Fleet companies; "PlatformLink_tenant_platformId_key" not made';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS "PlatformLink_tenant_platformId_key"
      ON "PlatformLink" ("platformId")
      WHERE "kind" = 'tenant' AND "platformId" IS NOT NULL;
  END IF;
END $$;

-- How many times an outbox row has waited for something else (a member report for a company not on the platform yet):
-- the wait backs off with it, and a wait isn't counted as a failed attempt. Additive, with a default.
ALTER TABLE "PlatformSyncQueue" ADD COLUMN IF NOT EXISTS "waits" INTEGER NOT NULL DEFAULT 0;
