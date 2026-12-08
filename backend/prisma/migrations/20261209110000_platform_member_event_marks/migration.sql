-- platform.member.changed: the latest event applied per (company, person), kept even when the person has no Fleet
-- membership, so a late older grant can't create an admin after a newer removal. Additive, safe to run twice.
CREATE TABLE IF NOT EXISTS "PlatformMemberEventMark" (
    "companyId" TEXT NOT NULL,
    "personSub" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "deliveryId" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PlatformMemberEventMark_pkey" PRIMARY KEY ("companyId", "personSub")
);
