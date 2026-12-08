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
//   last one applied for that membership is skipped (deliveries can arrive out of order).
// - A platform company not linked to Fleet, or a person with no Fleet user and nothing to grant: 200, ignored.
// Unknown fields are ignored.
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { adminUser, addedKey, ADDED_EMAIL_KIND, companyForTenant, EventRejectedError } from "./moduleEnabled.js";

export const MEMBER_CHANGED = "platform.member.changed";

const SUB = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** The body of a member.changed delivery -> { tenantId, sub, email, name, status, isAdmin, eventId, occurredAt }. */
export function parseMemberChanged(body) {
  const event = body?.event ?? {};
  const data = event.data ?? {};
  const tenantId = str(event.platform_tenant_id) ?? str(event.tenant_id);
  const sub = str(data.user_sub);
  if (!tenantId || !sub || !SUB.test(sub)) throw new EventRejectedError("platform_tenant_id and data.user_sub are required", 400);
  if (typeof data.is_admin !== "boolean") throw new EventRejectedError("data.is_admin must be true or false", 400);
  const email = str(data.email)?.toLowerCase() ?? null;
  const at = str(event.occurred_at);
  return {
    tenantId,
    sub,
    email: email && EMAIL.test(email) && email.length <= 254 ? email : null,
    name: str(data.name)?.slice(0, 200) ?? null,
    status: str(data.status) ?? "active",
    isAdmin: data.is_admin === true,
    eventId: str(event.id)?.slice(0, 200) ?? null,
    occurredAt: at && !Number.isNaN(Date.parse(at)) ? new Date(at) : null,
  };
}

const fullAdmin = (m) => m.status === "active" && (m.role === "COMPANY_OWNER" || (m.role === "ADMIN" && m.adminAccess === "full"));

function isUniqueViolation(err) {
  return err?.code === "P2002" || err?.cause?.code === "23505" || /unique constraint/i.test(err?.message ?? "");
}

/**
 * Applies one delivery. deps: db, hashPassword?, log?, now?, afterChange?(userId, companyId) (member reports, staff sync).
 * -> { outcome, companyId? }
 */
export async function applyMemberChanged(deliveryId, e, deps) {
  const { db, log = console } = deps;
  const hashPassword = deps.hashPassword ?? (() => bcrypt.hash(crypto.randomBytes(32).toString("base64url"), 10));
  const at = e.occurredAt ?? (deps.now ? deps.now() : new Date());
  const grant = e.isAdmin && e.status === "active";

  const companyId = await companyForTenant(db, e.tenantId);
  if (!companyId) return finish(db, deliveryId, e, null, "unknown_tenant");

  const run = () =>
    db.$transaction(async (tx) => {
      let user = await tx.user.findUnique({ where: { identitySub: e.sub }, select: { id: true } });
      if (!user && grant) {
        if (!e.email) return { outcome: "not_found" };
        const found = await adminUser(tx, { email: e.email, name: e.name }, { sub: e.sub, created: false }, hashPassword);
        if (found.leftOut) return { outcome: "left_out", reason: found.leftOut };
        user = found.user;
      }
      if (!user) return { outcome: "not_found" };

      const m = await tx.membership.findUnique({ where: { userId_companyId: { userId: user.id, companyId } } });
      if (m?.companyAdminAt && at <= m.companyAdminAt) return { outcome: "stale" };

      if (grant) {
        if (!m) {
          await tx.membership.create({
            data: { userId: user.id, companyId, role: "ADMIN", adminAccess: "full", status: "active", companyAdmin: true, companyAdminAt: at },
          });
          await tx.platformSyncQueue.upsert({
            where: { kind_localId: { kind: ADDED_EMAIL_KIND, localId: addedKey(user.id, companyId) } },
            create: { kind: ADDED_EMAIL_KIND, localId: addedKey(user.id, companyId), companyId },
            update: {},
          });
          return { outcome: "added_admin", userId: user.id };
        }
        // a disabled membership is Fleet's own decision, unless the company level disabled it (see below)
        if (m.status !== "active" && !(m.companyAdmin && m.roleBeforeCompanyAdmin === null)) {
          await tx.membership.update({ where: { id: m.id }, data: { companyAdminAt: at } });
          return { outcome: "disabled_here" };
        }
        if (m.companyAdmin || fullAdmin(m)) {
          const data = { companyAdminAt: at };
          if (m.companyAdmin && m.status !== "active") Object.assign(data, { status: "active", role: "ADMIN", adminAccess: "full" });
          await tx.membership.update({ where: { id: m.id }, data });
          return { outcome: data.status ? "made_admin" : "already_admin", userId: user.id };
        }
        await tx.membership.update({
          where: { id: m.id },
          data: { role: "ADMIN", adminAccess: "full", companyAdmin: true, roleBeforeCompanyAdmin: m.role, accessBeforeCompanyAdmin: m.adminAccess ?? null, companyAdminAt: at },
        });
        return { outcome: "made_admin", userId: user.id };
      }

      // not (or no longer) a company Owner or Admin
      if (!m) return { outcome: "not_found" };
      if (!m.companyAdmin || m.status !== "active") {
        await tx.membership.update({ where: { id: m.id }, data: { companyAdminAt: at } });
        return { outcome: m.companyAdmin ? "already_removed" : "kept_fleet_admin" };
      }
      const others = await tx.membership.count({
        where: { companyId, status: "active", id: { not: m.id }, OR: [{ role: "COMPANY_OWNER" }, { role: "ADMIN", adminAccess: "full" }] },
      });
      if (others === 0) return { outcome: "last_admin_kept" };
      const data =
        m.roleBeforeCompanyAdmin === null
          ? { status: "disabled", companyAdminAt: at }
          : { role: m.roleBeforeCompanyAdmin, adminAccess: m.accessBeforeCompanyAdmin, companyAdmin: false, roleBeforeCompanyAdmin: null, accessBeforeCompanyAdmin: null, companyAdminAt: at };
      await tx.membership.update({ where: { id: m.id }, data });
      return { outcome: "admin_removed", userId: user.id };
    });

  const result = await run().catch((err) => (isUniqueViolation(err) ? run() : Promise.reject(err)));
  if (result.outcome === "last_admin_kept") log.warn(`[platform] ${MEMBER_CHANGED}: kept the last admin of company ${companyId} (delivery ${deliveryId})`);
  if (result.outcome === "left_out") log.warn(`[platform] ${MEMBER_CHANGED}: a company admin of ${e.tenantId} was left out of Fleet (${result.reason})`);
  if (result.userId && deps.afterChange) await deps.afterChange(result.userId, companyId);
  return finish(db, deliveryId, e, companyId, result.outcome);
}

async function finish(db, deliveryId, e, companyId, outcome) {
  try {
    await db.platformEventDelivery.create({
      data: { deliveryId, eventId: e.eventId, type: MEMBER_CHANGED, companyId, personId: e.sub, outcome },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
  return { outcome, ...(companyId ? { companyId } : {}) };
}
