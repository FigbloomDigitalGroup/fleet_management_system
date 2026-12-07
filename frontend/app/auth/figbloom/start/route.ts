import { startAnswer } from "../../../lib/figbloomPortal";

export const dynamic = "force-dynamic";

/**
 * Starts Figbloom sign-in by itself (lib/figbloomPortal.ts): `auto=1` for someone who arrived from Figbloom without a
 * Fleet session, with `switch=any` (the Figbloom bar) or `switch=link&company=<platform company id>` (a
 * ?figbloom_company= page) for an account switch. The browser then goes on to /auth/figbloom/go, which makes the
 * state and PKCE verifier (kept in this tab, as for the "Sign in with Figbloom" button) and asks Figbloom with
 * prompt=none.
 *
 * - A look-ahead request (Sec-Purpose: prefetch or prerender, from the Figbloom bar) is answered 425, never a 2xx (the
 *   browser would keep a 2xx as the page, and the click would do nothing), and sets no cookie, so the real click a
 *   moment later still signs in by itself.
 * - Within 5 minutes of an automatic try (AUTO_TRIED_COOKIE), another one goes quietly to /login instead: never a loop.
 * - Every switch sets its own 5-minute pause (SWITCH_PAUSE_COOKIE), and while it is there a switch goes straight back
 *   to the page.
 * The answers are relative redirects (303), so this works the same behind the load balancer as locally.
 */
export async function GET(request: Request) {
  return startAnswer(request, process.env.NEXT_PUBLIC_FIGBLOOM_SIGN_IN === "on");
}
