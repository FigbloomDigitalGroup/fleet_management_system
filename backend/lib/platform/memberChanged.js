// platform.member.changed (ERP PORTAL_CONTRACT.md 11.1): someone joined or left a Figbloom company, or became or
// stopped being an Owner or Admin there. It arrives at POST /api/platform/events (lib/platform/eventWebhook.js),
// signed like every platform webhook, and is applied only while PLATFORM_EVENTS=on.
//
//   {"event":{"type":"platform.member.changed","id","occurred_at","platform_tenant_id",
//     "data":{"user_sub","email","name","status","is_owner","is_admin","role"}}}
//
// is_admin is true for the company's Owners and Admins: they are admins in every product the company has. Fleet:
// - is_admin true: the person becomes an admin with full access in the Fleet company linked to that platform company
//   (joining it if they aren't in it). Someone who is already the owner or a full admin keeps that, unmarked, so it
//   is never taken away by the company level. Anything else they had (a staff role, a narrower admin access) is
//   remembered and the membership is marked as made admin by the company level (Membership.companyAdmin).
// - is_admin false (or they left the company): only rights the company level gave are taken back: the role and access
//   they had before, or, for someone who joined Fleet that way, the membership is disabled. An admin made inside Fleet
//   stays one. The last owner or full admin of a company is never demoted (logged; the event is still acknowledged).
// - Fleet's owner role is never touched, and nobody becomes an owner from this event.
// - Idempotent: a repeated delivery id does nothing, the same state twice changes nothing, and an event older than the
//   last one applied for that person in that company is skipped, even with no membership (PlatformMemberEventMark), (deliveries can arrive out of order; equal times are ordered by
//   delivery id). occurred_at is required (400 without it). The delivery is recorded in the same transaction.
// - A platform company not linked to Fleet, or a person with no Fleet user and nothing to grant: 200, ignored.
// Unknown fields are ignored.
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { adminUser, addedKey, ADDED_EMAIL_KIND, companyForTenant, EventRejectedError } from "./moduleEnabled.js";
import { enqueueMemberSync } from "./members.js";
import { enqueueStaffSync } from "./staffEvents.js";
import { teamAudit } from "../memberships.js";

export const MEMBER_CHANGED = "platform.member.changed";

const SUB = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

const AUDIT_ACTION = {
  added_admin: "company_admin_added",
  made_admin: "company_admin_granted",
  admin_removed: "company_admin_removed",
};

/** The body of a member.changed delivery -> { tenantId, sub, email, name, status, isAdmin, eventId, occurredAt }. */
export function parseMemberChanged(body) {
  const event = body?.event ?? {};
  const data = event.data ?? {};
  const tenantId = str(event.platform_tenant_id) ?? str(event.tenant_id);
  const sub = str(data.user_sub);
  if (!tenantId || !sub || !SUB.test(sub)) throw new EventRejectedError("platform_tenant_id and data.user_sub are required", 400);
  let isAdmin;
  if (typeof data.is_admin === "boolean") {
    isAdmin = data.is_admin;
  } else if (data.is_admin === undefined && typeof data.is_owner === "boolean") {
    isAdmin = data.is_owner;
  } else {
    throw new EventRejectedError("data.is_admin must be true or false", 400);
  }
  const email = str(data.email)?.toLowerCase() ?? null;
  const at = str(event.occurred_at);
  // occurred_at orders deliveries that arrive out of order: an undated event can't be placed, so it is refused
  if (!at || Number.isNaN(Date.parse(at))) throw new EventRejectedError("event.occurred_at is required (an ISO 8601 time)", 400);
  return {
    tenantId,
    sub,
    email: email && EMAIL.test(email) && email.length <= 254 ? email : null,
    name: str(data.name)?.slice(0, 200) ?? null,
    status: str(data.status) ?? "active",
    isAdmin,
    eventId: str(event.id)?.slice(0, 200) ?? null,
    occurredAt: new Date(at),
  };
}

const fullAdmin = (m) => m.status === "active" && (m.role === "COMPANY_OWNER" || (m.role === "ADMIN" && (m.adminAccess ?? "full") === "full"));

function isUniqueViolation(err) {
  return err?.code === "P2002" || err?.cause?.code === "23505" || /unique constraint/i.test(err?.message ?? "");
}

/**
 * Applies one delivery. deps: db, env?, hashPassword?, log?, now?, afterChange?(userId, companyId, result) (e.g. added email).
 * -> { outcome, companyId? }
 */
export async function applyMemberChanged(deliveryId, e, deps) {
  const { db, env = process.env, log = console } = deps;
  const hashPassword = deps.hashPassword ?? (() => bcrypt.hash(crypto.randomBytes(32).toString("base64url"), 10));
  if (!(e.occurredAt instanceof Date) || Number.isNaN(e.occurredAt.getTime())) throw new EventRejectedError("event.occurred_at is required", 400);
  const at = e.occurredAt;
  // what every event that reaches a membership writes: its time, and its delivery id to order equal times
  const mark = { companyAdminAt: at, companyAdminDeliveryId: deliveryId };
  const grant = e.isAdmin && e.status === "active";

  const companyId = await companyForTenant(db, e.tenantId);
  if (!companyId) return finish(db, deliveryId, e, null, "unknown_tenant");

  const run = () =>
    db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`fleet-member-changed:${companyId}`}))::text AS locked`;
      // checked again under the lock, and recorded in the same transaction as the change
      if (await tx.platformEventDelivery.findUnique({ where: { deliveryId } })) return { outcome: "duplicate" };
      const result = await change(tx);
      await record(tx, deliveryId, e, companyId, result.outcome);
      return result;
    });

  const change = async (tx) => {
      // ordered per (company, person), even with no membership: a late older grant can't undo a newer removal
      const key = { companyId_personSub: { companyId, personSub: e.sub } };
      const last = await tx.platformMemberEventMark.findUnique({ where: key });
      if (last && isStale({ companyAdminAt: last.occurredAt, companyAdminDeliveryId: last.deliveryId }, at, deliveryId)) return { outcome: "stale" };
      await tx.platformMemberEventMark.upsert({
        where: key,
        create: { companyId, personSub: e.sub, occurredAt: at, deliveryId },
        update: { occurredAt: at, deliveryId },
      });
      let user = await tx.user.findUnique({ where: { identitySub: e.sub }, select: { id: true, email: true } });
      if (!user && grant) {
        if (!e.email) return { outcome: "not_found" };
        const found = await adminUser(tx, { email: e.email, name: e.name }, { sub: e.sub, created: false }, hashPassword);
        if (found.leftOut) return { outcome: "left_out", reason: found.leftOut };
        user = found.user;
      }
      if (!user) return { outcome: "not_found" };

      const m = await tx.membership.findUnique({ where: { userId_companyId: { userId: user.id, companyId } } });
      if (m && isStale(m, at, deliveryId)) return { outcome: "stale" };

      if (grant) {
        if (!m) {
          await tx.membership.create({
            data: { userId: user.id, companyId, role: "ADMIN", adminAccess: "full", status: "active", companyAdmin: true, ...mark },
          });
          await tx.platformSyncQueue.upsert({
            where: { kind_localId: { kind: ADDED_EMAIL_KIND, localId: addedKey(user.id, companyId) } },
            create: { kind: ADDED_EMAIL_KIND, localId: addedKey(user.id, companyId), companyId },
            update: {},
          });
          await enqueueMemberSync(tx, user.id, companyId, { env });
          await enqueueStaffSync(tx, user.id, companyId, { env });
          return { outcome: "added_admin", userId: user.id, email: user.email, syncMember: true, audit: { role: "ADMIN", adminAccess: "full" } };
        }
        // a disabled membership is Fleet's own decision, unless the company level disabled it (see below)
        if (m.status !== "active" && !(m.companyAdmin && m.roleBeforeCompanyAdmin === null)) {
          await tx.membership.update({ where: { id: m.id }, data: mark });
          return { outcome: "disabled_here" };
        }
        if (m.companyAdmin || fullAdmin(m)) {
          const reenable = m.companyAdmin && m.status !== "active";
          const data = { ...mark };
          if (reenable) Object.assign(data, { status: "active", role: "ADMIN", adminAccess: "full" });
          await tx.membership.update({ where: { id: m.id }, data });
          if (!reenable) return { outcome: "already_admin" };
          await enqueueMemberSync(tx, user.id, companyId, { env });
          await enqueueStaffSync(tx, user.id, companyId, { env });
          return { outcome: "made_admin", userId: user.id, email: user.email, syncMember: true, audit: { reenabled: true, role: "ADMIN", adminAccess: "full" } };
        }
        await tx.membership.update({
          where: { id: m.id },
          data: { role: "ADMIN", adminAccess: "full", companyAdmin: true, roleBeforeCompanyAdmin: m.role, accessBeforeCompanyAdmin: m.adminAccess ?? null, ...mark },
        });
        await enqueueMemberSync(tx, user.id, companyId, { env });
        await enqueueStaffSync(tx, user.id, companyId, { env });
        return {
          outcome: "made_admin",
          userId: user.id,
          email: user.email,
          syncMember: true,
          audit: { previousRole: m.role, previousAdminAccess: m.adminAccess ?? null, role: "ADMIN", adminAccess: "full" },
        };
      }

      // not (or no longer) a company Owner or Admin
      if (!m) return { outcome: "not_found" };
      if (!m.companyAdmin || m.status !== "active") {
        await tx.membership.update({ where: { id: m.id }, data: mark });
        return { outcome: m.companyAdmin ? "already_removed" : "kept_fleet_admin" };
      }
      const others = await tx.membership.count({
        where: {
          companyId,
          status: "active",
          id: { not: m.id },
          OR: [{ role: "COMPANY_OWNER" }, { role: "ADMIN", OR: [{ adminAccess: "full" }, { adminAccess: null }] }],
        },
      });
      if (others === 0) return { outcome: "last_admin_kept" };
      const disabled = m.roleBeforeCompanyAdmin === null;
      const data = disabled
        ? { status: "disabled", ...mark }
        : { role: m.roleBeforeCompanyAdmin, adminAccess: m.accessBeforeCompanyAdmin, companyAdmin: false, roleBeforeCompanyAdmin: null, accessBeforeCompanyAdmin: null, ...mark };
      await tx.membership.update({ where: { id: m.id }, data });
      if (disabled) {
        const otherFleets = await tx.membership.count({ where: { userId: user.id, status: "active" } });
        if (!otherFleets) await tx.refreshToken.updateMany({ where: { userId: user.id, revoked: false }, data: { revoked: true } });
      }
      // Only report back to the platform when the person is still active in the company or their membership was
      // disabled here: if they were removed/suspended at the company level and restored to a prior Fleet role,
      // reporting status:"active" would reactivate them on the platform.
      const syncMember = disabled || e.status === "active";
      if (syncMember) await enqueueMemberSync(tx, user.id, companyId, { env });
      await enqueueStaffSync(tx, user.id, companyId, { env });
      return {
        outcome: "admin_removed",
        userId: user.id,
        email: user.email,
        syncMember,
        audit: disabled
          ? { disabled: true }
          : { disabled: false, restoredRole: m.roleBeforeCompanyAdmin, restoredAdminAccess: m.accessBeforeCompanyAdmin ?? null },
      };
  };

  const result = await run().catch((err) => (isUniqueViolation(err) ? run() : Promise.reject(err)));
  if (result.outcome === "last_admin_kept") log.warn(`[platform] ${MEMBER_CHANGED}: kept the last admin of company ${companyId} (delivery ${deliveryId})`);
  if (result.outcome === "left_out") log.warn(`[platform] ${MEMBER_CHANGED}: a company admin of ${e.tenantId} was left out of Fleet (${result.reason})`);
  if (AUDIT_ACTION[result.outcome]) {
    await teamAudit(db, {
      companyId,
      actorUserId: null,
      action: AUDIT_ACTION[result.outcome],
      targetUserId: result.userId,
      email: result.email ?? e.email ?? null,
      details: { source: MEMBER_CHANGED, deliveryId, ...result.audit },
    });
  }
  if (result.userId && deps.afterChange) await deps.afterChange(result.userId, companyId, result);
  return { outcome: result.outcome, companyId };
}

/**
 * Older than the last event applied; equal times are ordered by delivery id (a repeat is never newer). A legacy mark
 * with no delivery id (written before ids were kept) lets the first event at that same time apply, as in CRM; that
 * event stores its id, so any later tie is ordered.
 */
export function isStale(m, at, deliveryId) {
  if (!m.companyAdminAt) return false;
  const last = new Date(m.companyAdminAt).getTime();
  if (at.getTime() !== last) return at.getTime() < last;
  return m.companyAdminDeliveryId ? deliveryId <= m.companyAdminDeliveryId : false;
}

const record = (db, deliveryId, e, companyId, outcome) =>
  db.platformEventDelivery.create({ data: { deliveryId, eventId: e.eventId, type: MEMBER_CHANGED, companyId, personId: e.sub, outcome } });

async function finish(db, deliveryId, e, companyId, outcome) {
  try {
    await record(db, deliveryId, e, companyId, outcome);
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
  return { outcome, ...(companyId ? { companyId } : {}) };
}
