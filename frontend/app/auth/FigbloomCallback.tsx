"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "../context/AuthContext";
import { ApiError } from "../lib/api";
import { FigbloomPool, readFigbloomReturn, startFigbloomSignIn } from "../lib/figbloomSignIn";
import { landAfterSignIn } from "../lib/signInLanding";
import { isQuietError, loggableError, quietLoginPath, safeNext } from "../lib/figbloomPortal";
import { notify } from "../lib/notify";
import CenteredCard from "../components/CenteredCard";
import AccountStatus, { AccountStatusInfo, isAccountStatusCode } from "../components/AccountStatus";

const BUTTON = "w-full rounded bg-orange-500 py-2.5 text-sm font-medium text-white hover:bg-orange-600 disabled:opacity-60";

// Figbloom's sign-in page sends the browser back here with a code
// (lib/figbloomSignIn.ts); the API swaps it for Fleet's session, and the
// person lands where Fleet's own sign-in would have taken them.
//
// A sign-in started by itself (lib/figbloomPortal.ts) is different in two ways:
// - automatic (prompt=none): Figbloom's login_required, interaction_required
//   and consent_required go quietly to /login with the page kept; any other
//   error is logged (its code only) and shown as before.
// - an account switch: whatever goes wrong, the session Fleet has is kept and
//   the person goes back to the page; never an error page or /login.
export default function FigbloomCallback({ pool }: { pool: FigbloomPool }) {
  const query = useSearchParams();
  const router = useRouter();
  const { completeFigbloomSignIn, completeFigbloomSwitch } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<AccountStatusInfo | null>(null);
  const [retrying, setRetrying] = useState(false);
  // the code is single use: never sent twice (React runs effects twice in development)
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const back = readFigbloomReturn(pool, new URLSearchParams(query.toString()));
    const { attempt } = back;
    if (attempt.switchTo) {
      // never an error page or /login from a switch: the session is kept unless a new account that can get in came back
      if ("error" in back) {
        if (back.cognitoError && !isQuietError(back.cognitoError)) console.warn(`[figbloom sign-in] an account switch came back with error=${loggableError(back.cognitoError)}`);
        router.replace(safeNext(back.next) ?? "/dashboard");
        return;
      }
      completeFigbloomSwitch(back)
        .then((result) => {
          if (result.outcome === "kept") {
            router.replace(safeNext(back.next) ?? "/dashboard");
            return;
          }
          notify({ kind: "info", title: "Switched to your Figbloom account", message: `Fleet is now signed in as ${result.user.email}, the account Figbloom is signed in as.` });
          router.replace(landAfterSignIn(result.user, result.land));
        })
        .catch(() => router.replace(safeNext(back.next) ?? "/dashboard"));
      return;
    }
    if ("error" in back && attempt.auto && back.cognitoError) {
      if (isQuietError(back.cognitoError)) {
        router.replace(quietLoginPath(back.next));
        return;
      }
      console.warn(`[figbloom sign-in] an automatic sign-in came back with error=${loggableError(back.cognitoError)}`);
    }
    const signIn = "error" in back ? Promise.reject(new Error(back.error)) : completeFigbloomSignIn(back);
    signIn
      .then((user) => router.replace(landAfterSignIn(user, "error" in back ? null : back.next)))
      .catch((err) => {
        const e = err as ApiError;
        const code = e.data?.code;
        if (isAccountStatusCode(code)) {
          setStatus({
            code,
            companyName: e.data?.companyName as string | undefined,
            registeredAt: e.data?.registeredAt as string | undefined,
            approval: e.data?.approval as AccountStatusInfo["approval"],
            supportEmail: e.data?.supportEmail as string | undefined,
          });
        } else {
          setError(e.message || "We couldn't sign you in. Please try again.");
        }
      });
  }, [pool, query, completeFigbloomSignIn, completeFigbloomSwitch, router]);

  function again() {
    setRetrying(true);
    startFigbloomSignIn(pool).catch((err) => {
      setError(err instanceof Error ? err.message : "Please try again.");
      setRetrying(false);
    });
  }

  if (status) {
    return (
      <div className="min-h-screen flex items-center justify-center p-8">
        <AccountStatus info={status} email="" retrying={retrying} onRetry={again} onBack={() => router.push("/login")} />
      </div>
    );
  }

  if (error) {
    return (
      <CenteredCard title="Sign-in didn't finish">
        <p role="alert" className="text-sm text-gray-700">
          {error}
        </p>
        <button type="button" onClick={again} disabled={retrying} className={`${BUTTON} mt-5`}>
          {retrying ? "Opening Figbloom sign-in…" : "Try again"}
        </button>
        <Link href="/login" className="mt-3 block rounded border border-gray-300 py-2 text-center text-sm font-medium text-gray-700 hover:bg-gray-50">
          Back to sign in
        </Link>
      </CenteredCard>
    );
  }

  return (
    <CenteredCard title="Signing you in…">
      <p className="text-sm text-gray-500">One moment.</p>
    </CenteredCard>
  );
}
