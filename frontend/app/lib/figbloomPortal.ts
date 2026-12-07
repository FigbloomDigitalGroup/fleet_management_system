// The ERP portal (erp.figbloom.org) seen from the dashboard: ERP PORTAL_CONTRACT.md 5 and 11.3, and
// figbloom-erp-portal docs/INCLUDE_THE_BAR.md. Everything here is off until the API says otherwise
// (GET /api/auth/figbloom-settings, from the API's own settings), so the dashboard image never needs a rebuild to
// switch it on:
//
//   FIGBLOOM_BAR=on            the Figbloom bar across the top, and every sign-out ends with the portal's sign-out
//   FIGBLOOM_COMPANY_LINKS=on  ?figbloom_company= on a signed-in page opens that company (also on with FIGBLOOM_BAR)
//   FIGBLOOM_AUTO_SIGN_IN      sign-in without a click: on whenever COGNITO_SIGN_IN=on, "off" stops it
//   FIGBLOOM_PORTAL_URL        the portal's address (default https://erp.figbloom.org)
//
// Sign-in without a click: someone who arrives from Figbloom (a link with ?figbloom_company=<platform company id>,
// or ?figbloom=1) without a Fleet session goes straight into Figbloom sign-in with prompt=none
// (/auth/figbloom/start?auto=1), and comes back to the page they asked for. Never a loop: an automatic attempt sets
// a 5-minute cookie (AUTO_TRIED_COOKIE) and no other automatic attempt starts while it is there. Figbloom's
// login_required, interaction_required and consent_required land quietly on /login, the page kept.
//
// Plain functions, no React, no imports: the start route (server) uses some of them.

// as lib/api.ts (not imported, so the server route doesn't load the browser's request helpers)
const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:5000";

export interface FigbloomSettings {
  signIn: boolean;
  autoSignIn: boolean;
  bar: boolean;
  companyLinks: boolean;
  portalUrl: string;
}

export const DEFAULT_PORTAL_URL = "https://erp.figbloom.org";
export const FIGBLOOM_OFF: FigbloomSettings = { signIn: false, autoSignIn: false, bar: false, companyLinks: false, portalUrl: DEFAULT_PORTAL_URL };

const SETTINGS_KEY = "fleet:figbloom-settings";
const SETTINGS_TIMEOUT_MS = 3000;

/** The settings as the API last gave them (kept so the bar's 48 pixels are there from the first paint), or null. */
export function cachedFigbloomSettings(): FigbloomSettings | null {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null");
    return saved && typeof saved === "object" ? readSettings(saved) : null;
  } catch {
    return null;
  }
}

function readSettings(value: Record<string, unknown>): FigbloomSettings {
  return {
    signIn: value.signIn === true,
    autoSignIn: value.autoSignIn === true,
    bar: value.bar === true,
    companyLinks: value.companyLinks === true,
    portalUrl: safePortalUrl(value.portalUrl),
  };
}

/** An https origin, or the default: the bar's script and the sign-out only ever go to an https portal. */
export function safePortalUrl(value: unknown): string {
  try {
    const url = new URL(String(value ?? ""));
    if (url.protocol === "https:" && !url.username && !url.password) return url.origin;
  } catch {
    // not an address
  }
  return DEFAULT_PORTAL_URL;
}

let loading: Promise<FigbloomSettings> | null = null;

/**
 * The settings from the API, once per page load (then cached). If the API can't be reached, the last ones seen, or
 * everything off.
 */
export function loadFigbloomSettings(): Promise<FigbloomSettings> {
  if (loading) return loading;
  loading = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SETTINGS_TIMEOUT_MS);
    try {
      const res = await fetch(`${API_URL}/api/auth/figbloom-settings`, { signal: controller.signal });
      if (!res.ok) throw new Error(`settings ${res.status}`);
      const settings = readSettings(await res.json());
      try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
      } catch {
        // storage unavailable: asked again next time
      }
      return settings;
    } catch {
      loading = null; // try again later
      return cachedFigbloomSettings() ?? FIGBLOOM_OFF;
    } finally {
      clearTimeout(timer);
    }
  })();
  return loading;
}

// ---- cookies (flags only, nothing secret: the page reads them on purpose)

export const AUTO_TRIED_COOKIE = "figbloom_auto_tried";
export const AUTO_PAUSE_SECONDS = 5 * 60;
export const SWITCH_PAUSE_COOKIE = "figbloom_switch_tried";
export const SWITCH_PAUSE_SECONDS = 5 * 60;
/** After a switch came back as the same account: switching again soon can't help. */
export const SAME_ACCOUNT_PAUSE_SECONDS = 60 * 60;

/** Whether a flag cookie is set in a cookie string (a request's Cookie header, or document.cookie). */
export function hasCookie(name: string, cookies: string | null | undefined): boolean {
  return (cookies ?? "").split(";").some((c) => {
    const part = c.trim();
    return part.startsWith(`${name}=`) && part.length > name.length + 1;
  });
}

export function flagCookie(name: string, seconds: number, secure: boolean): string {
  return `${name}=${seconds > 0 ? "1" : ""}; Path=/; Max-Age=${Math.max(0, Math.trunc(seconds))}; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function setFlag(name: string, seconds: number) {
  try {
    document.cookie = flagCookie(name, seconds, window.location.protocol === "https:");
  } catch {
    // no cookies: nothing to remember
  }
}

export const clearFlag = (name: string) => setFlag(name, 0);

export const switchPaused = (cookies: string | null | undefined) => hasCookie(SWITCH_PAUSE_COOKIE, cookies);

// ---- sign-in without a click

export const START_PATH = "/auth/figbloom/start";
/** Answer to a look-ahead request that would start a sign-in: 425 Too Early, never a 2xx (a 2xx would be kept as the page). */
export const SPECULATIVE_REFUSAL_STATUS = 425;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SAFE_BASE = "https://fleet.invalid";

/**
 * A path in the dashboard to come back to, or null. Browsers drop tabs, CR and LF from addresses and read "\\" as
 * "/", so "/<TAB>/evil.example" would become "//evil.example": any control character or backslash is refused, and what
 * is left must resolve to this site. Returns the path and query only (never a host, never a fragment).
 */
export function safeNext(value: string | null | undefined): string | null {
  if (!value || !value.startsWith("/") || value.length > 2000 || /[\x00-\x1F\x7F\\]/.test(value)) return null;
  try {
    const url = new URL(value, SAFE_BASE);
    if (url.origin !== SAFE_BASE) return null;
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

/**
 * A page to come back to after signing in (the dashboard's own rule, AuthContext isSafeReturnPath): safeNext's rule,
 * and never a sign-in page, checked on the normalised path (so "/x/../login" or "/%2E/login" can't slip through).
 */
export function isSafeReturn(path: string | null | undefined): path is string {
  const normalised = path ? safeNext(path) : null;
  if (!normalised) return false;
  return !/^\/(login|register|forgot-password|reset-password|auth)(\/|\?|$)/i.test(normalised);
}

/**
 * Whether a sign-out ends with the portal's sign-out: with the bar on, for every sign-out a person asks for (not a
 * timeout), except Figbloom staff's (the staff pool, their own area, or a support view): the portal never had their
 * session, and their own staff sign-in must end.
 */
export function portalSignOutWanted(s: { timeout: boolean; bar: boolean; pool: string | null; supportView: boolean; figbloomStaff: boolean }): boolean {
  return !s.timeout && s.bar && s.pool !== "staff" && !s.supportView && !s.figbloomStaff;
}

/** Whether the link came from Figbloom: ?figbloom_company=<id> (the portal and the bar) or ?figbloom=1. */
export function cameFromFigbloom(url: URL): boolean {
  return !!url.searchParams.get("figbloom_company")?.trim() || url.searchParams.get("figbloom") === "1";
}

const ownRoute = (path: string) => path.startsWith("/auth/") || path === "/signed-out";

/**
 * Where to come back after the sign-in: the page asked for, query included (figbloom_company stays, so the page opens
 * the right company). /login keeps the page it was holding (its own ?next=), else Fleet's overview for the company it
 * was given (/dashboard?figbloom_company=<id>), else /dashboard.
 */
export function returnPathFor(url: URL): string {
  if (url.pathname === "/login") {
    const held = safeNext(url.searchParams.get("next"));
    if (held) return held;
    const company = url.searchParams.get("figbloom_company")?.trim();
    return company ? `/dashboard?${new URLSearchParams({ figbloom_company: company })}` : "/dashboard";
  }
  if (ownRoute(url.pathname)) return "/dashboard";
  return safeNext(`${url.pathname}${url.search}`) ?? "/dashboard";
}

/**
 * The automatic sign-in to start for this page, or null: only with it switched on, for a link from Figbloom (the page
 * itself, or the page /login is holding), outside the sign-in routes, and not within the pause after an earlier try.
 */
export function autoSignInTarget(url: URL, settings: FigbloomSettings, cookies: string | null | undefined): string | null {
  if (!settings.autoSignIn || ownRoute(url.pathname) || hasCookie(AUTO_TRIED_COOKIE, cookies)) return null;
  const held = url.pathname === "/login" ? safeNext(url.searchParams.get("next")) : null;
  const fromFigbloom = cameFromFigbloom(url) || (!!held && cameFromFigbloom(new URL(held, "https://fleet.invalid")));
  if (!fromFigbloom) return null;
  return `${START_PATH}?auto=1&next=${encodeURIComponent(returnPathFor(url))}`;
}

/** The start of an account switch for a ?figbloom_company= page the person has no access to (link) or the bar (any). */
export function switchStartPath(next: string, mode: "any" | "link", company?: string | null): string {
  const params = new URLSearchParams({ auto: "1", switch: mode, next: safeNext(next) ?? "/dashboard" });
  if (mode === "link" && company) params.set("company", company);
  return `${START_PATH}?${params}`;
}

/**
 * Whether the request is the browser looking ahead (`Sec-Purpose: prefetch` or `prefetch;prerender`), not the
 * person. Such a request starts nothing and sets no cookie.
 */
export function isSpeculative(headers: Headers): boolean {
  const purpose = (headers.get("sec-purpose") ?? headers.get("purpose") ?? "").toLowerCase();
  return purpose.includes("prefetch") || purpose.includes("prerender");
}

export const QUIET_ERRORS = ["login_required", "interaction_required", "consent_required"] as const;
export const isQuietError = (error: string | null | undefined) => !!error && (QUIET_ERRORS as readonly string[]).includes(error);
/** An error code fit for a log line: letters, digits and underscores only, at most 64. */
export const loggableError = (error: string) => error.replace(/[^A-Za-z0-9_]/g, "").slice(0, 64) || "unknown";
/** Where an automatic attempt answered with a quiet error lands: /login, no banner, the page kept. */
export const quietLoginPath = (next: string | null) => (next ? `/login?next=${encodeURIComponent(next)}` : "/login");

/** Runs fn once the page is really shown (never while the browser prerenders it). */
export function whenShown(fn: () => void) {
  const doc = document as Document & { prerendering?: boolean };
  if (doc.prerendering) document.addEventListener("prerenderingchange", () => fn(), { once: true });
  else fn();
}

/**
 * No session here: start Figbloom sign-in by itself when the link came from Figbloom (and it's on), else /login with
 * the page kept (as before).
 */
export async function signInFromHere(push: (path: string) => void): Promise<void> {
  const url = new URL(window.location.href);
  const target = autoSignInTarget(url, await loadFigbloomSettings(), document.cookie);
  if (target) {
    whenShown(() => window.location.replace(target));
    return;
  }
  push(`/login?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`);
}

// The sections of the owner's area (/company) and the admins' area (/admin). The same page has the same name in both,
// except the team page: /company/admins for the owner, /admin/team for full admins.
const AREA_SECTIONS: Record<"company" | "admin", string[]> = {
  company: ["dashboard", "live-map", "vehicles", "drivers", "trips", "jobs", "routes", "geofences", "alerts", "agent", "expenses", "inspections", "reports", "messages", "admins", "billing", "hr", "my-hr", "settings"],
  admin: ["dashboard", "live-map", "vehicles", "drivers", "trips", "jobs", "routes", "geofences", "alerts", "agent", "expenses", "inspections", "reports", "messages", "team", "billing", "hr", "my-hr", "settings"],
};
const SAME_PAGE: Record<string, string> = { admins: "team", team: "admins" };

/**
 * The same page in another area (after switching company changed the person's role): /company/<section>/... becomes
 * /admin/<section>/..., the team page mapped (admins and team), query kept. Null when there is no such page there (or
 * the path isn't in an area): then the role's dashboard.
 */
export function samePageInArea(path: string, area: string): string | null {
  if (area !== "company" && area !== "admin") return null;
  const url = new URL(path, SAFE_BASE);
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] !== "company" && parts[0] !== "admin") return null;
  const section = parts[1] ?? "dashboard";
  const mapped = parts[0] === area ? section : (SAME_PAGE[section] ?? section);
  if (!AREA_SECTIONS[area].includes(mapped)) return null;
  return `/${[area, mapped, ...parts.slice(2)].join("/")}${url.search}`;
}

/** The address with figbloom_company (and figbloom) taken out: once handled, a reload doesn't do it again. */
export function withoutFigbloomParams(url: URL): string {
  const params = new URLSearchParams(url.search);
  params.delete("figbloom_company");
  params.delete("figbloom");
  const query = params.toString();
  return `${url.pathname}${query ? `?${query}` : ""}${url.hash}`;
}

// ---- the Figbloom bar

export const BAR_PRODUCT = "fleet";
export const BAR_HEIGHT = "48px";
export const SIGN_OUT_EVENT = "figbloom-bar-sign-out";
export const ACCOUNT_MISMATCH_EVENT = "figbloom-bar-account-mismatch";
/** Where the portal's sign-out comes back to: a Fleet page anyone can open. */
export const SIGNED_OUT_PATH = "/signed-out";

export const barScriptUrl = (portal: string) => `${safePortalUrl(portal)}/bar/v1/bar.js`;
export const portalHomeUrl = (portal: string) => `${safePortalUrl(portal)}/home`;

/** The portal's sign-out, then back to Fleet's signed-out page (ERP PORTAL_CONTRACT.md 5.4). */
export function portalSignOutUrl(portal: string, origin: string): string {
  return `${safePortalUrl(portal)}/auth/figbloom/sign-out?return=${encodeURIComponent(`${origin}${SIGNED_OUT_PATH}`)}`;
}

/**
 * The bar's fixed label for a page (recently visited, "Back to"): the menu item's name, never a record's title, a
 * person's name or an amount. From the path's section only (never from an id).
 */
const SECTIONS: Record<string, string> = {
  dashboard: "Overview",
  "live-map": "Live map",
  vehicles: "Vehicles",
  drivers: "Drivers",
  trips: "Trips",
  jobs: "Jobs & routes",
  routes: "Jobs & routes",
  geofences: "Geofences",
  alerts: "Alerts",
  agent: "Alerts",
  expenses: "Expenses",
  inspections: "Inspections & maintenance",
  reports: "Reports",
  messages: "Messages",
  admins: "Team",
  team: "Team",
  billing: "Billing",
  hr: "HR & Payroll",
  "my-hr": "My HR",
  settings: "Settings",
};

export function pageNameFor(pathname: string): string {
  const parts = pathname.split("?")[0].split("#")[0].split("/").filter(Boolean);
  if (parts[0] !== "company" && parts[0] !== "admin") return "Figbloom Fleet";
  return SECTIONS[parts[1] ?? ""] ?? "Figbloom Fleet";
}

/** sessionStorage key of this tab's guard for one portal account and one Fleet account. */
export const pairGuardKey = (portalSub: string, productSub: string) => `figbloom-switch:${portalSub}:${productSub}`;
export const PAIR_GUARD_MS = 10 * 60_000;

/**
 * This tab's own guard, checked before the bar's event is taken over: at most one switch per portal and Fleet account
 * pair in 10 minutes. Records the try when it says yes. A storage that can't be used says no.
 */
export function takePairGuard(storage: Pick<Storage, "getItem" | "setItem"> | null, portalSub: string, productSub: string, now = Date.now()): boolean {
  if (!storage) return false;
  try {
    const key = pairGuardKey(portalSub, productSub);
    const last = Number(storage.getItem(key));
    if (Number.isFinite(last) && last > 0 && now - last < PAIR_GUARD_MS) return false;
    storage.setItem(key, String(now));
    return true;
  } catch {
    return false;
  }
}

/**
 * The answer of /auth/figbloom/start (app/auth/figbloom/start/route.ts, which documents it). signInOn: Figbloom sign-in
 * is set up in this dashboard (NEXT_PUBLIC_FIGBLOOM_SIGN_IN=on).
 */
export function startAnswer(request: Request, signInOn: boolean): Response {
  const noStore = { "Cache-Control": "no-store" };
  if (isSpeculative(request.headers)) return new Response(null, { status: SPECULATIVE_REFUSAL_STATUS, headers: noStore });

  const url = new URL(request.url);
  const params = url.searchParams;
  const next = safeNext(params.get("next"));
  const auto = params.get("auto") === "1";
  const mode = params.get("switch");
  const switchTo = auto && (mode === "any" || mode === "link") ? mode : null;
  const company = params.get("company")?.trim() ?? "";
  const cookies = request.headers.get("cookie");
  const secure = url.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
  const go = (location: string, setCookies: string[] = []) => {
    const headers = new Headers({ ...noStore, Location: location });
    for (const c of setCookies) headers.append("Set-Cookie", c);
    return new Response(null, { status: 303, headers });
  };

  // an account switch never ends on /login: without Figbloom sign-in in this dashboard, straight back to the page
  if (!signInOn) return go(switchTo ? (next ?? "/dashboard") : quietLoginPath(next));
  if (switchTo) {
    // a link switch needs the company asked for; within the pause, straight back to the page
    if ((switchTo === "link" && !UUID.test(company)) || hasCookie(SWITCH_PAUSE_COOKIE, cookies)) return go(next ?? "/dashboard");
  } else if (auto && hasCookie(AUTO_TRIED_COOKIE, cookies)) {
    return go(quietLoginPath(next));
  }

  const onward = new URLSearchParams();
  if (next) onward.set("next", next);
  if (auto) onward.set("auto", "1");
  if (switchTo) onward.set("switch", switchTo);
  if (switchTo === "link") onward.set("company", company);
  const set: string[] = [];
  if (auto) set.push(flagCookie(AUTO_TRIED_COOKIE, AUTO_PAUSE_SECONDS, secure));
  if (switchTo) set.push(flagCookie(SWITCH_PAUSE_COOKIE, SWITCH_PAUSE_SECONDS, secure));
  return go(`/auth/figbloom/go?${onward}`, set);
}

// ---- the bar's account-mismatch event

export type SwitchOutcome = "switched" | "refused" | "failed";
type GuardStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * The handler for the bar's `figbloom-bar-account-mismatch` { portalSub, productSub }, for the session whose Figbloom
 * sub is userSub. It takes the event over (preventDefault) only when the event names this session's account, no
 * switch happened in this browser in the last 5 minutes, and this tab hasn't tried the same pair of accounts in the
 * last 10 minutes; otherwise the event is the bar's (it shows its own notice). Once taken over, the event can't be
 * handed back, so a refusal or a failure shows Fleet's own notice; a failure to reach Fleet frees the pair's guard.
 */
export function accountMismatchHandler(
  userSub: string | null,
  storage: () => GuardStorage | null,
  cookies: () => string,
  notice: (outcome: Exclude<SwitchOutcome, "switched">) => void,
  attempt: (portalSub: string, productSub: string) => Promise<SwitchOutcome>
) {
  return (event: Event) => {
    const detail = (event as CustomEvent<{ portalSub?: unknown; productSub?: unknown }>).detail;
    const portalSub = typeof detail?.portalSub === "string" ? detail.portalSub : "";
    if (!userSub || !portalSub || detail?.productSub !== userSub || portalSub === userSub) return;
    const store = storage();
    if (switchPaused(cookies()) || !takePairGuard(store, portalSub, userSub)) return;
    event.preventDefault();
    void attempt(portalSub, userSub).then((outcome) => {
      if (outcome === "switched") return;
      if (outcome === "failed") {
        try {
          store?.removeItem(pairGuardKey(portalSub, userSub));
        } catch {
          // nothing to free
        }
      }
      notice(outcome);
    });
  };
}
