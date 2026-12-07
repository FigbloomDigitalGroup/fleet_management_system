"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { useAuth } from "../context/AuthContext";
import { apiRequest } from "../lib/api";
import {
  ACCOUNT_MISMATCH_EVENT,
  BAR_HEIGHT,
  BAR_PRODUCT,
  SIGN_OUT_EVENT,
  SwitchOutcome,
  accountMismatchHandler,
  barScriptUrl,
  pageNameFor,
  portalHomeUrl,
} from "../lib/figbloomPortal";

// The Figbloom bar across the top of the dashboard (ERP PORTAL_CONTRACT.md 5.4; figbloom-erp-portal
// docs/INCLUDE_THE_BAR.md), shown by AppShell only while the API's FIGBLOOM_BAR is on. The portal's script draws it
// inside <figbloom-bar>; until it has (and forever, if it can't load) the children show: a plain link to Figbloom
// home and Fleet's own Sign out.
//
// - The bar's Sign out fires `figbloom-bar-sign-out`: Fleet signs out itself, which ends with the portal's sign-out.
// - `figbloom-bar-account-mismatch` { portalSub, productSub }: the portal is signed in as another Figbloom account.
//   Fleet takes the event over only for its own session's account, outside the 5-minute pause after a switch, and
//   at most once per pair of accounts in 10 minutes in this tab (checked before preventDefault). The API then checks
//   that the portal's account can use Fleet before anything changes, and Fleet signs in again by itself as that
//   account (the session is replaced only once the new account is known to get in). If Fleet refuses or can't be
//   reached, Fleet shows its own notice: the event can't be handed back to the bar once taken.
// - The bar's script is added only once these listeners are attached: it is an async module and sends the mismatch
//   as soon as it runs.

declare module "react" {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      "figbloom-bar": React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & {
        product?: string;
        "user-sub"?: string;
        "user-email"?: string;
        company?: string;
        "page-name"?: string;
      };
    }
  }
}

/**
 * Asks the API whether to switch to the portal's account, and goes where it says (Figbloom sign-in by itself, back to
 * this page). "refused": the API said no (409); "failed": no answer, or an unexpected one.
 */
export async function switchToPortalAccount(portalSub: string, productSub: string): Promise<SwitchOutcome> {
  const next = `${window.location.pathname}${window.location.search}`;
  try {
    const answer = await apiRequest<{ location?: unknown }>("/api/auth/figbloom-switch", {
      method: "POST",
      body: JSON.stringify({ portalSub, productSub, next }),
      silent: true,
      successMessage: false,
    });
    if (typeof answer?.location === "string" && answer.location.startsWith("/auth/figbloom/start?")) {
      window.location.assign(answer.location);
      return "switched";
    }
    return "failed";
  } catch (err) {
    return (err as { status?: number })?.status === 409 ? "refused" : "failed";
  }
}

const sessionStore = () => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

interface BarDetails {
  userSub: string | null;
  userEmail: string;
  company: string | null;
}

export default function FigbloomBar({ portalUrl }: { portalUrl: string }) {
  const { user, logout } = useAuth();
  const pathname = usePathname() ?? "/";
  const [details, setDetails] = useState<BarDetails | null>(null);
  // the bar's script goes in only once the listeners below are attached
  const [listening, setListening] = useState(false);
  // Fleet's own notice, when it took the bar's account-mismatch event over and couldn't switch
  const [notice, setNotice] = useState(false);
  const companyId = user?.companyId ?? null;

  // the person's Figbloom sub and the platform's id for the company, again after a fleet switch
  useEffect(() => {
    let cancelled = false;
    apiRequest<BarDetails>("/api/auth/figbloom-bar", { silent: true })
      .then((d) => !cancelled && setDetails(d))
      .catch(() => !cancelled && setDetails({ userSub: null, userEmail: user?.email ?? "", company: null }));
    return () => {
      cancelled = true;
    };
  }, [companyId, user?.email]);

  const userSub = details?.userSub ?? null;
  useEffect(() => {
    if (!details) return;
    const onSignOut = (event: Event) => {
      event.preventDefault();
      logout();
    };
    const onMismatch = accountMismatchHandler(userSub, sessionStore, () => document.cookie, () => setNotice(true), switchToPortalAccount);
    document.addEventListener(SIGN_OUT_EVENT, onSignOut);
    document.addEventListener(ACCOUNT_MISMATCH_EVENT, onMismatch);
    // the script may only go in once these listeners are attached: this state follows the attachment on purpose
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setListening(true);
    return () => {
      document.removeEventListener(SIGN_OUT_EVENT, onSignOut);
      document.removeEventListener(ACCOUNT_MISMATCH_EVENT, onMismatch);
    };
    // logout changes on every render of the provider; the latest one is called through the closure of this render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [details, userSub]);

  return (
    <>
      {/* a module script, loaded once (async: React treats it as a resource), only after the listeners are attached */}
      {listening && <script type="module" async src={barScriptUrl(portalUrl)} crossOrigin="anonymous" />}
      <figbloom-bar
        product={BAR_PRODUCT}
        user-sub={userSub ?? undefined}
        user-email={details?.userEmail ?? user?.email ?? undefined}
        company={details?.company ?? undefined}
        page-name={pageNameFor(pathname)}
        className="figbloom-bar print:hidden"
        style={{ height: BAR_HEIGHT }}
      >
        <a href={portalHomeUrl(portalUrl)}>Figbloom home</a>{" "}
        <button type="button" data-figbloom-sign-out onClick={() => logout()}>
          Sign out
        </button>
      </figbloom-bar>
      {notice && (
        <div role="status" className="figbloom-account-notice print:hidden">
          <span>Figbloom is signed in as another account here. Fleet stays signed in as {user?.email}.</span>
          <button type="button" onClick={() => logout()}>
            Sign out
          </button>
          <button type="button" aria-label="Dismiss" onClick={() => setNotice(false)}>
            ×
          </button>
        </div>
      )}
    </>
  );
}
