// The Figbloom platform's routes into Fleet (FLEET_PLATFORM_CONTRACT.md
// section 2): the signed decision webhook, and the console's company
// summaries.
import prisma from "../lib/prisma.js";
import { makeDecisionWebhookHandler } from "../lib/platform/decisionWebhook.js";
import { applyPlatformDecision } from "../lib/platform/decisions.js";
import { companySummaries } from "../lib/platform/summaries.js";
import { makeEventWebhookHandler } from "../lib/platform/eventWebhook.js";
import { applyEmployeeLeft, applyLeaveEvent } from "../lib/platform/hrEvents.js";
import { setUpFromPlatform, sendOwedAddedEmails } from "../lib/platform/moduleEnabled.js";
import { applyMemberChanged } from "../lib/platform/memberChanged.js";
import { enqueueMemberSync } from "../lib/platform/members.js";
import { enqueueStaffSync } from "../lib/platform/staffEvents.js";

export const receiveDecision = makeDecisionWebhookHandler({ db: prisma, applyDecision: applyPlatformDecision });

// Figbloom HR's events through the platform relay (FLEET_HR_CONTRACT.md section 3), and platform.module.enabled
// (ERP PORTAL_CONTRACT.md 11.3) and platform.member.changed (11.1), both behind PLATFORM_EVENTS.
// After a company Owner or Admin's rights change: report them again (PLATFORM_MEMBERS), sync them to HR, and send a
// "You've been added" email owed to someone who just joined.
const afterMemberChange = async (userId, companyId) => {
  await enqueueMemberSync(prisma, userId, companyId);
  await enqueueStaffSync(prisma, userId, companyId);
  await sendOwedAddedEmails(prisma, companyId);
};
export const receiveEvent = makeEventWebhookHandler({
  db: prisma,
  applyEmployeeLeft,
  applyLeaveEvent,
  setUpFromPlatform,
  applyMemberChanged: (delivery, e, deps) => applyMemberChanged(delivery, e, { ...deps, afterChange: afterMemberChange }),
});

export async function listCompanySummaries(req, res) {
  try {
    const companies = await companySummaries(prisma);
    return res.json({ companies, generatedAt: new Date().toISOString() });
  } catch (err) {
    console.error("[platform] company summaries failed:", err);
    return res.status(500).json({ error: "Failed to build company summaries" });
  }
}

export async function getCompanySummary(req, res) {
  try {
    const [company] = await companySummaries(prisma, { id: req.params.id });
    if (!company) return res.status(404).json({ error: "Company not found", code: "not_found" });
    return res.json({ company, generatedAt: new Date().toISOString() });
  } catch (err) {
    console.error("[platform] company summary failed:", err);
    return res.status(500).json({ error: "Failed to build the company summary" });
  }
}
