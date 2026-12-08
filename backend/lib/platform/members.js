// Who is in each Fleet company, reported to the Figbloom platform
// (ERP PORTAL_CONTRACT.md 4.2): PUT /products/fleet/tenants/{companyId}/members
// { sub, status: "active" | "removed", is_admin }. The ERP portal lists a
// person's companies from what the products report, so a Fleet company only
// shows there once Fleet says who is in it.
//
// Through the same outbox as companies and HR (PlatformSyncQueue): kind
// "member", localId "<user id>:<company id>", the company kept on the row.
// The outbox's rules apply: leased rows, retry with backoff, one row per
// membership whose version goes up on every change. What is sent is decided
// when it is sent (the person's state then), so a late retry never sends
// something old; a change made while a send is on its way bumps the version,
// and the outbox sends again at once instead of beside it.
//
// - Only people with a Figbloom account (User.identitySub) are reported: the
//   platform knows people by their Cognito sub. Linking an account
//   (first Figbloom sign-in, an invitation, set-up from the platform) reports
//   every company the person is in.
// - "active": an active membership, an active account, and a role that uses
//   the web dashboard (drivers use the app: reported as "removed").
// - is_admin: the owner, or a Fleet-assigned admin with full access (the people
//   who manage the team). Admins granted only by the Figbloom company level
//   (Membership.companyAdmin) are reported with is_admin: false so the platform
//   never records them as Fleet product admins.
// - The company must be linked on the platform (its registration sent, or
//   set up from the platform). While its registration is still queued, the
//   report waits a minute and tries again; a company that isn't queued at all
//   (the platform settings were never set) drops it, as does a 404 from the
//   platform. The backfill (scripts/platformMembersBackfill.js) catches up.
//
// Nothing is queued while PLATFORM_MEMBERS is off.
import { PlatformError } from "./client.js";
import { platformMembersEnabled } from "./settings.js";
import { recordPlatformLink } from "./store.js";

export const MEMBER_KIND = "member";
// The company is still being registered: the report waits 1, 2, 4 ... minutes, at most 30. Once the company's own
// registration has failed (its row has a lastError), it waits the longest straight away: the company's own retries
// are what will fix it.
export const WAIT_FOR_LINK_SECONDS = 60;
export const MAX_WAIT_SECONDS = 30 * 60;
export function waitSeconds(waits, companyFailing = false) {
  if (companyFailing) return MAX_WAIT_SECONDS;
  return Math.min(MAX_WAIT_SECONDS, WAIT_FOR_LINK_SECONDS * 2 ** Math.max(0, Number(waits) || 0));
}

export const memberKey = (userId, companyId) => `${userId}:${companyId}`;
export function parseMemberKey(localId, rowCompanyId = null) {
  const at = String(localId).indexOf(":");
  if (at < 0) return { userId: String(localId), companyId: rowCompanyId };
  return { userId: localId.slice(0, at), companyId: localId.slice(at + 1) };
}

// An outbox error that isn't a failure: the row is tried again after
// retryInSeconds, without the backoff and without counting as an outage.
export class RetryLater extends Error {
  constructor(message, retryInSeconds) {
    super(message);
    this.name = "RetryLater";
    this.retryInSeconds = retryInSeconds;
  }
}

const ADMIN_ROLES = new Set(["COMPANY_OWNER"]);

/**
 * What to tell the platform about one person in one company, or null when
 * there is nothing to tell (no Figbloom account, or no such person).
 * person: { identitySub, userStatus, membership: { role, adminAccess, status, companyAdmin? } | null } | null
 */
export function memberReport(person) {
  const sub = person?.identitySub;
  if (!sub) return null;
  const m = person.membership;
  const active = !!m && m.status === "active" && (person.userStatus ?? "active") === "active" && m.role !== "DRIVER";
  const isAdmin = active && (ADMIN_ROLES.has(m.role) || (m.role === "ADMIN" && !m.companyAdmin && (m.adminAccess ?? "full") === "full"));
  return { sub, status: active ? "active" : "removed", is_admin: isAdmin };
}

/**
 * One "member" outbox row as PUT .../members. deps:
 *   client       a PlatformClient (putMember)
 *   loadMember   (userId, companyId) -> { identitySub, userStatus, membership } | null
 *   companyLink  (companyId) -> { linked, pending, failing }: whether the company is on the platform yet,
 *                whether its registration is queued, and whether that registration has failed (lastError)
 * -> { sent: true } | { sent: false, skipped } ; throws RetryLater to wait for the link.
 */
export async function sendMemberRow(row, { client, loadMember, companyLink }) {
  const { userId, companyId } = parseMemberKey(row.localId, row.companyId ?? null);
  if (!companyId) return { sent: false, skipped: "no_company" };
  const report = memberReport(await loadMember(userId, companyId));
  if (!report) return { sent: false, skipped: "not_on_figbloom" };
  const link = await companyLink(companyId);
  if (!link.linked) {
    if (link.pending) throw new RetryLater(`waiting: company ${companyId} is not on the platform yet`, waitSeconds(row.waits, link.failing));
    return { sent: false, skipped: "not_linked" };
  }
  try {
    await client.putMember(companyId, report);
  } catch (err) {
    // the platform doesn't know this company (or this sub): dropped; the backfill can send it again
    if (err instanceof PlatformError && err.status === 404) return { sent: false, skipped: "not_found" };
    throw err;
  }
  return { sent: true };
}

// ---- the database side

// Queues one membership to be (re)reported. One row per membership: a
// pending row's version goes up (and it is due now), a done row is re-armed.
// Does nothing while PLATFORM_MEMBERS is off.
export async function enqueueMemberSync(db, userId, companyId, { env = process.env, now = new Date() } = {}) {
  if (!platformMembersEnabled(env) || !userId || !companyId) return false;
  await db.$executeRaw`
    INSERT INTO "PlatformSyncQueue" ("kind", "localId", "companyId", "nextAttemptAt", "enqueuedAt")
    VALUES (${MEMBER_KIND}, ${memberKey(userId, companyId)}, ${String(companyId)}, ${now}, ${now})
    ON CONFLICT ("kind", "localId") DO UPDATE SET
      "version" = "PlatformSyncQueue"."version" + 1,
      "companyId" = COALESCE(EXCLUDED."companyId", "PlatformSyncQueue"."companyId"),
      "attempts" = CASE WHEN "PlatformSyncQueue"."doneAt" IS NULL THEN "PlatformSyncQueue"."attempts" ELSE 0 END,
      "nextAttemptAt" = CASE WHEN "PlatformSyncQueue"."doneAt" IS NULL
                             THEN LEAST("PlatformSyncQueue"."nextAttemptAt", EXCLUDED."nextAttemptAt")
                             ELSE EXCLUDED."nextAttemptAt" END,
      "lastError" = CASE WHEN "PlatformSyncQueue"."doneAt" IS NULL THEN "PlatformSyncQueue"."lastError" ELSE NULL END,
      "waits" = CASE WHEN "PlatformSyncQueue"."doneAt" IS NULL THEN "PlatformSyncQueue"."waits" ELSE 0 END,
      "doneAt" = NULL`;
  return true;
}

// Every company a person is in (their Figbloom account was just linked, or
// their account was switched on or off).
export async function enqueueUserMembers(db, userId, opts = {}) {
  if (!platformMembersEnabled(opts.env ?? process.env) || !userId) return 0;
  const rows = await db.membership.findMany({ where: { userId: String(userId) }, select: { companyId: true } });
  for (const { companyId } of rows) await enqueueMemberSync(db, userId, companyId, opts);
  return rows.length;
}

// Everyone in a company (its platform link is about to be written, or it was
// just set up from the platform).
export async function enqueueCompanyMembers(db, companyId, opts = {}) {
  if (!platformMembersEnabled(opts.env ?? process.env) || !companyId) return 0;
  const rows = await db.membership.findMany({ where: { companyId: String(companyId) }, select: { userId: true } });
  for (const { userId } of rows) await enqueueMemberSync(db, userId, companyId, opts);
  return rows.length;
}

/**
 * Writes a company's tenant link and, the first time it gets the platform's id, queues its people, in one transaction:
 * a member report can never be claimed before the link it needs is there (and dropped as "not linked"), and a failure
 * part-way leaves neither, so the registration's retry does both again.
 */
export async function recordTenantLink(db, companyId, platformId, opts = {}) {
  await db.$transaction(async (tx) => {
    const before = await tx.platformLink.findUnique({ where: { kind_localId: { kind: "tenant", localId: String(companyId) } } });
    await recordPlatformLink(tx, "tenant", String(companyId), platformId);
    if (!before?.platformId && platformId) await enqueueCompanyMembers(tx, companyId, opts);
  });
}

// For controllers: a failure is logged and never fails the request (the
// backfill picks up anything missed).
export function enqueueMemberSyncSafely(db, userId, companyId) {
  return enqueueMemberSync(db, userId, companyId).catch((err) =>
    console.error(`[platform] could not queue member ${userId} of ${companyId}:`, err.message)
  );
}

export function enqueueUserMembersSafely(db, userId) {
  return enqueueUserMembers(db, userId).catch((err) => console.error(`[platform] could not queue the companies of ${userId}:`, err.message));
}

// The person as the report needs them, or null when the user is gone.
export async function loadMemberForSync(db, userId, companyId) {
  const user = await db.user.findUnique({ where: { id: String(userId) }, select: { identitySub: true, status: true } });
  if (!user) return null;
  const membership = await db.membership.findUnique({
    where: { userId_companyId: { userId: String(userId), companyId: String(companyId) } },
    select: { role: true, adminAccess: true, status: true, companyAdmin: true },
  });
  return { identitySub: user.identitySub, userStatus: user.status, membership };
}

// Whether the company is on the platform (its tenant link has the
// platform's id), and whether its registration is waiting in the outbox.
export async function companyLinkState(db, companyId) {
  const link = await db.platformLink.findUnique({ where: { kind_localId: { kind: "tenant", localId: String(companyId) } } });
  if (link?.platformId) return { linked: true, pending: false, failing: false };
  const queued = await db.platformSyncQueue.findUnique({ where: { kind_localId: { kind: "company", localId: String(companyId) } } });
  const pending = !!queued && !queued.doneAt;
  return { linked: false, pending, failing: pending && !!queued.lastError };
}
