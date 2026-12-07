import Link from "next/link";
import CenteredCard from "../components/CenteredCard";

// Where Figbloom's portal sends the browser back after a sign-out that went through it (the Figbloom bar on:
// lib/figbloomPortal.ts portalSignOutUrl). Fleet's session, the portal's and Figbloom's have all ended. A plain page:
// nothing starts by itself here.
export default function SignedOutPage() {
  return (
    <CenteredCard title="You're signed out">
      <p className="text-sm text-gray-700">You&apos;re signed out of Figbloom Fleet and your Figbloom account.</p>
      <Link
        href="/login"
        className="mt-5 block rounded bg-orange-500 py-2.5 text-center text-sm font-medium text-white hover:bg-orange-600"
      >
        Sign in again
      </Link>
    </CenteredCard>
  );
}
