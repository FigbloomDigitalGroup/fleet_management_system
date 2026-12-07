// The one-off member backfill (scripts/platformMembersBackfill.js): reports
// everyone already in Fleet's companies to the platform (ERP PORTAL_CONTRACT.md
// 4.2), as lib/platform/members.js does for each change. A dry run (the
// default) only lists what it would send. Safe to run again: the platform's
// route is an upsert.
//
// It also lists what it can't send: companies not on the platform yet (run
// scripts/platformBackfill.js first) and people with no Figbloom account yet
// (scripts/cognitoBackfill.js, or their first Figbloom sign-in).
import { PlatformError } from "./client.js";
import { memberReport } from "./members.js";

const PAGE = 200;

// "<id>" or "<slug>" -> the company's id, or null
export async function findCompany(db, idOrSlug) {
  const value = String(idOrSlug ?? "").trim();
  if (!value) return null;
  const company = (await db.company.findUnique({ where: { id: value }, select: { id: true } })) ?? (await db.company.findUnique({ where: { slug: value }, select: { id: true } }));
  return company?.id ?? null;
}

export async function backfillMembers(db, client, { apply = false, companyId = null, log = console.log } = {}) {
  const report = { apply, companies: 0, notLinked: [], setUpByPlatform: 0, sent: 0, wouldSend: 0, notOnFigbloom: 0, notFound: 0, errors: [] };
  let cursor;
  for (;;) {
    const page = companyId
      ? await db.company.findMany({ where: { id: companyId }, select: { id: true, name: true } })
      : await db.company.findMany({ select: { id: true, name: true }, orderBy: { id: "asc" }, take: PAGE, ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}) });
    for (const company of page) {
      report.companies++;
      const link = await db.platformLink.findUnique({ where: { kind_localId: { kind: "tenant", localId: company.id } } });
      if (!link?.platformId) {
        report.notLinked.push({ id: company.id, name: company.name });
        log(`not on the platform yet: ${company.name} (${company.id})`);
        continue;
      }
      if (await db.platformLink.findUnique({ where: { kind_localId: { kind: "platform_setup", localId: company.id } } })) report.setUpByPlatform++;
      const members = await db.membership.findMany({
        where: { companyId: company.id },
        select: { role: true, adminAccess: true, status: true, user: { select: { id: true, email: true, identitySub: true, status: true } } },
        orderBy: { createdAt: "asc" },
      });
      for (const m of members) {
        const report1 = memberReport({ identitySub: m.user.identitySub, userStatus: m.user.status, membership: m });
        if (!report1) {
          report.notOnFigbloom++;
          log(`no Figbloom account yet: ${m.user.email} in ${company.name}`);
          continue;
        }
        if (!apply) {
          report.wouldSend++;
          log(`would report ${m.user.email} in ${company.name}: ${report1.status}${report1.is_admin ? ", admin" : ""}`);
          continue;
        }
        try {
          await client.putMember(company.id, report1);
          report.sent++;
        } catch (err) {
          if (err instanceof PlatformError && err.status === 404) {
            report.notFound++;
            log(`the platform doesn't know ${company.name} (${company.id}) or ${m.user.email}'s account: skipped`);
            continue;
          }
          report.errors.push({ companyId: company.id, userId: m.user.id, error: err?.message || String(err) });
          log(`could not report ${m.user.email} in ${company.name}: ${err?.message || err}`);
        }
      }
    }
    if (companyId || page.length < PAGE) break;
    cursor = page[page.length - 1].id;
  }
  return report;
}
