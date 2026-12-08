-- platform.member.changed: the delivery id of the last event applied to a membership, so two different events with
-- the same occurred_at are ordered (by delivery id) instead of the second being skipped. Additive, safe to run twice.
ALTER TABLE "Membership" ADD COLUMN IF NOT EXISTS "companyAdminDeliveryId" TEXT;
