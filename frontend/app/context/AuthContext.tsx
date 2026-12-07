"use client";

import { createContext, useContext, useEffect, useState, ReactNode } from "react";
import { useRouter } from "next/navigation";
import { API_URL, apiRequest } from "../lib/api";
import { isStaffRole } from "../lib/staffRoles";
import { User, LoginResponse, SupportView, Membership } from "../types/auth";
import { STAFF_SESSION_KEY, SUPPORT_VIEW_ENDED_EVENT, enterSupportSession, restoreStaffSession } from "../lib/supportView";
import { MEMBERSHIPS_KEY, PENDING_FLEET_KEY, SESSION_CHANGED_EVENT, SessionChange, readMemberships, storeMemberships } from "../lib/fleetSession";
import { redirectPathForRole, roleLabel } from "../lib/roleRedirect";
import { notify } from "../lib/notify";
import { FigbloomPool, FigbloomReturn, figbloomLogoutUrl, sessionPool } from "../lib/figbloomSignIn";
import {
  AUTO_TRIED_COOKIE,
  SAME_ACCOUNT_PAUSE_SECONDS,
  cachedFigbloomSettings,
  clearFlag,
  loadFigbloomSettings,
  isSafeReturn,
  portalSignOutUrl,
  portalSignOutWanted,
  setFlag,
  SWITCH_PAUSE_COOKIE,
} from "../lib/figbloomPortal";

interface RegisterPayload {
  companyName: string;
  industry?: string;
  ownerName: string;
  email: string;
  password: string;
}

// POST /api/auth/fleets: a new fleet for someone already signed in.
export interface NewFleetResult {
  company: { _id: string; name: string; status: string };
  approval: "console" | "manual" | "auto";
  supportEmail?: string;
  // switched straight in (an active company)
  switched: boolean;
}

interface AuthContextType {
  user: User | null;
  loading: boolean;
  // The fleets this person can switch to (FLEET_MEMBERSHIPS_CONTRACT.md).
  memberships: Membership[];
  refreshMemberships: () => Promise<Membership[]>;
  // New tokens for another fleet, then that fleet's home page.
  switchFleet: (companyId: string) => Promise<void>;
  // Figbloom staff with a fleet of their own: back to the staff area.
  backToStaffArea: () => Promise<void>;
  createFleet: (payload: { companyName: string; industry?: string }) => Promise<NewFleetResult>;
  login: (email: string, password: string) => Promise<User>;
  // The callback page: Figbloom's code -> Fleet's session (lib/figbloomSignIn.ts).
  completeFigbloomSignIn: (back: FigbloomReturn) => Promise<User>;
  // The callback page, for an account switch (lib/figbloomPortal.ts): the
  // session is replaced only by an account that can get in, else kept.
  completeFigbloomSwitch: (back: FigbloomReturn) => Promise<SwitchResult>;
  register: (payload: RegisterPayload) => Promise<RegisterResult>;
  // Starts a session from tokens already in hand (a pending registration
  // that was switched on while its owner waited on the "received" screen).
  adoptSession: (data: LoginResponse) => void;
  // returnTo: after a session timeout, the page to come back to once the
  // person signs in again.
  logout: (options?: { returnTo?: string }) => void;
  // True once the person (or a timeout) signed out, so protected pages don't
  // also redirect with their own ?next=.
  signedOut: boolean;
  // Figbloom staff: open a customer fleet read-only (support view), and leave it.
  startSupportView: (companyId: string) => Promise<void>;
  exitSupportView: () => Promise<void>;
}

interface RegisterResult {
  user: User;
  pending: boolean;
  // How a pending company gets switched on: the Figbloom console (usually a
  // minute or two), Figbloom staff ("manual"), or straight away ("auto").
  approval: "console" | "manual" | "auto";
  supportEmail?: string;
  // Only for a pending company: the tokens the API issued, kept in memory by
  // the caller (never stored) so it can check whether the company has been
  // switched on and sign the owner in without retyping their password.
  session?: LoginResponse;
}

// switched: the new session is in place (land: where to go); kept: the
// session as it was (sameAccount: Figbloom answered with the same person).
export type SwitchResult = { outcome: "switched"; user: User; land: string | null } | { outcome: "kept"; sameAccount: boolean };

const AuthContext = createContext<AuthContextType | null>(null);

// Only this site's own pages are allowed as a place to return to after
// signing in (no "//evil.example" or full URLs), and never the sign-in pages.
export function isSafeReturnPath(path: string | null | undefined): path is string {
  return isSafeReturn(path);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [memberships, setMemberships] = useState<Membership[]>([]);
  const [loading, setLoading] = useState(true);
  const [signedOut, setSignedOut] = useState(false);
  const router = useRouter();

  useEffect(() => {
    const savedUser = localStorage.getItem("user");
    const savedToken = localStorage.getItem("accessToken");
    if (savedUser && savedToken) {
      const parsed: User = JSON.parse(savedUser);
      setUser(parsed);
      setMemberships(readMemberships());
      // The owner (or a full admin) can change a team member's role or an
      // admin's access level at any time, and the stored session only knows
      // them from login — re-read them so the UI matches what the server
      // will actually allow.
      if (parsed.role === "ADMIN" || isStaffRole(parsed.role)) {
        apiRequest<{ role?: User["role"]; adminAccess?: User["adminAccess"] }>("/api/users/me")
          .then((me) => {
            const role = me.role && (me.role === "ADMIN" || isStaffRole(me.role)) ? me.role : parsed.role;
            const adminAccess = role === "ADMIN" ? me.adminAccess || "full" : null;
            if (role === parsed.role && adminAccess === (parsed.adminAccess ?? null)) return;
            const next = { ...parsed, role, adminAccess };
            localStorage.setItem("user", JSON.stringify(next));
            setUser(next);
          })
          .catch(() => {});
      }
    }
    setLoading(false);
    // the ERP portal's settings (the bar, sign-in without a click), fresh once per page load
    void loadFigbloomSettings();
  }, []);

  // A token refresh moved the session to another fleet (switched off where
  // they were) or to none: follow it, and say so plainly.
  useEffect(() => {
    function onChanged(e: Event) {
      const { user: next, memberships: list } = (e as CustomEvent<SessionChange>).detail;
      setUser(next);
      setMemberships(list);
      if (!next.role) {
        router.push("/no-fleet");
        return;
      }
      notify({
        kind: "info",
        title: "You were moved to another fleet",
        message: `You no longer have access to the fleet you were in. You're now in ${next.companyName ?? "another fleet"} as ${roleLabel(next.role, next.adminAccess)}.`,
      });
      router.push(redirectPathForRole(next.role));
    }
    window.addEventListener(SESSION_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(SESSION_CHANGED_EVENT, onChanged);
  }, [router]);

  // The API ended the support view (its hour ran out): the staff session is
  // already back (lib/supportView.ts), so take them back to their area.
  useEffect(() => {
    function onEnded(e: Event) {
      const staff = (e as CustomEvent<{ staff: User | null }>).detail?.staff;
      if (!staff) return;
      setUser(staff);
      router.push("/platform/dashboard");
    }
    window.addEventListener(SUPPORT_VIEW_ENDED_EVENT, onEnded);
    return () => window.removeEventListener(SUPPORT_VIEW_ENDED_EVENT, onEnded);
  }, [router]);

  async function startSupportView(companyId: string) {
    if (!user || user.role !== "PLATFORM_ADMIN") throw new Error("Only Figbloom staff can open a customer fleet");
    const data = await apiRequest<{ token: string; session: SupportView & { id: string } }>("/api/support/sessions", {
      method: "POST",
      body: JSON.stringify({ companyId }),
      successMessage: false,
    });
    const supportUser: User = {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      role: "COMPANY_OWNER",
      companyId: data.session.companyId,
      adminAccess: null,
      support: {
        sessionId: data.session.id,
        companyId: data.session.companyId,
        companyName: data.session.companyName,
        expiresAt: data.session.expiresAt,
      },
    };
    enterSupportSession(data.token, supportUser);
    setUser(supportUser);
    router.push("/company/dashboard");
  }

  async function exitSupportView() {
    const support = user?.support;
    const staff = restoreStaffSession();
    if (!staff) {
      // Nothing to go back to (storage cleared): sign in again.
      logout();
      return;
    }
    setUser(staff);
    router.push(support ? `/platform/companies/${support.companyId}` : "/platform/dashboard");
    if (support) {
      // Recorded with the staff member's own sign-in, so it works even
      // after the support token has run out.
      apiRequest(`/api/support/sessions/${support.sessionId}/end`, { method: "POST", successMessage: false }).catch(() => {});
    }
  }

  function persistSession(data: LoginResponse) {
    localStorage.removeItem(STAFF_SESSION_KEY); // a fresh sign-in is never a support view
    localStorage.setItem("accessToken", data.accessToken);
    localStorage.setItem("refreshToken", data.refreshToken);
    localStorage.setItem("user", JSON.stringify(data.user));
    storeMemberships(data.memberships ?? []);
    setUser(data.user);
    setMemberships(data.memberships ?? []);
    setSignedOut(false);
  }

  async function refreshMemberships(): Promise<Membership[]> {
    const data = await apiRequest<{ memberships: Membership[] }>("/api/auth/memberships", { notifyErrors: false });
    storeMemberships(data.memberships);
    setMemberships(data.memberships);
    return data.memberships;
  }

  async function switchFleet(companyId: string) {
    const data = await apiRequest<LoginResponse>("/api/auth/switch-fleet", {
      method: "POST",
      body: JSON.stringify({ companyId, refreshToken: localStorage.getItem("refreshToken") }),
    });
    persistSession(data);
    notify({
      kind: "success",
      title: `Now in ${data.user.companyName ?? "your other fleet"}`,
      message: `You're working as ${roleLabel(data.user.role, data.user.adminAccess)}.`,
    });
    router.push(redirectPathForRole(data.user.role));
  }

  async function backToStaffArea() {
    const data = await apiRequest<LoginResponse>("/api/auth/switch-fleet", {
      method: "POST",
      body: JSON.stringify({ staffArea: true, refreshToken: localStorage.getItem("refreshToken") }),
    });
    persistSession(data);
    router.push(redirectPathForRole(data.user.role));
  }

  async function createFleet(payload: { companyName: string; industry?: string }): Promise<NewFleetResult> {
    const data = await apiRequest<Partial<LoginResponse> & Omit<NewFleetResult, "switched">>("/api/auth/fleets", {
      method: "POST",
      body: JSON.stringify(payload),
      notifyErrors: false,
      successMessage: false,
    });
    if (data.accessToken && data.refreshToken && data.user) {
      persistSession(data as LoginResponse);
      try {
        localStorage.removeItem(PENDING_FLEET_KEY);
      } catch {}
      return { company: data.company, approval: data.approval, supportEmail: data.supportEmail, switched: true };
    }
    // waiting for approval: the fleet switcher switches in once it's approved
    try {
      localStorage.setItem(PENDING_FLEET_KEY, data.company._id);
    } catch {}
    refreshMemberships().catch(() => {});
    return { company: data.company, approval: data.approval, supportEmail: data.supportEmail, switched: false };
  }

  async function login(email: string, password: string): Promise<User> {
    const data = await apiRequest<LoginResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password, platform: "web" }),
      // Wrong password, pending or suspended company: the sign-in page
      // shows these itself (a status screen for the company states).
      notifyErrors: false,
    });
    persistSession(data);
    return data.user;
  }

  async function completeFigbloomSignIn(back: FigbloomReturn): Promise<User> {
    const data = await apiRequest<LoginResponse>("/api/auth/cognito/exchange", {
      method: "POST",
      body: JSON.stringify({ pool: back.pool, code: back.code, codeVerifier: back.codeVerifier, redirectUri: back.redirectUri }),
      notifyErrors: false,
    });
    persistSession(data);
    // signed in: sign-in without a click may start again next time (after a sign-out, say)
    clearFlag(AUTO_TRIED_COOKIE);
    return data.user;
  }

  async function completeFigbloomSwitch(back: FigbloomReturn): Promise<SwitchResult> {
    const kept = (sameAccount = false): SwitchResult => {
      clearFlag(AUTO_TRIED_COOKIE);
      if (sameAccount) setFlag(SWITCH_PAUSE_COOKIE, SAME_ACCOUNT_PAUSE_SECONDS);
      return { outcome: "kept", sameAccount };
    };
    const oldToken = localStorage.getItem("accessToken");
    const oldRefresh = localStorage.getItem("refreshToken");
    const current: User | null = JSON.parse(localStorage.getItem("user") || "null");
    // A plain request, not apiRequest: whatever happens, this session must not be ended or refreshed here. The API
    // sees which session this is (Authorization) and refuses the same person, an unknown account, or one that can't
    // get in (409); nothing is created or linked.
    let data: LoginResponse;
    try {
      const res = await fetch(`${API_URL}/api/auth/cognito/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(oldToken ? { Authorization: `Bearer ${oldToken}` } : {}) },
        body: JSON.stringify({
          pool: back.pool,
          code: back.code,
          codeVerifier: back.codeVerifier,
          redirectUri: back.redirectUri,
          switch: { mode: back.attempt.switchTo, company: back.attempt.company, companyId: back.attempt.companyId },
        }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.accessToken) return kept(res.status === 409 && body?.reason === "same_account");
      data = body as LoginResponse;
    } catch {
      return kept();
    }
    if (current && data.user.id === current.id) {
      // the same person after all (their old token had run out): the new tokens are dropped, the session stays
      fetch(`${API_URL}/api/auth/logout`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refreshToken: data.refreshToken }) }).catch(() => {});
      return kept(true);
    }
    // the new session first; only then the old one ends (Fleet's own only: never the portal's or Figbloom's), and a
    // failure there never costs the new session
    persistSession(data);
    clearFlag(AUTO_TRIED_COOKIE);
    if (oldRefresh) {
      try {
        await fetch(`${API_URL}/api/auth/logout`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refreshToken: oldRefresh }) });
      } catch {
        // the old refresh token simply runs out
      }
    }
    // a bar switch whose new account isn't in the page's company lands in its own company instead
    const samePlace = back.attempt.switchTo === "link" || (!!back.attempt.companyId && data.user.companyId === back.attempt.companyId);
    return { outcome: "switched", user: data.user, land: samePlace ? back.next : null };
  }

  // A company that needs platform approval first comes back "pending": no
  // session is kept (every request would be refused until it's approved),
  // and the caller shows the "awaiting approval" message instead.
  async function register(payload: RegisterPayload): Promise<RegisterResult> {
    const data = await apiRequest<
      LoginResponse & { company?: { status?: string }; approval?: RegisterResult["approval"]; supportEmail?: string }
    >("/api/auth/register-company", {
      method: "POST",
      body: JSON.stringify(payload),
      // The form shows what's wrong next to the field instead.
      notifyErrors: false,
      successMessage: false,
    });
    const approval = data.approval ?? (data.company?.status === "pending" ? "console" : "auto");
    if (data.company?.status === "pending") {
      return { user: data.user, pending: true, approval, supportEmail: data.supportEmail, session: data };
    }
    persistSession(data);
    return { user: data.user, pending: false, approval, supportEmail: data.supportEmail };
  }

  function logout(options?: { returnTo?: string }) {
    // Figbloom staff, in their own area or in a support view: never the portal's sign-out (below)
    const supportView = !!localStorage.getItem(STAFF_SESSION_KEY) || !!user?.support;
    const figbloomStaff = !!user?.isPlatformAdmin || user?.role === "PLATFORM_ADMIN";
    // Signing out of a support view signs the staff member out too.
    if (localStorage.getItem(STAFF_SESSION_KEY)) {
      const sessionId = user?.support?.sessionId;
      restoreStaffSession();
      if (sessionId) apiRequest(`/api/support/sessions/${sessionId}/end`, { method: "POST", successMessage: false }).catch(() => {});
    }
    // A session from Figbloom sign-in also ends Figbloom's own (Cognito's
    // cookie), unless this is a timeout: then signing in again is one click.
    const pool: FigbloomPool | null = options?.returnTo ? null : sessionPool(localStorage.getItem("accessToken"));
    // With the Figbloom bar on, every sign-out a person asks for ends with the
    // portal's sign-out (it ends the portal's session and Figbloom's), whatever
    // the session was: Figbloom, Fleet's own password, or none of Figbloom's.
    // Figbloom staff keep their own sign-out (the staff pool's, or Fleet's):
    // in their area, in a support view, or signed in through the staff pool.
    // The portal never had their session, and their staff sign-in must end.
    const settings = cachedFigbloomSettings();
    const viaPortal = portalSignOutWanted({ timeout: !!options?.returnTo, bar: !!settings?.bar, pool, supportView, figbloomStaff });
    const refreshToken = localStorage.getItem("refreshToken");
    if (refreshToken) {
      // Best-effort — revoke the refresh token server-side so it can't be
      // replayed later. Sign-out proceeds locally either way.
      apiRequest("/api/auth/logout", {
        method: "POST",
        body: JSON.stringify({ refreshToken }),
        keepalive: true, // still sent when the page goes to Figbloom's sign-out
      }).catch(() => {});
    }
    localStorage.removeItem("accessToken");
    localStorage.removeItem("refreshToken");
    localStorage.removeItem("user");
    localStorage.removeItem(MEMBERSHIPS_KEY);
    localStorage.removeItem(PENDING_FLEET_KEY);
    setUser(null);
    setMemberships([]);
    setSignedOut(true);
    clearFlag(AUTO_TRIED_COOKIE);
    if (viaPortal && settings) {
      window.location.assign(portalSignOutUrl(settings.portalUrl, window.location.origin));
      return;
    }
    const figbloomLogout = pool ? figbloomLogoutUrl(pool) : null;
    if (figbloomLogout) {
      window.location.assign(figbloomLogout); // back to /login from there
      return;
    }
    const next = options?.returnTo && isSafeReturnPath(options.returnTo) ? `?next=${encodeURIComponent(options.returnTo)}` : "";
    router.push(`/login${next}`);
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        memberships,
        refreshMemberships,
        switchFleet,
        backToStaffArea,
        createFleet,
        login,
        completeFigbloomSignIn,
        completeFigbloomSwitch,
        register,
        adoptSession: persistSession,
        logout,
        signedOut,
        startSupportView,
        exitSupportView,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextType {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}