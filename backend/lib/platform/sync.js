// The every-minute job (Index.js): sends the platform outbox. Does nothing
// (and says so once) until the PLATFORM_* settings are set; the queue simply
// waits. Runs never overlap in this process, and rows are leased in the
// database, so a second server would take other rows or none.
import prisma from "../prisma.js";
import { sharedPlatformClient } from "./client.js";
import { processQueue } from "./outbox.js";
import { prismaQueue, loadCompanyForSync, recordPlatformLink } from "./store.js";
import { applyPlatformDecision } from "./decisions.js";
import { platformDecisionsEnabled } from "./settings.js";
import { sendStaffRow, loadPersonForSync, prismaStaffLinks } from "./staffEvents.js";
import { sendMemberRow, loadMemberForSync, companyLinkState, enqueueCompanyMembers } from "./members.js";
import { sendAddedEmailRow } from "./moduleEnabled.js";

let running = false;
let warned = false;

export async function runPlatformSync({ db = prisma, client = sharedPlatformClient(), limit = 50 } = {}) {
  if (!client) {
    if (!warned) console.log("[platform] PLATFORM_API_URL, PLATFORM_TOKEN_URL, PLATFORM_CLIENT_ID or PLATFORM_CLIENT_SECRET not set; companies wait in the queue");
    warned = true;
    return null;
  }
  if (running) return null;
  running = true;
  try {
    return await processQueue({
      queue: prismaQueue(db),
      client,
      loadCompany: (id) => loadCompanyForSync(db, id),
      recordLink: (kind, localId, platformId) => recordPlatformLink(db, kind, localId, platformId),
      decisionsEnabled: platformDecisionsEnabled(),
      // the platform's answer is its decision: applied the same way as a webhook
      adoptStatus: async (company, answer) =>
        (await applyPlatformDecision(db, { companyId: company.id, status: answer.status, source: "registration" })).outcome,
      // fleet.staff.* for Figbloom HR (queued only while HR_INTEGRATION_ENABLED is on)
      sendStaff: (row) => sendStaffRow(row, { client, loadPerson: (userId, companyId) => loadPersonForSync(db, userId, companyId), links: prismaStaffLinks(db) }),
      // PUT .../members for the ERP portal (queued only while PLATFORM_MEMBERS is on)
      sendMember: (row) =>
        sendMemberRow(row, {
          client,
          loadMember: (userId, companyId) => loadMemberForSync(db, userId, companyId),
          companyLink: (companyId) => companyLinkState(db, companyId),
        }),
      // "You've been added" emails owed by set-up from the platform
      sendAddedEmail: (row) => sendAddedEmailRow(db, row),
      // the first time a company is linked, its people are queued (before the link is written)
      beforeTenantLink: async (companyId) => {
        const link = await db.platformLink.findUnique({ where: { kind_localId: { kind: "tenant", localId: companyId } } });
        if (!link?.platformId) await enqueueCompanyMembers(db, companyId);
      },
      limit,
    });
  } finally {
    running = false;
  }
}
