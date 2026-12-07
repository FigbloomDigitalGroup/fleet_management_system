"use client";

import { Suspense, useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import CenteredCard from "../../../components/CenteredCard";
import { startFigbloomSignIn } from "../../../lib/figbloomSignIn";
import { loadFigbloomSettings, quietLoginPath, safeNext, whenShown } from "../../../lib/figbloomPortal";

// The second step of a sign-in started by itself (/auth/figbloom/start, which
// answered look-ahead requests and set the pauses): this tab's state and PKCE
// verifier, then Figbloom's sign-in with prompt=none. Nothing happens while
// the browser only prerenders the page. With automatic sign-in switched off
// meanwhile, the person goes quietly to /login instead.
function Go() {
  const query = useSearchParams();
  const router = useRouter();
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const next = safeNext(query.get("next"));
    const auto = query.get("auto") === "1";
    const mode = query.get("switch");
    const switchTo = mode === "any" || mode === "link" ? mode : undefined;
    whenShown(() => {
      void (async () => {
        const settings = await loadFigbloomSettings();
        if (auto && !settings.autoSignIn) {
          router.replace(switchTo ? (next ?? "/dashboard") : quietLoginPath(next));
          return;
        }
        let companyId: string | null = null;
        try {
          companyId = JSON.parse(localStorage.getItem("user") || "null")?.companyId ?? null;
        } catch {
          companyId = null;
        }
        await startFigbloomSignIn("customers", next, { auto, switchTo, company: query.get("company"), companyId });
      })().catch(() => router.replace(switchTo ? (next ?? "/dashboard") : quietLoginPath(next)));
    });
  }, [query, router]);

  return (
    <CenteredCard title="Signing you in…">
      <p className="text-sm text-gray-500">One moment.</p>
    </CenteredCard>
  );
}

export default function FigbloomGoPage() {
  return (
    <Suspense fallback={null}>
      <Go />
    </Suspense>
  );
}
