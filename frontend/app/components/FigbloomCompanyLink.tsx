"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "../context/AuthContext";
import { apiRequest } from "../lib/api";
import { notify } from "../lib/notify";
import { redirectPathForRole, roleLabel } from "../lib/roleRedirect";
import { LoginResponse } from "../types/auth";
import { UUID, loadFigbloomSettings, samePageInArea, switchPaused, switchStartPath, whenShown, withoutFigbloomParams } from "../lib/figbloomPortal";

// ?figbloom_company=<platform company id> on any signed-in page (ERP PORTAL_CONTRACT.md 5.2): the Figbloom bar and
// the portal add it to every link. Fleet switches to that company when the person is in it, and stays on the same
// page (in the new role's area). When they aren't in it:
// - with sign-in without a click on, and no switch in the last 5 minutes, Fleet signs in again by itself as the
//   account Figbloom is signed in as (an account switch, "link"): the session is replaced only if that account is in
//   the company, else kept;
// - otherwise Fleet says so and stays where it is.
// The parameter is then taken out of the address, so a reload does nothing again. Nothing happens while the browser
// only prerenders the page, and nothing at all unless the API's FIGBLOOM_COMPANY_LINKS (or FIGBLOOM_BAR) is on: with
// it off the parameter is left alone, as before.
export default function FigbloomCompanyLink() {
  const { user, adoptSession } = useAuth();
  const router = useRouter();
  const handled = useRef<string | null>(null);

  useEffect(() => {
    const url = new URL(window.location.href);
    const company = url.searchParams.get("figbloom_company")?.trim() ?? "";
    if (!user || user.support || !company || handled.current === url.href) return;
    handled.current = url.href;
    const clean = withoutFigbloomParams(url);
    whenShown(() => {
      void (async () => {
        const settings = await loadFigbloomSettings();
        if (!settings.companyLinks) return;
        if (!UUID.test(company)) {
          router.replace(clean);
          return;
        }
        const result = await apiRequest<{ outcome: string } & Partial<LoginResponse>>("/api/auth/figbloom-company", {
          method: "POST",
          body: JSON.stringify({ company, refreshToken: localStorage.getItem("refreshToken") }),
          notifyErrors: false,
          successMessage: false,
        });
        if (result.outcome === "switched" && result.user && result.accessToken && result.refreshToken) {
          adoptSession(result as LoginResponse);
          notify({
            kind: "success",
            title: `Now in ${result.user.companyName ?? "that fleet"}`,
            message: `You're working as ${roleLabel(result.user.role, result.user.adminAccess)}.`,
          });
          // the same page in the new role's area (an owner's /company, an admin's /admin), else the role's dashboard
          const area = redirectPathForRole(result.user.role).split("/")[1];
          router.replace(samePageInArea(clean, area) ?? redirectPathForRole(result.user.role));
          return;
        }
        if (result.outcome === "no_access") {
          if (settings.autoSignIn && !switchPaused(document.cookie)) {
            window.location.assign(switchStartPath(`${url.pathname}${url.search}`, "link", company));
            return;
          }
          notify({ kind: "info", title: "Not in that company here", message: "You aren't part of that company in Figbloom Fleet. Ask its owner to add you." });
        }
        router.replace(clean);
      })().catch(() => router.replace(clean));
    });
  }, [user, adoptSession, router]);

  return null;
}
