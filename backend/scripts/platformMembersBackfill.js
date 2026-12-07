// One-off: reports everyone already in Fleet's companies to the Figbloom
// platform, for the ERP portal (lib/platform/membersBackfill.js). A dry run
// unless --apply:
//   node scripts/platformMembersBackfill.js                      lists what it would send
//   node scripts/platformMembersBackfill.js --apply              sends it
//   node scripts/platformMembersBackfill.js --company <id|slug>  one company only
// On the AWS server: docker exec app-app-1 node scripts/platformMembersBackfill.js [--apply]
// Needs DATABASE_URL and, with --apply, the PLATFORM_* settings and PLATFORM_MEMBERS=on (so changes made after the
// backfill are reported too). Run scripts/platformBackfill.js first: a company not on the platform is listed, not sent.
import "dotenv/config";
import prisma from "../lib/prisma.js";
import { sharedPlatformClient } from "../lib/platform/client.js";
import { platformMembersEnabled } from "../lib/platform/settings.js";
import { backfillMembers, findCompany } from "../lib/platform/membersBackfill.js";

async function run() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const at = args.indexOf("--company");
  let companyId = null;
  if (at >= 0) {
    companyId = await findCompany(prisma, args[at + 1]);
    if (!companyId) {
      console.error(`No company with the id or slug "${args[at + 1] ?? ""}".`);
      process.exitCode = 1;
      return;
    }
  }
  const client = sharedPlatformClient();
  if (apply && !client) {
    console.error("Set PLATFORM_API_URL, PLATFORM_TOKEN_URL, PLATFORM_CLIENT_ID and PLATFORM_CLIENT_SECRET first.");
    process.exitCode = 1;
    return;
  }
  if (apply && !platformMembersEnabled()) {
    console.error("Set PLATFORM_MEMBERS=on (and restart) first, so changes made after the backfill are reported too.");
    process.exitCode = 1;
    return;
  }
  const report = await backfillMembers(prisma, client, { apply, companyId });
  console.log(
    apply
      ? `Reported ${report.sent} person(s) in ${report.companies} company(ies); ${report.errors.length} error(s), ${report.notFound} unknown to the platform.`
      : `Dry run: ${report.wouldSend} person(s) in ${report.companies} company(ies) would be reported. Run again with --apply to send them.`
  );
  console.log(`${report.notLinked.length} company(ies) not on the platform yet; ${report.notOnFigbloom} person(s) without a Figbloom account; ${report.setUpByPlatform} company(ies) set up by the platform.`);
  if (report.errors.length) process.exitCode = 1;
}

run()
  .catch((err) => {
    console.error(err?.message || err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
