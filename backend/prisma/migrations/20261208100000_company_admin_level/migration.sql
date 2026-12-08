-- Company Admin level (platform.member.changed is_admin; lib/platform/memberChanged.js): a Figbloom company's Owners and
-- Admins are admins in every product. Fleet marks the admin rights it gave for that reason, and what the person had
-- before, so a later is_admin:false takes away only those rights; an admin made inside Fleet stays one.
--
-- Additive only: new nullable or defaulted columns, safe to run twice.
ALTER TABLE "Membership" ADD COLUMN IF NOT EXISTS "companyAdmin" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Membership" ADD COLUMN IF NOT EXISTS "roleBeforeCompanyAdmin" "Role";
ALTER TABLE "Membership" ADD COLUMN IF NOT EXISTS "accessBeforeCompanyAdmin" "AdminAccess";
ALTER TABLE "Membership" ADD COLUMN IF NOT EXISTS "companyAdminAt" TIMESTAMP(3);
