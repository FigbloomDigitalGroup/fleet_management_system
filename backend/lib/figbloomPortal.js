// The web dashboard's side of the ERP portal (ERP PORTAL_CONTRACT.md 5 and
// 11.3; figbloom-erp-portal docs/INCLUDE_THE_BAR.md), decided by the API so
// one restart switches it on or off (the dashboard image needs no rebuild):
//
// - the settings the dashboard reads (GET /api/auth/figbloom-settings);
// - what the Figbloom bar needs (GET /api/auth/figbloom-bar): the person's
//   Figbloom sub and the platform's id for the current company;
// - ?figbloom_company=<platform company id> on any page: switch to that
//   company when the person is in it (POST /api/auth/figbloom-company);
// - switching to the account the portal is signed in as, when it differs
//   (POST /api/auth/figbloom-switch, then the sign-in's exchange with a
//   "switch"): the session is replaced only by an account that can get in.
//
// Kept free of Express and Prisma's import so it can be tested with fakes:
// controllers/figbloomController.js passes the database in.
import { autoSignInEnabled, companyLinksEnabled, figbloomBarEnabled, portalUrl } from "./platform/settings.js";
import { cognitoSignInEnabled } from "./cognito.js";
import { companyRefusal, usableOn } from "./memberships.js";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SWITCH_MODES = ["any", "link"];

export function figbloomSettings(env = process.env) {
  return {
    signIn: cognitoSignInEnabled(env),
    autoSignIn: autoSignInEnabled(env),
    bar: figbloomBarEnabled(env),
    companyLinks: companyLinksEnabled(env),
    portalUrl: portalUrl(env),
  };
}

const SAFE_BASE = "https://fleet.invalid";

// A path in the dashboard to come back to, or null. Browsers drop tabs, CR and LF from addresses and read "\\" as "/",
// so "/<TAB>/evil.example" would become "//evil.example": any control character or backslash is refused, and what is
// left must resolve to this site. Returns the path and query only (never a host, never a fragment).
export function safeNext(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.length > 2000 || /[\x00-\x1F\x7F\\]/.test(value)) return null;
  try {
    const url = new URL(value, SAFE_BASE);
    if (url.origin !== SAFE_BASE) return null;
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

// The dashboard's route that starts Figbloom sign-in by itself (frontend app/auth/figbloom/start/route.ts).
export function switchStartPath(next, mode = "any") {
  return `/auth/figbloom/start?auto=1&switch=${mode}&next=${encodeURIComponent(safeNext(next) ?? "/")}`;
}

// The Fleet company linked to a platform company, or null.
export async function companyForTenant(db, tenantId) {
  if (!UUID.test(String(tenantId ?? ""))) return null;
  const link = await db.platformLink.findFirst({ where: { kind: "tenant", platformId: String(tenantId) }, select: { localId: true } });
  return link?.localId ?? null;
}

// The platform's id for a Fleet company, or null.
export async function tenantOfCompany(db, companyId) {
  if (!companyId) return null;
  const link = await db.platformLink.findUnique({ where: { kind_localId: { kind: "tenant", localId: String(companyId) } } });
  return link?.platformId ?? null;
}

const COMPANY_FIELDS = { id: true, name: true, status: true, subscriptionPlan: true, trialEndsAt: true, createdAt: true };

// A person's memberships that open the web dashboard now: active, not a driver's, and a company people can work in.
export async function usableWebMemberships(db, userId) {
  const rows = await db.membership.findMany({ where: { userId: String(userId), status: "active" }, include: { company: { select: COMPANY_FIELDS } } });
  return rows.filter((m) => usableOn("web", m.role) && !companyRefusal(m.company));
}

/**
 * Whether the account with this Figbloom sub can use Fleet's dashboard: an active user with at least one usable
 * membership (in `companyId` when given). -> the user, or null.
 */
export async function accountThatCanGetIn(db, sub, { companyId = null } = {}) {
  if (!UUID.test(String(sub ?? ""))) return null;
  const user = await db.user.findUnique({ where: { identitySub: String(sub) }, select: { id: true, email: true, fullName: true, isPlatformAdmin: true, status: true } });
  if (!user || (user.status && user.status !== "active")) return null;
  const usable = await usableWebMemberships(db, user.id);
  const fits = companyId ? usable.some((m) => m.companyId === companyId) : usable.length > 0;
  return fits ? user : null;
}

/**
 * The bar's account-mismatch event, checked on the server before anything changes (the session is kept until the
 * sign-in comes back with an account that can get in). identity: the session (req.identity); identitySub: its user's
 * Figbloom sub. -> { location } | { refused: "not_this_session" | "no_access" | "invalid" }
 */
export async function checkBarSwitch(db, { identity, identitySub, body }) {
  const portalSub = String(body?.portalSub ?? "").trim();
  const productSub = String(body?.productSub ?? "").trim();
  if (!UUID.test(portalSub) || !UUID.test(productSub)) return { refused: "invalid" };
  // only this session's own account, and never a Figbloom-staff session (the bar isn't theirs)
  if (identity.via === "staff" || !identitySub || productSub !== identitySub) return { refused: "not_this_session" };
  if (portalSub === productSub) return { refused: "not_this_session" };
  if (!(await accountThatCanGetIn(db, portalSub))) return { refused: "no_access" };
  return { location: switchStartPath(safeNext(body?.next) ?? "/", "any") };
}

/**
 * ?figbloom_company=<platform company id> for a signed-in person. identity: the session.
 * -> { outcome: "current" } | { outcome: "unknown" } | { outcome: "no_access", companyId } | { outcome: "switch", membership }
 */
export async function resolveCompanyLink(db, { identity, tenantId }) {
  const companyId = await companyForTenant(db, tenantId);
  if (!companyId) return { outcome: "unknown" };
  if (identity.companyId === companyId) return { outcome: "current", companyId };
  const membership = (await usableWebMemberships(db, identity.id)).find((m) => m.companyId === companyId);
  return membership ? { outcome: "switch", companyId, membership } : { outcome: "no_access", companyId };
}

/**
 * The sign-in's exchange during an account switch: who may replace the session. Never creates or links a Fleet user.
 * claims: the verified ID token's; currentUserId: the session being replaced (from its token), if any;
 * request: { mode: "any" | "link", company?: platform company id (link), companyId?: the page's Fleet company (any) }.
 * -> { user, companyId } | { refused: "unknown_account" | "same_account" | "no_access" }
 */
export async function switchTarget(db, { claims, currentUserId, request }) {
  const user = await db.user.findUnique({ where: { identitySub: String(claims.sub) }, select: { id: true, email: true, fullName: true, isPlatformAdmin: true, status: true } });
  if (!user) return { refused: "unknown_account" };
  if (currentUserId && user.id === currentUserId) return { refused: "same_account" };
  if (request.mode === "link") {
    const companyId = await companyForTenant(db, request.company);
    if (!companyId || !(await accountThatCanGetIn(db, claims.sub, { companyId }))) return { refused: "no_access" };
    return { user, companyId };
  }
  if (!user || (user.status && user.status !== "active")) return { refused: "no_access" };
  const usable = await usableWebMemberships(db, user.id);
  if (!usable.length) return { refused: "no_access" };
  // the page's company only when the new account can work there (a refused or foreign company would block the sign-in);
  // otherwise null, and the sign-in picks the account's own company
  const companyId = typeof request.companyId === "string" && usable.some((m) => m.companyId === request.companyId) ? request.companyId : null;
  return { user, companyId };
}

// The switch part of an exchange body, checked, or null.
export function readSwitchRequest(value) {
  if (!value || typeof value !== "object" || !SWITCH_MODES.includes(value.mode)) return null;
  const company = typeof value.company === "string" && UUID.test(value.company) ? value.company : null;
  if (value.mode === "link" && !company) return null;
  const companyId = typeof value.companyId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value.companyId) ? value.companyId : null;
  return { mode: value.mode, company, companyId };
}
