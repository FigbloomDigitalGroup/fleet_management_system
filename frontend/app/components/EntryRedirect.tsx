"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "../context/AuthContext";
import { redirectPathForRole } from "../lib/roleRedirect";
import { signInFromHere } from "../lib/figbloomPortal";
import FullPageLoading from "./FullPageLoading";

// The short addresses Figbloom's ERP portal and bar link to (figbloom-erp-portal src/lib/catalogue.ts: /vehicles,
// /drivers, /trips, /maintenance; /dashboard for the overview). Fleet's pages live in each role's own area
// (/company/... for owners, /admin/... for admins and team roles), so these forward there, the query kept
// (?figbloom_company= then opens the right company). Signed out: Figbloom sign-in by itself for a link from Figbloom,
// else /login, and back here afterwards.
export default function EntryRedirect({ section }: { section: string }) {
  const { user, loading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (loading) return;
    if (!user) {
      void signInFromHere(router.push);
      return;
    }
    const home = redirectPathForRole(user.role);
    const area = home.split("/")[1];
    const target = area === "company" || area === "admin" ? `/${area}/${section}` : home;
    router.replace(`${target}${window.location.search}`);
  }, [user, loading, router, section]);

  return <FullPageLoading />;
}
