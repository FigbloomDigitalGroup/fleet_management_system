// The ERP portal's routes for the web dashboard (lib/figbloomPortal.js):
//   GET  /api/auth/figbloom-settings   anyone: which of the portal's features are on
//   GET  /api/auth/figbloom-bar        signed in: the person's Figbloom sub and the platform's id for the company
//   POST /api/auth/figbloom-company    signed in: ?figbloom_company=<platform company id> -> switch to it, if a member
//   POST /api/auth/figbloom-switch     signed in: the bar's account mismatch, checked before the session changes
import prisma from "../lib/prisma.js";
import { hashToken, sessionResponse } from "../lib/session.js";
import { checkBarSwitch, figbloomSettings, resolveCompanyLink, tenantOfCompany, UUID } from "../lib/figbloomPortal.js";

export function getFigbloomSettings(req, res) {
  // tiny and public (none of it is a secret); cached briefly by the browser
  res.set("Cache-Control", "public, max-age=60");
  return res.json(figbloomSettings());
}

const sub = async (userId) => (await prisma.user.findUnique({ where: { id: userId }, select: { identitySub: true } }))?.identitySub ?? null;

export async function getFigbloomBar(req, res) {
  if (!figbloomSettings().bar) return res.status(404).json({ error: "Not found", code: "bar_off" });
  try {
    const me = req.identity;
    // a Figbloom-staff session is never the portal's person: no sub for the bar
    const userSub = me.via === "staff" ? null : await sub(me.id);
    return res.json({ userSub, userEmail: me.email, company: await tenantOfCompany(prisma, me.companyId) });
  } catch (err) {
    console.error("[figbloom bar] failed:", err);
    return res.status(500).json({ error: "Could not read the bar's details" });
  }
}

export async function openFigbloomCompany(req, res) {
  if (!figbloomSettings().companyLinks) return res.status(404).json({ error: "Not found", code: "company_links_off" });
  const tenantId = String(req.body?.company ?? "").trim();
  if (!UUID.test(tenantId)) return res.status(400).json({ error: "company must be a Figbloom company id" });
  try {
    const me = req.identity;
    const found = await resolveCompanyLink(prisma, { identity: me, tenantId });
    if (found.outcome !== "switch") return res.json({ outcome: found.outcome });
    // as POST /api/auth/switch-fleet: the old refresh token is revoked, new tokens for that fleet
    if (typeof req.body?.refreshToken === "string" && req.body.refreshToken) {
      await prisma.refreshToken.updateMany({ where: { tokenHash: hashToken(req.body.refreshToken), userId: me.id }, data: { revoked: true } });
    }
    const user = { id: me.id, email: me.email, fullName: me.fullName, isPlatformAdmin: me.isPlatformAdmin };
    return res.json({ outcome: "switched", ...(await sessionResponse(prisma, user, found.membership, { app: "web", via: me.via })) });
  } catch (err) {
    console.error("[figbloom company] failed:", err);
    return res.status(500).json({ error: "Could not open that company. Please try again." });
  }
}

export async function startFigbloomSwitch(req, res) {
  const settings = figbloomSettings();
  if (!settings.bar || !settings.autoSignIn) return res.status(404).json({ error: "Not found", code: "switch_off" });
  try {
    const me = req.identity;
    const result = await checkBarSwitch(prisma, { identity: me, identitySub: await sub(me.id), body: req.body });
    if (result.refused) {
      return res.status(result.refused === "invalid" ? 400 : 409).json({ code: "account_switch_refused", reason: result.refused, error: "Fleet stays signed in as it is." });
    }
    return res.json({ location: result.location });
  } catch (err) {
    console.error("[figbloom switch] failed:", err);
    return res.status(500).json({ error: "Could not switch accounts. Please try again." });
  }
}
