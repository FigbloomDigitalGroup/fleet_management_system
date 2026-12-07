// Figbloom platform settings (FLEET_PLATFORM_CONTRACT.md section 2), read
// from the environment each time so a test (or a restart with new settings)
// sees the current value.

// PLATFORM_DECISIONS_ENABLED: once on, company approval, rejection,
// suspension and reactivation are decided in the Figbloom console only. The
// platform's decision webhook applies them, and Fleet's own /platform
// approve/suspend is refused.
export function platformDecisionsEnabled(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.PLATFORM_DECISIONS_ENABLED ?? "").trim());
}

// Where Figbloom staff decide (shown on Fleet's own company page).
export function platformConsoleUrl(env = process.env) {
  return String(env.PLATFORM_CONSOLE_URL || "https://console.figbloom.org").trim().replace(/\/+$/, "");
}

export const DECIDED_IN_CONSOLE = "Company approval and suspension are decided in the Figbloom console";

// The 409 Fleet's own approve/suspend answers while decisions are on.
export function decidedInConsoleBody(env = process.env) {
  return { error: `${DECIDED_IN_CONSOLE}.`, code: "decided_in_console", consoleUrl: platformConsoleUrl(env) };
}

// HR_INTEGRATION_ENABLED (FLEET_HR_CONTRACT.md section 3), off by default:
// Figbloom HR for Fleet companies. On: team members and drivers are sent to
// HR (fleet.staff.*), HR's events (hr.employee.left, hr.leave.*) are applied,
// and the HR & Payroll and My HR pages show. Off: nothing is queued, HR's
// events are answered 503 (the platform keeps them and retries), and the
// pages are hidden.
export function hrIntegrationEnabled(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.HR_INTEGRATION_ENABLED ?? "").trim());
}

// HR_MY_HR_URL: Figbloom HR's My HR API, e.g.
// https://hr.figbloom.org/api/integrations/my-hr (https, no trailing slash);
// null when unset or not https.
export function hrMyHrUrl(env = process.env) {
  const raw = String(env.HR_MY_HR_URL ?? "").trim();
  if (!raw) return null;
  try {
    if (new URL(raw).protocol !== "https:") return null;
  } catch {
    return null;
  }
  return raw.replace(/\/+$/, "");
}

// ---- The ERP portal, stage 1 (ERP PORTAL_CONTRACT.md 4.2, 5 and 11.3).
// Every switch below is off by default, so merging changes nothing.

const isOn = (value) => String(value ?? "").trim().toLowerCase() === "on";

// PLATFORM_MEMBERS=on: who is in each Fleet company is reported to the
// platform (PUT /products/fleet/tenants/{companyId}/members), through the
// outbox (lib/platform/members.js), so the ERP portal can list the company.
export function platformMembersEnabled(env = process.env) {
  return isOn(env.PLATFORM_MEMBERS);
}

// PLATFORM_EVENTS=on: platform.module.enabled for "fleet" sets a Fleet
// company up from the Figbloom company profile (lib/platform/moduleEnabled.js).
// Off: such an event is answered 503 and kept by the platform for later.
export function platformEventsEnabled(env = process.env) {
  return isOn(env.PLATFORM_EVENTS);
}

// FIGBLOOM_BAR=on: the Figbloom bar across the top of the dashboard, and
// every sign-out ends with the portal's sign-out (the dashboard reads this
// from GET /api/auth/figbloom-settings).
export function figbloomBarEnabled(env = process.env) {
  return isOn(env.FIGBLOOM_BAR);
}

// FIGBLOOM_COMPANY_LINKS=on (or FIGBLOOM_BAR=on, whose company switcher relies on it): ?figbloom_company=<platform
// company id> on a signed-in dashboard page switches to that company, or starts an account switch when the person
// isn't in it. Off: the parameter is ignored, as before.
export function companyLinksEnabled(env = process.env) {
  return isOn(env.FIGBLOOM_COMPANY_LINKS) || figbloomBarEnabled(env);
}

// Sign-in without a click: on whenever Figbloom sign-in is on
// (COGNITO_SIGN_IN=on), unless FIGBLOOM_AUTO_SIGN_IN=off.
export function autoSignInEnabled(env = process.env) {
  return isOn(env.COGNITO_SIGN_IN) && String(env.FIGBLOOM_AUTO_SIGN_IN ?? "").trim().toLowerCase() !== "off";
}

export const DEFAULT_PORTAL_URL = "https://erp.figbloom.org";

// The portal's origin: FIGBLOOM_PORTAL_URL when it is an https address,
// else https://erp.figbloom.org.
export function portalUrl(env = process.env) {
  const given = String(env.FIGBLOOM_PORTAL_URL ?? "").trim();
  try {
    const url = new URL(given);
    if (url.protocol === "https:" && !url.username && !url.password) return url.origin;
  } catch {
    // not an address: the default
  }
  return DEFAULT_PORTAL_URL;
}
