// The database side of the platform outbox (PlatformSyncQueue,
// PlatformLink), for lib/platform/outbox.js and the backfill. db is the
// Prisma client or a transaction.
import { QUEUE_KIND } from "./outbox.js";

const LEASE_MS = 5 * 60 * 1000;
// PlatformLink kind marking a company the platform set up (platform.module.enabled; lib/platform/moduleEnabled.js).
export const PLATFORM_SETUP_KIND = "platform_setup";

// Times are the app's clock, passed in, never the database's now(): like
// every other DateTime in this schema they are UTC in "timestamp without time
// zone" columns, which the database's now() would only match on a server
// whose time zone is UTC.

// Queues a company to be (re)sent. One row per company: a pending row's
// version goes up (and it is due now), a done row is re-armed. Inside a
// transaction it is part of that write (registration); called on its own
// (enqueueCompanySyncSafely) a failure is only logged, as the backfill
// catches anything missed.
export async function enqueueCompanySync(db, companyId, now = new Date()) {
  await db.$executeRaw`
    INSERT INTO "PlatformSyncQueue" ("kind", "localId", "nextAttemptAt", "enqueuedAt")
    VALUES (${QUEUE_KIND}, ${String(companyId)}, ${now}, ${now})
    ON CONFLICT ("kind", "localId") DO UPDATE SET
      "version" = "PlatformSyncQueue"."version" + 1,
      "attempts" = CASE WHEN "PlatformSyncQueue"."doneAt" IS NULL THEN "PlatformSyncQueue"."attempts" ELSE 0 END,
      "nextAttemptAt" = CASE WHEN "PlatformSyncQueue"."doneAt" IS NULL
                             THEN LEAST("PlatformSyncQueue"."nextAttemptAt", EXCLUDED."nextAttemptAt")
                             ELSE EXCLUDED."nextAttemptAt" END,
      "lastError" = CASE WHEN "PlatformSyncQueue"."doneAt" IS NULL THEN "PlatformSyncQueue"."lastError" ELSE NULL END,
      "doneAt" = NULL`;
}

export function enqueueCompanySyncSafely(db, companyId) {
  return enqueueCompanySync(db, companyId).catch((err) =>
    console.error(`[platform] could not queue company ${companyId}:`, err.message)
  );
}

export function prismaQueue(db) {
  return {
    // Up to `limit` due rows, leased for 5 minutes so an overlapping run skips them.
    async claim(limit, now = new Date()) {
      const rows = await db.$queryRaw`
        WITH due AS (
          SELECT "id" FROM "PlatformSyncQueue"
           WHERE "doneAt" IS NULL AND "nextAttemptAt" <= ${now}
             AND ("lockedUntil" IS NULL OR "lockedUntil" < ${now})
           ORDER BY "nextAttemptAt", "id"
           LIMIT ${Math.max(0, Math.trunc(limit))}
           FOR UPDATE SKIP LOCKED
        )
        UPDATE "PlatformSyncQueue" q
           SET "lockedUntil" = ${new Date(now.getTime() + LEASE_MS)}, "attempts" = q."attempts" + 1
          FROM due WHERE q."id" = due."id"
        RETURNING q."id", q."kind", q."localId", q."companyId", q."version", q."attempts", q."waits"`;
      return rows.sort((a, b) => a.id - b.id);
    },

    // Sent as it was at `version`; if it changed since, handed back to be sent again at once.
    async done(id, version) {
      const { count } = await db.platformSyncQueue.updateMany({
        where: { id, version, doneAt: null },
        data: { doneAt: new Date(), lockedUntil: null, lastError: null },
      });
      if (count) return true;
      await db.platformSyncQueue.updateMany({ where: { id, doneAt: null }, data: { lockedUntil: null, nextAttemptAt: new Date() } });
      return false;
    },

    // Waiting for something else (RetryLater): due again after retryInSeconds, the claim's attempt given back.
    async wait(id, reason, retryInSeconds) {
      await db.platformSyncQueue.updateMany({
        where: { id, doneAt: null },
        data: {
          lockedUntil: null,
          lastError: String(reason).slice(0, 500),
          nextAttemptAt: new Date(Date.now() + retryInSeconds * 1000),
          attempts: { decrement: 1 },
          waits: { increment: 1 },
        },
      });
    },

    async failed(id, error, retryInSeconds) {
      await db.platformSyncQueue.updateMany({
        where: { id, doneAt: null },
        data: {
          lockedUntil: null,
          lastError: String(error).slice(0, 500),
          nextAttemptAt: new Date(Date.now() + retryInSeconds * 1000),
        },
      });
    },
  };
}

export const TENANT_LINK_INDEX = "PlatformLink_tenant_platformId_key";

// At start (Index.js): warns when the partial unique index on tenant links is missing (the migration skips it when
// old duplicates exist). Set-up from the platform still holds one company per platform company through its lock, but
// the index is the guarantee. Never throws. -> true when the index is there.
export async function checkTenantLinkIndex(db, log = console) {
  try {
    const rows = await db.$queryRaw`SELECT 1 AS found FROM pg_indexes WHERE indexname = ${TENANT_LINK_INDEX}`;
    if (rows.length) return true;
    log.warn(`[platform] the index ${TENANT_LINK_INDEX} is missing: one platform company could be linked to two Fleet companies. Remove the duplicate tenant links in "PlatformLink", then make the index (migration 20261207100000_portal_stage1).`);
    return false;
  } catch (err) {
    log.warn(`[platform] could not check the index ${TENANT_LINK_INDEX}:`, err?.message || err);
    return false;
  }
}

export async function recordPlatformLink(db, kind, localId, platformId) {
  await db.platformLink.upsert({
    where: { kind_localId: { kind, localId } },
    create: { kind, localId, platformId },
    update: { registeredAt: new Date(), ...(platformId ? { platformId } : {}) },
  });
}

// A company as the outbox sends it: its first owner's email is the contact.
export async function loadCompanyForSync(db, id) {
  const company = await db.company.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      slug: true,
      status: true,
      createdAt: true,
      memberships: {
        where: { role: "COMPANY_OWNER" },
        orderBy: { createdAt: "asc" },
        take: 1,
        select: { user: { select: { email: true } } },
      },
    },
  });
  if (!company) return null;
  const { memberships, ...rest } = company;
  // set up from the platform (platform.module.enabled): the platform's own, never registered by Fleet
  const platformMade = !!(await db.platformLink.findUnique({ where: { kind_localId: { kind: PLATFORM_SETUP_KIND, localId: id } } }));
  return { ...rest, ownerEmail: memberships[0]?.user?.email ?? null, platformMade };
}
