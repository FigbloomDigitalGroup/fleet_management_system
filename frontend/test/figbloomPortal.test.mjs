// The ERP portal's logic in the dashboard (app/lib/figbloomPortal.ts): sign-in without a click, the start route's
// answers (425 for look-ahead requests, the pauses), page names, the pair guard and the bar's account-mismatch handler.
// Run with `npm test` (Node 22.18+ runs the TypeScript module directly).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as p from "../app/lib/figbloomPortal.ts";

const ON = { signIn: true, autoSignIn: true, bar: true, portalUrl: "https://erp.figbloom.org" };
const T = "11111111-1111-4111-8111-111111111111";
const u = (path) => new URL(path, "https://fleetmanagement.figbloom.org");

test("sign-in without a click: only for a link from Figbloom, outside the sign-in pages, not within the pause", () => {
  assert.equal(p.autoSignInTarget(u(`/company/vehicles?figbloom_company=${T}`), ON, ""), `/auth/figbloom/start?auto=1&next=${encodeURIComponent(`/company/vehicles?figbloom_company=${T}`)}`);
  assert.equal(p.autoSignInTarget(u("/company/vehicles?figbloom=1"), ON, "").startsWith("/auth/figbloom/start?auto=1"), true);
  assert.equal(p.autoSignInTarget(u("/company/vehicles"), ON, ""), null);
  assert.equal(p.autoSignInTarget(u(`/company/vehicles?figbloom_company=${T}`), { ...ON, autoSignIn: false }, ""), null);
  assert.equal(p.autoSignInTarget(u(`/company/vehicles?figbloom_company=${T}`), ON, "a=b; figbloom_auto_tried=1"), null);
  assert.equal(p.autoSignInTarget(u(`/auth/callback?figbloom_company=${T}`), ON, ""), null);
  // /login holding a page from Figbloom, or given the company itself
  const held = `/vehicles?figbloom_company=${T}`;
  assert.equal(p.autoSignInTarget(u(`/login?next=${encodeURIComponent(held)}`), ON, ""), `/auth/figbloom/start?auto=1&next=${encodeURIComponent(held)}`);
  assert.equal(p.returnPathFor(u(`/login?figbloom_company=${T}`)), `/dashboard?figbloom_company=${T}`);
  assert.equal(p.returnPathFor(u("/login?next=//evil.test")), "/dashboard");
});

const req = (path, headers = {}) => new Request(`https://fleetmanagement.figbloom.org${path}`, { headers });

test("the start route: 425 for look-ahead requests, never a 2xx, and no cookie", () => {
  for (const purpose of ["prefetch", "prefetch;prerender"]) {
    const res = p.startAnswer(req("/auth/figbloom/start?auto=1&next=%2Fdashboard", { "sec-purpose": purpose }), true);
    assert.equal(res.status, 425);
    assert.equal(res.headers.get("set-cookie"), null);
  }
});

test("the start route: an automatic try sets the 5-minute pause; within it, quietly to /login with the page kept", () => {
  const res = p.startAnswer(req("/auth/figbloom/start?auto=1&next=%2Fvehicles"), true);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/auth/figbloom/go?next=%2Fvehicles&auto=1");
  assert.match(res.headers.get("set-cookie"), /figbloom_auto_tried=1; Path=\/; Max-Age=300; SameSite=Lax; Secure/);
  const paused = p.startAnswer(req("/auth/figbloom/start?auto=1&next=%2Fvehicles", { cookie: "figbloom_auto_tried=1" }), true);
  assert.equal(paused.headers.get("location"), "/login?next=%2Fvehicles");
  assert.equal(p.startAnswer(req("/auth/figbloom/start?auto=1&next=%2Fvehicles"), false).headers.get("location"), "/login?next=%2Fvehicles");
  assert.equal(p.startAnswer(req("/auth/figbloom/start?auto=1&next=%2F%2Fevil.test"), true).headers.get("location"), "/auth/figbloom/go?auto=1");
});

test("the start route: every switch sets its own pause; within it, or a link without a company, straight back to the page", () => {
  const any = p.startAnswer(req("/auth/figbloom/start?auto=1&switch=any&next=%2Fcompany%2Ftrips"), true);
  assert.equal(any.headers.get("location"), "/auth/figbloom/go?next=%2Fcompany%2Ftrips&auto=1&switch=any");
  assert.match(any.headers.get("set-cookie"), /figbloom_switch_tried=1/);
  const link = p.startAnswer(req(`/auth/figbloom/start?auto=1&switch=link&company=${T}&next=%2Fx`), true);
  assert.equal(link.headers.get("location"), `/auth/figbloom/go?next=%2Fx&auto=1&switch=link&company=${T}`);
  assert.equal(p.startAnswer(req("/auth/figbloom/start?auto=1&switch=link&next=%2Fx"), true).headers.get("location"), "/x");
  const paused = p.startAnswer(req("/auth/figbloom/start?auto=1&switch=any&next=%2Fx", { cookie: "figbloom_switch_tried=1" }), true);
  assert.equal(paused.headers.get("location"), "/x");
  assert.equal(paused.headers.get("set-cookie"), null);
});

test("quiet errors, log-safe codes, page names and the portal's addresses", () => {
  for (const e of ["login_required", "interaction_required", "consent_required"]) assert.equal(p.isQuietError(e), true);
  assert.equal(p.isQuietError("invalid_request"), false);
  assert.equal(p.loggableError("bad<script>code"), "badscriptcode");
  assert.equal(p.pageNameFor("/company/vehicles/abc123"), "Vehicles");
  assert.equal(p.pageNameFor("/admin/inspections"), "Inspections & maintenance");
  assert.equal(p.pageNameFor("/company/trips/ck9?x=1"), "Trips");
  assert.equal(p.pageNameFor("/login"), "Figbloom Fleet");
  assert.equal(p.safePortalUrl("http://erp.evil.test"), "https://erp.figbloom.org");
  assert.equal(p.portalSignOutUrl("https://erp.figbloom.org", "https://fleetmanagement.figbloom.org"), "https://erp.figbloom.org/auth/figbloom/sign-out?return=https%3A%2F%2Ffleetmanagement.figbloom.org%2Fsigned-out");
  assert.equal(p.barScriptUrl("https://erp-staging.figbloom.org"), "https://erp-staging.figbloom.org/bar/v1/bar.js");
  assert.equal(p.withoutFigbloomParams(u(`/company/vehicles?tab=2&figbloom_company=${T}`)), "/company/vehicles?tab=2");
});

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k), m };
}

test("the pair guard: once per pair in 10 minutes; no storage says no", () => {
  const s = memoryStorage();
  assert.equal(p.takePairGuard(s, "a", "b", 1_000), true);
  assert.equal(p.takePairGuard(s, "a", "b", 1_000 + 9 * 60_000), false);
  assert.equal(p.takePairGuard(s, "a", "b", 1_000 + 11 * 60_000), true);
  assert.equal(p.takePairGuard(null, "a", "b"), false);
});

const mismatch = (detail) => {
  let prevented = false;
  return { detail, preventDefault: () => (prevented = true), get prevented() { return prevented; } };
};

test("the bar's account mismatch: taken over only for this session's account, outside the pause and the pair guard", async () => {
  const s = memoryStorage();
  const calls = [];
  const notices = [];
  let outcome = "switched";
  const handler = (cookie = "") => p.accountMismatchHandler("me", () => s, () => cookie, (o) => notices.push(o), async (a, b) => (calls.push([a, b]), outcome));

  const other = mismatch({ portalSub: "portal", productSub: "someone-else" });
  handler()(other);
  assert.equal(other.prevented, false);

  const paused = mismatch({ portalSub: "portal", productSub: "me" });
  handler("figbloom_switch_tried=1")(paused);
  assert.equal(paused.prevented, false);

  const first = mismatch({ portalSub: "portal", productSub: "me" });
  handler()(first);
  assert.equal(first.prevented, true);
  assert.deepEqual(calls, [["portal", "me"]]);

  const again = mismatch({ portalSub: "portal", productSub: "me" });
  handler()(again);
  assert.equal(again.prevented, false, "the same pair within 10 minutes is left to the bar");

  // a refusal keeps the guard and shows Fleet's notice; a failure frees it
  s.m.clear();
  outcome = "refused";
  handler()(mismatch({ portalSub: "portal", productSub: "me" }));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(notices, ["refused"]);
  assert.equal(s.m.size, 1);
  outcome = "failed";
  s.m.clear();
  handler()(mismatch({ portalSub: "portal", productSub: "me" }));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(notices, ["refused", "failed"]);
  assert.equal(s.m.size, 0);
});

test("return paths: control characters and backslashes anywhere are refused (the browser would make //evil of them)", () => {
  for (const bad of ["/\t/evil.com", "/\n/evil.com", "/\r/evil.com", "/\u0000/x", "/\u007f/x", "//evil.com", "/\\evil.com", "/a\\b", "https://evil.com", ""]) {
    assert.equal(p.safeNext(bad), null, JSON.stringify(bad));
  }
  assert.equal(p.safeNext(new URLSearchParams("next=%2F%09%2Fevil.com").get("next")), null);
  assert.equal(p.safeNext("/%09/evil.com"), "/%09/evil.com");
  assert.equal(p.safeNext("/company/trips?x=1#h"), "/company/trips?x=1");
  // the start route never puts one in its Location
  for (const next of ["%2F%09%2Fevil.com", "%2F%0D%2Fevil.com", "%2F%0A%2Fevil.com", "%2F%5Cevil.com"]) {
    const res = p.startAnswer(req(`/auth/figbloom/start?auto=1&next=${next}`), true);
    assert.equal(res.headers.get("location"), "/auth/figbloom/go?auto=1", next);
    const off = p.startAnswer(req(`/auth/figbloom/start?auto=1&switch=any&next=${next}`), false);
    assert.equal(off.headers.get("location"), "/dashboard", next);
  }
  assert.equal(p.returnPathFor(u("/login?next=%2F%09%2Fevil.com")), "/dashboard");
});

test("a switch with Figbloom sign-in off in this dashboard goes back to the page, never /login", () => {
  assert.equal(p.startAnswer(req("/auth/figbloom/start?auto=1&switch=any&next=%2Fcompany%2Ftrips"), false).headers.get("location"), "/company/trips");
  assert.equal(p.startAnswer(req(`/auth/figbloom/start?auto=1&switch=link&company=${T}`), false).headers.get("location"), "/dashboard");
  assert.equal(p.startAnswer(req("/auth/figbloom/start?auto=1&next=%2Fx"), false).headers.get("location"), "/login?next=%2Fx");
});

test("after a company switch: the same page in the new role's area, the team page mapped, else the dashboard", () => {
  assert.equal(p.samePageInArea("/company/vehicles/v1?tab=2", "admin"), "/admin/vehicles/v1?tab=2");
  assert.equal(p.samePageInArea("/company/admins", "admin"), "/admin/team");
  assert.equal(p.samePageInArea("/admin/team", "company"), "/company/admins");
  assert.equal(p.samePageInArea("/admin/trips", "admin"), "/admin/trips");
  assert.equal(p.samePageInArea("/company/unknown-page", "admin"), null);
  assert.equal(p.samePageInArea("/no-fleet", "company"), null);
  assert.equal(p.samePageInArea("/company/trips", "driver"), null);
});

test("settings: company links are off unless the API says so", () => {
  assert.equal(p.FIGBLOOM_OFF.companyLinks, false);
});

test("the sign-in return check runs on the normalised path: never a sign-in page, never off-site", () => {
  for (const bad of ["/login", "/x/../login", "/%2E/login", "/LOGIN?next=/a", "/auth/callback", "/\t/evil.com", "//evil.com", null]) {
    assert.equal(p.isSafeReturn(bad), false, String(bad));
  }
  assert.equal(p.isSafeReturn("/company/vehicles?figbloom_company=x"), true);
  assert.equal(p.isSafeReturn("/login-help"), true);
});

test("the portal's sign-out: with the bar on, for everyone but Figbloom staff, and never on a timeout", () => {
  const base = { timeout: false, bar: true, pool: "customers", supportView: false, figbloomStaff: false };
  assert.equal(p.portalSignOutWanted(base), true);
  assert.equal(p.portalSignOutWanted({ ...base, pool: null }), true, "Fleet's own password sessions too");
  assert.equal(p.portalSignOutWanted({ ...base, bar: false }), false);
  assert.equal(p.portalSignOutWanted({ ...base, timeout: true }), false);
  assert.equal(p.portalSignOutWanted({ ...base, pool: "staff" }), false);
  assert.equal(p.portalSignOutWanted({ ...base, pool: "password", figbloomStaff: true }), false);
  assert.equal(p.portalSignOutWanted({ ...base, supportView: true }), false);
});
