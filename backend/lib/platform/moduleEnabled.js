// platform.module.enabled for "fleet" (ERP PORTAL_CONTRACT.md 11.3): Figbloom
// switched Fleet on for a company, from the console, the portal or a sign-up.
// Fleet sets the company up from the Figbloom company profile in the event,
// the same way CRM and Accounting do. It arrives at POST /api/platform/events
// (lib/platform/eventWebhook.js), signed like every platform webhook, and is
// applied only while PLATFORM_EVENTS=on.
//
//   {"event":{"type":"platform.module.enabled","id","platform_tenant_id",
//     "tenant_local_id" (Fleet's company id when the platform already has a link),
//     "data":{"module":"fleet","tenant":{"name","slug"},"admins":[{email,name,role}],
//             "source","profile":{legal_name,display_name,...},"branches":[...]}}}
//
// 1. Find the company: the one linked to this platform company, else one an
//    earlier delivery made for it but couldn't link yet (marked
//    "platform_setup"), else the Fleet company the event names (if it isn't
//    another platform company's), else create one from the profile (display
//    name, else legal name), active at once (the platform decided), with
//    Fleet's usual plan and trial. A Fleet company is never linked to two
//    platform companies, nor a platform company to two Fleet companies (a
//    partial unique index, and a lock per platform company while one is made).
// 2. Link back: PUT /tenants/{id}/links/fleet { local_tenant_id, local_slug }, before anyone is added or emailed.
//    The local tenant link is written only once the platform has accepted. If the platform refuses for good, a
//    company made for this platform company and never linked (this delivery's or an earlier one's: it has no tenant
//    link and nobody in it) is deleted, so nothing is left here that the platform doesn't link back.
// 3. Admins: each admin's Figbloom account is found by email (POST /users,
//    which makes one only if there is none), and their Fleet user by that
//    sub, else a new user. A Fleet user who already has the admin's email
//    but isn't linked to that Figbloom account is linked by email only when
//    the platform made the account just now (nobody else can hold it); the
//    platform doesn't say whether an existing account's email is verified,
//    so otherwise that admin is left out (logged, and listed in the result). The first one (the
//    company's owners first) becomes the company's owner when it has none;
//    the others join as admins with full access. Someone already in the
//    company keeps what they have. Each new member is owed one "You've been
//    added" email, queued in the same transaction (sent at once, or by the
//    outbox's retry).
// 4. Details: Fleet keeps no company details the profile has (address,
//    phone, tax number...), so nothing is filled; the name of an existing
//    company never changes.
// 5. Report the people (lib/platform/members.js, with PLATFORM_MEMBERS=on).
// 6. The delivery is recorded only when all of that is saved. A refusal that
//    sending again can't fix (a 4xx from the platform other than 401, 408,
//    425 and 429, or an event Fleet can never apply) rejects the delivery;
//    anything else is a 500 and the platform retries. Every step is safe to
//    run twice.
//
// A company set up here is marked (PlatformLink kind "platform_setup") and is
// never registered by Fleet's own outbox: registering it would make a second
// platform organisation and move the company under it.
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { PlatformError } from "./client.js";
import { PLATFORM_SETUP_KIND } from "./store.js";
import { enqueueCompanyMembers, enqueueUserMembers } from "./members.js";
import { enqueueStaffSync } from "./staffEvents.js";
import { sendAddedToFleetEmail } from "../mailer.js";

export const MODULE_ENABLED = "platform.module.enabled";
export const MODULE = "fleet";
export const ADDED_EMAIL_KIND = "added_email";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const LOCAL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// the platform's rule for local_slug (figbloom-platform app.ts SLUG)
const PLATFORM_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EMAIL_LEASE_MS = 5 * 60 * 1000;
const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

// An event Fleet can never apply: answered 4xx, so the platform stops sending it.
export class EventRejectedError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.name = "EventRejectedError";
    this.status = status;
  }
}

/** The event from the platform's body ({ event: {...}, delivered_at }), checked. Throws EventRejectedError. */
export function parseModuleEnabled(body) {
  const event = body?.event;
  if (!event || typeof event !== "object") throw new EventRejectedError("Not a platform event.", 400);
  if (event.type !== MODULE_ENABLED) throw new EventRejectedError(`Not ${MODULE_ENABLED}.`, 400);
  const tenantId = str(event.platform_tenant_id);
  if (!tenantId || !UUID.test(tenantId)) throw new EventRejectedError("platform_tenant_id is missing.", 400);
  const data = event.data && typeof event.data === "object" ? event.data : {};
  const tenant = data.tenant && typeof data.tenant === "object" ? data.tenant : {};
  const profile = data.profile && typeof data.profile === "object" ? data.profile : {};
  const seen = new Set();
  const admins = (Array.isArray(data.admins) ? data.admins : [])
    .filter((a) => a && typeof a === "object" && typeof a.email === "string")
    .map((a) => ({ email: a.email.trim().toLowerCase(), name: str(a.name), role: str(a.role) }))
    .filter((a) => EMAIL.test(a.email) && a.email.length <= 254 && !seen.has(a.email) && !!seen.add(a.email));
  const localId = str(event.tenant_local_id);
  return {
    eventId: str(event.id) ?? "",
    tenantId,
    localId: localId && LOCAL_ID.test(localId) ? localId : null,
    module: str(data.module) ?? "",
    source: str(data.source),
    tenant: { name: str(tenant.name), slug: str(tenant.slug) },
    admins,
    profile,
  };
}

/** The company's name in Fleet: the profile's display name, else its legal name, else the platform company's name. */
export function companyNameOf(e) {
  return str(e.profile.display_name) ?? str(e.profile.legal_name) ?? e.tenant.name;
}

/** The admins in the order they join: the company's owners first, then the others in the platform's order. */
export function adminsInOrder(admins) {
  return [...admins.filter((a) => a.role === "owner"), ...admins.filter((a) => a.role !== "owner")];
}

/**
 * A refusal from the platform that sending again can't fix (a 4xx other than 401, 408, 425 and 429) becomes a
 * rejection of the delivery; anything else is thrown as it is (a 500 and a retry).
 */
export async function orRejected(call) {
  try {
    return await call();
  } catch (err) {
    if (err instanceof PlatformError && err.status >= 400 && err.status < 500 && ![401, 408, 425, 429].includes(err.status)) {
      throw new EventRejectedError(`The platform refused: ${err.status} ${err.code}.`, err.status === 409 ? 409 : 422);
    }
    throw err;
  }
}

const isUniqueViolation = (err) => err?.code === "P2002" || err?.cause?.code === "23505" || /unique constraint/i.test(err?.message ?? "");

// The Fleet company linked to this platform company, or null.
export async function companyForTenant(db, tenantId) {
  const link = await db.platformLink.findFirst({ where: { kind: "tenant", platformId: tenantId }, select: { localId: true } });
  return link?.localId ?? null;
}

async function tenantOfCompany(db, companyId) {
  const link = await db.platformLink.findUnique({ where: { kind_localId: { kind: "tenant", localId: companyId } } });
  return link?.platformId ?? null;
}

// A company set-up made for this platform company (its "platform_setup" mark), linked or not yet.
async function companyMadeFor(db, tenantId) {
  const mark = await db.platformLink.findFirst({ where: { kind: PLATFORM_SETUP_KIND, platformId: tenantId }, select: { localId: true } });
  return mark?.localId ?? null;
}

/**
 * The Fleet company for this event: linked to this platform company; made by an earlier set-up for it and not linked
 * yet (unlinked: true); or the one the event names, if it is free. -> { id, unlinked } | null
 */
async function existingCompany(db, e) {
  const byTenant = await companyForTenant(db, e.tenantId);
  if (byTenant) return { id: byTenant, unlinked: false };
  const made = await companyMadeFor(db, e.tenantId);
  if (made) return { id: made, unlinked: true };
  if (!e.localId) return null;
  const company = await db.company.findUnique({ where: { id: e.localId }, select: { id: true } });
  if (!company) return null;
  const linked = await tenantOfCompany(db, company.id);
  if (linked && linked !== e.tenantId) throw new EventRejectedError("This Fleet company belongs to another Figbloom company.", 409);
  return { id: company.id, unlinked: false };
}

const mismatch = () => new EventRejectedError("This Figbloom company is already linked to another Fleet company.", 409);

/** Before the link back: the platform company isn't another Fleet company's, nor this company another's. */
async function checkLinkable(db, companyId, tenantId) {
  const holder = await companyForTenant(db, tenantId);
  if (holder && holder !== companyId) throw mismatch();
  const current = await tenantOfCompany(db, companyId);
  if (current && current !== tenantId) throw mismatch();
}

/** After the platform accepted the link back: the local tenant link (an upsert; never a link that doesn't match). */
async function writeTenantLink(db, companyId, tenantId) {
  if ((await companyForTenant(db, tenantId)) === companyId) return;
  try {
    await db.platformLink.upsert({
      where: { kind_localId: { kind: "tenant", localId: companyId } },
      create: { kind: "tenant", localId: companyId, platformId: tenantId },
      update: { platformId: tenantId },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // another delivery got there first: fine only if what is there now is this very link
    if ((await companyForTenant(db, tenantId)) !== companyId) throw mismatch();
  }
}

/**
 * The platform refused the link back for good: a company set-up made for this platform company that was never linked
 * and has nobody in it is deleted with its mark (whichever delivery made it). Anything else is left as it is.
 */
async function dropUnlinkedCompany(db, companyId, tenantId) {
  await db.$transaction(async (tx) => {
    const mark = await tx.platformLink.findUnique({ where: { kind_localId: { kind: PLATFORM_SETUP_KIND, localId: companyId } } });
    if (mark?.platformId !== tenantId || (await tenantOfCompany(tx, companyId))) return;
    if (await tx.membership.findFirst({ where: { companyId }, select: { id: true } })) return;
    await tx.platformLink.deleteMany({ where: { localId: companyId, kind: { in: [PLATFORM_SETUP_KIND] } } });
    await tx.company.delete({ where: { id: companyId } });
  });
}

/**
 * The admin's Fleet user, in the transaction: the one with their Figbloom sub, else a new one. A Fleet user who already
 * has the email but not this sub is used (and linked) only when the platform made the Figbloom account just now
 * (account.created): an existing account's email may not be verified, and linking on it could hand that Fleet user to
 * whoever made it. -> { user } | { leftOut: reason }
 */
export async function adminUser(tx, admin, account, hashPassword) {
  const fields = { id: true, fullName: true, email: true };
  const bySub = await tx.user.findUnique({ where: { identitySub: account.sub }, select: fields });
  if (bySub) return { user: { ...bySub, linkedNow: false } };
  const byEmail = await tx.user.findUnique({ where: { email: admin.email }, select: { ...fields, identitySub: true } });
  if (byEmail) {
    if (byEmail.identitySub) return { leftOut: "email_is_another_figbloom_account" };
    if (account.created !== true) return { leftOut: "email_not_proven" };
    await tx.user.update({ where: { id: byEmail.id }, data: { identitySub: account.sub } });
    return { user: { id: byEmail.id, fullName: byEmail.fullName, email: byEmail.email, linkedNow: true } };
  }
  const user = await tx.user.create({
    data: {
      email: admin.email,
      fullName: admin.name ?? admin.email.split("@")[0],
      identitySub: account.sub,
      // they sign in through Figbloom; this password is random and never used
      passwordHash: await hashPassword(),
    },
    select: fields,
  });
  return { user: { ...user, linkedNow: true } };
}

/** Whether at least one admin can join (adminUser would not leave them out). Reads only. */
async function anyUsable(db, accounts) {
  for (const { admin, account } of accounts) {
    if (await db.user.findUnique({ where: { identitySub: account.sub }, select: { id: true } })) return true;
    const byEmail = await db.user.findUnique({ where: { email: admin.email }, select: { identitySub: true } });
    if (!byEmail || (!byEmail.identitySub && account.created === true)) return true;
  }
  return false;
}

// ---- the "You've been added" emails (outbox kind "added_email", "<user id>:<company id>")

export const addedKey = (userId, companyId) => `${userId}:${companyId}`;

/** One "added_email" outbox row: sent while the person is still an active member there. -> { sent } */
export async function sendAddedEmailRow(db, row, { notify = sendAddedToFleetEmail } = {}) {
  const at = String(row.localId).indexOf(":");
  const userId = at < 0 ? String(row.localId) : row.localId.slice(0, at);
  const companyId = at < 0 ? row.companyId : row.localId.slice(at + 1);
  if (!companyId) return { sent: false };
  const membership = await db.membership.findUnique({
    where: { userId_companyId: { userId, companyId } },
    select: { status: true, role: true, user: { select: { email: true, fullName: true } }, company: { select: { name: true } } },
  });
  if (!membership || membership.status !== "active" || !membership.user?.email) return { sent: false };
  await notify(membership.user.email, { fullName: membership.user.fullName, companyName: membership.company.name, isOwner: membership.role === "COMPANY_OWNER" });
  return { sent: true };
}

/**
 * Sends the emails owed in one company now (this delivery's, and any an earlier one couldn't finish). Each row is
 * leased first, so the every-minute outbox can't send the same one at the same moment; a failure is left for it.
 */
export async function sendOwedAddedEmails(db, companyId, { notify, now = () => new Date(), log = console } = {}) {
  const rows = await db.platformSyncQueue.findMany({ where: { kind: ADDED_EMAIL_KIND, companyId, doneAt: null }, select: { id: true, localId: true, companyId: true, version: true } });
  let sent = 0;
  for (const row of rows) {
    const at = now();
    const { count } = await db.platformSyncQueue.updateMany({
      where: { id: row.id, doneAt: null, OR: [{ lockedUntil: null }, { lockedUntil: { lt: at } }] },
      data: { lockedUntil: new Date(at.getTime() + EMAIL_LEASE_MS), attempts: { increment: 1 } },
    });
    if (!count) continue;
    try {
      const result = await sendAddedEmailRow(db, row, notify ? { notify } : {});
      await db.platformSyncQueue.updateMany({ where: { id: row.id }, data: { doneAt: now(), lockedUntil: null, lastError: null } });
      if (result.sent) sent++;
    } catch (err) {
      log.error(`[platform] the "added" email for ${row.localId} failed; the outbox will retry:`, err?.message || err);
      await db.platformSyncQueue.updateMany({ where: { id: row.id }, data: { lockedUntil: null, lastError: String(err?.message || err).slice(0, 500), nextAttemptAt: new Date(now().getTime() + 60_000) } });
    }
  }
  return sent;
}

// ---- the set-up

async function defaultDeps() {
  const { sharedPlatformClient } = await import("./client.js");
  const { getPlatformSettings } = await import("../../controllers/settingsController.js");
  const { uniqueCompanySlug } = await import("../../controllers/authController.js");
  return { client: sharedPlatformClient(), getSettings: getPlatformSettings, uniqueSlug: uniqueCompanySlug };
}

export async function deliveryApplied(db, deliveryId) {
  return !!(await db.platformEventDelivery.findUnique({ where: { deliveryId } }));
}

async function recordDelivery(db, deliveryId, e, companyId, outcome) {
  try {
    await db.platformEventDelivery.create({
      data: { deliveryId, eventId: e.eventId ? e.eventId.slice(0, 200) : null, type: MODULE_ENABLED, companyId: companyId ?? null, personId: null, outcome },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
}

/**
 * Applies one platform.module.enabled delivery (the steps above). Throws EventRejectedError for an event that can
 * never apply, anything else for a failure worth retrying. deps (tests): db, client, findAccount(email, name) ->
 * { sub }, getSettings, uniqueSlug, hashPassword, notify, env, log.
 * -> { result: "created" | "updated" | "ignored", companyId?, added? }
 */
export async function setUpFromPlatform(deliveryId, e, deps) {
  const { db, env = process.env, log = console } = deps;
  if (e.module !== MODULE) {
    await recordDelivery(db, deliveryId, e, null, "ignored");
    return { result: "ignored" };
  }
  const defaults = deps.client && deps.getSettings && deps.uniqueSlug ? {} : await defaultDeps();
  const client = deps.client ?? defaults.client;
  if (!client) throw new Error("The PLATFORM_* settings are missing: Fleet can't answer the platform.");
  const getSettings = deps.getSettings ?? defaults.getSettings;
  const uniqueSlug = deps.uniqueSlug ?? defaults.uniqueSlug;
  const hashPassword = deps.hashPassword ?? (() => bcrypt.hash(crypto.randomBytes(32).toString("base64url"), 10));
  const findAccount =
    deps.findAccount ??
    (async (email, name) => {
      const { user_sub: sub, created } = await client.createUser({ email, name });
      return { sub, created: created === true };
    });

  const name = companyNameOf(e);
  if (!name) throw new EventRejectedError("The company has no name.");
  const existing = await existingCompany(db, e);
  let companyId = existing?.id ?? null;
  let created = !companyId;
  // a new company, or one an earlier try made and never linked: it needs an admin
  const fresh = created || !!existing?.unlinked;
  const admins = adminsInOrder(e.admins);
  if (fresh && !admins.length) throw new EventRejectedError("No admin to add: a new Fleet company needs one.");

  // everyone's Figbloom account first (found by email; made only if there is none), so a failure leaves nothing
  // half-made here and the platform retries
  const accounts = [];
  for (const admin of admins) {
    const account = await orRejected(() => findAccount(admin.email, admin.name ?? admin.email));
    if (!account?.sub) throw new Error(`The platform gave no Figbloom account for an admin of ${e.tenantId}.`);
    accounts.push({ admin, account });
  }
  // a new company must get at least one admin: refused before anything is made when every admin's email belongs to a
  // Fleet user linked to a different Figbloom account
  if (fresh && !(await anyUsable(db, accounts))) {
    throw new EventRejectedError("No admin can join: each admin's email belongs to a Fleet user that can't be linked to their Figbloom account.", 409);
  }

  if (!companyId) {
    const settings = await getSettings();
    const plan = settings.defaultPlan ?? "trial";
    const trialEndsAt = plan === "trial" && settings.trialDays ? new Date(Date.now() + settings.trialDays * 86_400_000) : null;
    const made = await db.$transaction(async (tx) => {
      // one company per platform company, even with two deliveries at the same moment
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`fleet-setup:${e.tenantId}`}))::text AS locked`;
      const already = (await companyForTenant(tx, e.tenantId)) ?? (await companyMadeFor(tx, e.tenantId));
      if (already) return { id: already, created: false };
      const company = await tx.company.create({
        data: { name: name.slice(0, 200), slug: await uniqueSlug(name), status: "active", industry: "other", subscriptionPlan: plan, trialEndsAt },
        select: { id: true },
      });
      // only the mark for now: the tenant link is written once the platform has accepted the link back
      await tx.platformLink.create({ data: { kind: PLATFORM_SETUP_KIND, localId: company.id, platformId: e.tenantId } });
      return { id: company.id, created: true };
    });
    companyId = made.id;
    created = made.created;
  } else {
    await checkLinkable(db, companyId, e.tenantId);
  }

  // tell the platform which Fleet company this is (an upsert there), before anyone is added or emailed; the local
  // tenant link only once it has accepted. A lasting refusal drops a company made for it that was never linked (this
  // delivery's, or one an earlier delivery made before a timeout)
  const company = await db.company.findUnique({ where: { id: companyId }, select: { slug: true } });
  try {
    await orRejected(() =>
      client.linkTenant(e.tenantId, { local_tenant_id: companyId, ...(PLATFORM_SLUG.test(company?.slug ?? "") ? { local_slug: company.slug } : {}) })
    );
  } catch (err) {
    if (err instanceof EventRejectedError && (created || existing?.unlinked)) await dropUnlinkedCompany(db, companyId, e.tenantId);
    throw err;
  }
  await writeTenantLink(db, companyId, e.tenantId);
  if (existing?.unlinked) created = true; // made by an earlier try of this set-up, finished now

  // the admins; someone already in the company keeps what they have
  const added = [];
  const leftOut = [];
  for (const { admin, account } of accounts) {
    const join = () =>
      db.$transaction(async (tx) => {
        const found = await adminUser(tx, admin, account, hashPassword);
        if (found.leftOut) return { leftOut: found.leftOut };
        const { user } = found;
        const member = await tx.membership.findUnique({ where: { userId_companyId: { userId: user.id, companyId } }, select: { id: true } });
        if (member) return { leftOut: "already_in_company" };
        const hasOwner = await tx.membership.findFirst({ where: { companyId, role: "COMPANY_OWNER" }, select: { id: true } });
        const role = hasOwner ? "ADMIN" : "COMPANY_OWNER";
        const companyAdmin = role === "ADMIN" && (admin.role === "owner" || admin.role === "admin");
        await tx.membership.create({ data: { userId: user.id, companyId, role, adminAccess: role === "ADMIN" ? "full" : null, status: "active", companyAdmin } });
        // the "You've been added" email, owed from the moment they are in (same transaction): sent below, and by the
        // outbox if anything fails before it goes
        await tx.platformSyncQueue.upsert({
          where: { kind_localId: { kind: ADDED_EMAIL_KIND, localId: addedKey(user.id, companyId) } },
          create: { kind: ADDED_EMAIL_KIND, localId: addedKey(user.id, companyId), companyId },
          update: {},
        });
        return { ...user, role };
      });
    // the same person added by another delivery at the same moment: once more, now finding what it made
    const joined = await join().catch((err) => {
      if (isUniqueViolation(err)) return join();
      throw err;
    });
    if (joined.leftOut) {
      leftOut.push({ email: admin.email, reason: joined.leftOut });
      if (joined.leftOut !== "already_in_company") {
        log.warn(`[platform] ${MODULE_ENABLED}: an admin of ${e.tenantId} was left out (${joined.leftOut}): their email belongs to a Fleet user that isn't linked to their Figbloom account`);
      }
    } else {
      added.push(joined);
      // to Figbloom HR (only with HR_INTEGRATION_ENABLED on) and, once their account is linked, every company they are in
      await enqueueStaffSync(db, joined.id, companyId, { env });
      if (joined.linkedNow) await enqueueUserMembers(db, joined.id, { env });
    }
  }

  await sendOwedAddedEmails(db, companyId, { notify: deps.notify, log });

  // who is in it, for the ERP portal (with PLATFORM_MEMBERS=on); the outbox sends them
  await enqueueCompanyMembers(db, companyId, { env });

  await recordDelivery(db, deliveryId, e, companyId, created ? "created" : "updated");
  log.log?.(`[platform] ${MODULE_ENABLED}: company ${companyId} ${created ? "set up" : "updated"} for ${e.tenantId} (${added.length} admin(s) added)`);
  return { result: created ? "created" : "updated", companyId, added: added.map((a) => a.email), leftOut };
}
