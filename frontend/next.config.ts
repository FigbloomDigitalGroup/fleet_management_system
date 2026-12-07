import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Lets Figbloom's ERP portal and bar (another *.figbloom.org site) prerender a Fleet page before the click
  // (ERP PORTAL_CONTRACT.md 5.3). Fleet's pages do nothing until shown (app/lib/figbloomPortal.ts whenShown).
  async headers() {
    return [{ source: "/:path*", headers: [{ key: "Supports-Loading-Mode", value: "credentialed-prerender" }] }];
  },
};

export default nextConfig;
