import { test } from "node:test";
import assert from "node:assert/strict";
import { memberReport, sendMemberRow, RetryLater, enqueueMemberSync, memberKey, waitSeconds, recordTenantLink, loadMemberForSync } from "../lib/platform/members.js";
import { checkTenantLinkIndex } from "../lib/platform/store.js";
import { processQueue } from "../lib/platform/outbox.js";
import { PlatformError } from "../lib/platform/client.js";
import { parseModuleEnabled, setUpFromPlatform, adminsInOrder, EventRejectedError, orRejected } from "../lib/platform/moduleEnabled.js";
import { makeEventWebhookHandler } from "../lib/platform/eventWebhook.js";
import { signFigbloomWebhook } from "../lib/platform/signature.js";
import { autoSignInEnabled, companyLinksEnabled, figbloomBarEnabled, platformMembersEnabled, platformEventsEnabled, portalUrl } from "../lib/platform/settings.js";
import { checkBarSwitch, switchTarget, resolveCompanyLink, readSwitchRequest, safeNext, switchStartPath, figbloomSettings } from "../lib/figbloomPortal.js";

// ERP portal, stage 1: member reports, platform.module.enabled, and the dashboard's portal routes.

const quiet = { error() {}, warn() {}, log() {}, debug() {} };
const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";
const SUB_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SUB_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

// ---- settings

test("everything is off by default; auto sign-in follows COGNITO_SIGN_IN unless switched off", () => {
  assert.equal(platformMembersEnabled({}), false);
  assert.equal(platformEventsEnabled({}), false);
  assert.equal(figbloomBarEnabled({}), false);
  assert.equal(companyLinksEnabled({}), false);
  assert.equal(companyLinksEnabled({ FIGBLOOM_COMPANY_LINKS: "on" }), true);
  assert.equal(companyLinksEnabled({ FIGBLOOM_BAR: "on" }), true);
  assert.deepEqual(figbloomSettings({}), { signIn: false, autoSignIn: false, bar: false, companyLinks: false, portalUrl: "https://erp.figbloom.org" });
  assert.equal(autoSignInEnabled({}), false);
  assert.equal(autoSignInEnabled({ COGNITO_SIGN_IN: "on" }), true);
  assert.equal(autoSignInEnabled({ COGNITO_SIGN_IN: "on", FIGBLOOM_AUTO_SIGN_IN: "off" }), false);
  assert.equal(portalUrl({}), "https://erp.figbloom.org");
  assert.equal(portalUrl({ FIGBLOOM_PORTAL_URL: "http://erp.example.org" }), "https://erp.figbloom.org");
  assert.equal(portalUrl({ FIGBLOOM_PORTAL_URL: "https://erp-staging.figbloom.org/x" }), "https://erp-staging.figbloom.org");
});

// ---- member reports

test("memberReport: only Figbloom accounts; drivers, disabled people and inactive accounts are removed; admin = owner or Fleet-assigned full admin (not companyAdmin)", async () => {
  const p = (membership, extra = {}) => ({ identitySub: SUB_A, userStatus: "active", membership, ...extra });
  assert.equal(memberReport(null), null);
  assert.equal(memberReport(p({ role: "ADMIN", status: "active" }, { identitySub: null })), null);
  assert.deepEqual(memberReport(p({ role: "COMPANY_OWNER", status: "active" })), { sub: SUB_A, status: "active", is_admin: true });
  assert.deepEqual(memberReport(p({ role: "ADMIN", adminAccess: "full", status: "active" })), { sub: SUB_A, status: "active", is_admin: true });
  assert.deepEqual(memberReport(p({ role: "ADMIN", adminAccess: "full", status: "active", companyAdmin: false })), { sub: SUB_A, status: "active", is_admin: true });
  assert.deepEqual(memberReport(p({ role: "ADMIN", adminAccess: "full", status: "active", companyAdmin: true })), { sub: SUB_A, status: "active", is_admin: false });
  assert.deepEqual(memberReport(p({ role: "ADMIN", adminAccess: "viewer", status: "active" })), { sub: SUB_A, status: "active", is_admin: false });
  assert.deepEqual(memberReport(p({ role: "ACCOUNTANT", status: "active" })), { sub: SUB_A, status: "active", is_admin: false });
  assert.equal(memberReport(p({ role: "DRIVER", status: "active" })).status, "removed");
  assert.equal(memberReport(p({ role: "ADMIN", status: "disabled" })).status, "removed");
  assert.equal(memberReport(p({ role: "ADMIN", status: "active" }, { userStatus: "inactive" })).status, "removed");
  assert.deepEqual(memberReport(p(null)), { sub: SUB_A, status: "removed", is_admin: false });

  // loadMemberForSync selects companyAdmin so memberReport sees it
  let selected;
  const loaded = await loadMemberForSync(
    {
      user: { findUnique: async () => ({ identitySub: SUB_A, status: "active" }) },
      membership: {
        findUnique: async ({ select }) => {
          selected = select;
          return { role: "ADMIN", adminAccess: "full", status: "active", companyAdmin: true };
        },
      },
    },
    "u1",
    "c1"
  );
  assert.equal(selected.companyAdmin, true);
  assert.deepEqual(memberReport(loaded), { sub: SUB_A, status: "active", is_admin: false });
});

function memberDeps({ person, link = { linked: true, pending: false }, fail } = {}) {
  const sent = [];
  return {
    sent,
    client: {
      async putMember(companyId, body) {
        if (fail) throw fail;
        sent.push([companyId, body]);
      },
    },
    loadMember: async () => person,
    companyLink: async () => link,
  };
}

test("sendMemberRow: sends the state at send time, waits for a company being registered, drops 404 and unlinked", async () => {
  const row = { localId: memberKey("u1", "c1"), companyId: "c1" };
  const person = { identitySub: SUB_A, userStatus: "active", membership: { role: "ADMIN", adminAccess: "full", status: "active" } };
  const ok = memberDeps({ person });
  assert.deepEqual(await sendMemberRow(row, ok), { sent: true });
  assert.deepEqual(ok.sent, [["c1", { sub: SUB_A, status: "active", is_admin: true }]]);

  await assert.rejects(sendMemberRow(row, memberDeps({ person, link: { linked: false, pending: true } })), (e) => e instanceof RetryLater && e.retryInSeconds === 60);
  assert.equal((await sendMemberRow(row, memberDeps({ person, link: { linked: false, pending: false } }))).skipped, "not_linked");
  assert.equal((await sendMemberRow(row, memberDeps({ person, fail: new PlatformError("no", 404, "tenant_not_found") }))).skipped, "not_found");
  await assert.rejects(sendMemberRow(row, memberDeps({ person, fail: new PlatformError("down", 503, "x") })));
  assert.equal((await sendMemberRow(row, memberDeps({ person: { ...person, identitySub: null } }))).skipped, "not_on_figbloom");
});

test("waiting for a company's link backs off (1, 2, 4 ... minutes, at most 30), and waits the longest once its registration failed", async () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map((w) => waitSeconds(w)), [60, 120, 240, 480, 960, 1800, 1800]);
  assert.equal(waitSeconds(0, true), 1800);
  const person = { identitySub: SUB_A, userStatus: "active", membership: { role: "ADMIN", status: "active" } };
  const row = (waits) => ({ localId: "u1:c1", companyId: "c1", waits });
  await assert.rejects(sendMemberRow(row(3), memberDeps({ person, link: { linked: false, pending: true } })), (e) => e.retryInSeconds === 480);
  await assert.rejects(sendMemberRow(row(0), memberDeps({ person, link: { linked: false, pending: true, failing: true } })), (e) => e.retryInSeconds === 1800);
});

test("enqueueMemberSync does nothing while PLATFORM_MEMBERS is off, and queues one row per membership when on", async () => {
  const calls = [];
  const db = { $executeRaw: async (strings, ...values) => calls.push(values) };
  assert.equal(await enqueueMemberSync(db, "u1", "c1", { env: {} }), false);
  assert.equal(calls.length, 0);
  assert.equal(await enqueueMemberSync(db, "u1", "c1", { env: { PLATFORM_MEMBERS: "on" } }), true);
  assert.equal(calls[0][0], "member");
  assert.equal(calls[0][1], "u1:c1");
  assert.equal(calls[0][2], "c1");
});

function memoryQueue(rows) {
  const state = rows.map((r) => ({ attempts: 0, version: 1, doneAt: null, retryIn: null, ...r }));
  return {
    state,
    async claim(limit) {
      const due = state.filter((r) => !r.doneAt && r.retryIn === null).slice(0, limit);
      for (const r of due) r.attempts++;
      return due.map((r) => ({ ...r }));
    },
    async done(id, version) {
      const r = state.find((x) => x.id === id);
      if (r.version !== version) return false;
      r.doneAt = new Date();
      return true;
    },
    async failed(id, error, retryInSeconds) {
      const r = state.find((x) => x.id === id);
      r.retryIn = retryInSeconds;
      r.lastError = error;
    },
    async wait(id, reason, retryInSeconds) {
      const r = state.find((x) => x.id === id);
      r.retryIn = retryInSeconds;
      r.attempts--;
      r.waits = (r.waits ?? 0) + 1;
    },
  };
}

test("the outbox: member rows, a wait that isn't a failure, a version bumped during the send, platform-made companies never registered, people queued before the first link", async () => {
  const queue = memoryQueue([
    { id: 1, kind: "member", localId: "u1:c1" },
    { id: 2, kind: "member", localId: "u2:c1" },
    { id: 3, kind: "company", localId: "pm" },
    { id: 4, kind: "company", localId: "c2" },
    { id: 5, kind: "added_email", localId: "u1:c1" },
  ]);
  const order = [];
  const client = {
    async putOrganization(id) {
      order.push(["org", id]);
      return { organization_id: `o-${id}` };
    },
    async putTenant(id) {
      order.push(["tenant", id]);
      return { tenant_id: `t-${id}` };
    },
  };
  const report = await processQueue({
    queue,
    client,
    log: quiet,
    loadCompany: async (id) => ({ id, name: id, slug: id, status: "active", createdAt: new Date(), ownerEmail: null, platformMade: id === "pm" }),
    recordLink: async (kind, id) => order.push(["link", kind, id]),
    sendMember: async (row) => {
      if (row.id === 2) throw new RetryLater("waiting", 60);
      // a change while this send is on its way
      queue.state.find((r) => r.id === 1).version = 2;
      return { sent: true };
    },
    sendAddedEmail: async () => ({ sent: true }),
    recordTenantLink: async (id, platformId) => order.push(["tenant link and people", id, platformId]),
  });
  assert.equal(queue.state[0].doneAt, null); // sent again with the newer state
  assert.equal(queue.state[1].retryIn, 60);
  assert.equal(queue.state[1].attempts, 0, "a wait is not an attempt");
  assert.equal(queue.state[1].waits, 1);
  assert.equal(report.failed.length, 0);
  assert.equal(report.waiting, 1);
  assert.ok(queue.state[2].doneAt);
  assert.ok(!order.some(([, id]) => id === "pm"), "a platform-made company is never registered");
  assert.deepEqual(order, [["org", "c2"], ["link", "organization", "c2"], ["tenant", "c2"], ["tenant link and people", "c2", "t-c2"]]);
  assert.ok(queue.state[4].doneAt);
});

// ---- platform.module.enabled

const event = (data = {}, extra = {}) => ({
  event: {
    type: "platform.module.enabled",
    id: "ev-1",
    platform_tenant_id: T1,
    tenant_local_id: null,
    data: {
      module: "fleet",
      tenant: { name: "Acme Ltd", slug: "acme" },
      admins: [
        { email: "Second@acme.test", name: "Second", role: "admin" },
        { email: "owner@acme.test", name: "Owner", role: "owner" },
      ],
      source: "portal",
      profile: { legal_name: "Acme Limited", display_name: "Acme" },
      ...data,
    },
    ...extra,
  },
});

test("parseModuleEnabled checks the event; admins are de-duplicated, lower-cased and owners go first", () => {
  const e = parseModuleEnabled(event({ admins: [{ email: "A@x.test", role: "admin" }, { email: "a@x.test" }, { email: "bad" }, { email: "o@x.test", role: "owner" }] }));
  assert.equal(e.tenantId, T1);
  assert.deepEqual(adminsInOrder(e.admins).map((a) => a.email), ["o@x.test", "a@x.test"]);
  assert.throws(() => parseModuleEnabled({ event: { type: "platform.module.enabled", platform_tenant_id: "nope" } }), EventRejectedError);
});

test("orRejected: a lasting 4xx rejects the delivery, a 401/429/5xx is retried", async () => {
  await assert.rejects(orRejected(async () => { throw new PlatformError("x", 409, "local_id_linked_elsewhere"); }), (e) => e instanceof EventRejectedError && e.status === 409);
  await assert.rejects(orRejected(async () => { throw new PlatformError("x", 400, "bad"); }), (e) => e instanceof EventRejectedError && e.status === 422);
  for (const status of [401, 429, 503]) await assert.rejects(orRejected(async () => { throw new PlatformError("x", status, "y"); }), (e) => e instanceof PlatformError);
});

// An in-memory database with just what the set-up uses.
function setUpDb({ companies = [], users = [], memberships = [], links = [] } = {}) {
  let n = 0;
  const id = (p) => `${p}${++n}`;
  const s = { companies: [...companies], users: [...users], memberships: [...memberships], links: [...links], queue: [], deliveries: [], locks: 0 };
  const unique = (msg) => Object.assign(new Error(`Unique constraint failed ${msg}`), { code: "P2002" });
  const pick = (row, select) => (row && select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row ? { ...row } : null);
  const db = {
    s,
    async $transaction(fn) {
      const snap = structuredClone(s);
      try {
        return await fn(db);
      } catch (err) {
        Object.assign(s, snap);
        throw err;
      }
    },
    async $queryRaw() {
      s.locks++;
      return [{ locked: "" }];
    },
    async $executeRaw() {
      return 1;
    },
    platformEventDelivery: {
      findUnique: async ({ where }) => s.deliveries.find((d) => d.deliveryId === where.deliveryId) ?? null,
      create: async ({ data }) => {
        if (s.deliveries.some((d) => d.deliveryId === data.deliveryId)) throw unique("deliveryId");
        s.deliveries.push(data);
      },
    },
    platformLink: {
      findFirst: async ({ where }) => s.links.find((l) => l.kind === where.kind && l.platformId === where.platformId) ?? null,
      findUnique: async ({ where }) => s.links.find((l) => l.kind === where.kind_localId.kind && l.localId === where.kind_localId.localId) ?? null,
      create: async ({ data }) => {
        if (data.kind === "tenant" && s.links.some((l) => l.kind === "tenant" && l.platformId === data.platformId)) throw unique("platformId");
        s.links.push({ ...data });
      },
      deleteMany: async ({ where }) => {
        const kinds = typeof where.kind === "string" ? [where.kind] : where.kind.in;
        s.links = s.links.filter((l) => !(l.localId === where.localId && kinds.includes(l.kind)));
      },
      updateMany: async ({ where, data }) => {
        for (const l of s.links) if (l.localId === where.localId && l.kind === where.kind) Object.assign(l, data);
      },
      upsert: async ({ where, create, update }) => {
        const found = s.links.find((l) => l.kind === where.kind_localId.kind && l.localId === where.kind_localId.localId);
        if (found) Object.assign(found, update);
        else await db.platformLink.create({ data: create });
      },
    },
    company: {
      findUnique: async ({ where, select }) => pick(s.companies.find((c) => c.id === where.id), select),
      delete: async ({ where }) => {
        s.companies = s.companies.filter((c) => c.id !== where.id);
      },
      create: async ({ data }) => {
        const c = { id: id("co"), ...data };
        s.companies.push(c);
        return { id: c.id };
      },
    },
    user: {
      findUnique: async ({ where, select }) => {
        const u = s.users.find((x) => (where.identitySub ? x.identitySub === where.identitySub : where.email ? x.email === where.email : x.id === where.id));
        return pick(u, select);
      },
      create: async ({ data, select }) => {
        const u = { id: id("u"), status: "active", ...data };
        s.users.push(u);
        return pick(u, select);
      },
      update: async ({ where, data }) => Object.assign(s.users.find((u) => u.id === where.id), data),
    },
    membership: {
      findUnique: async ({ where, select }) => {
        const k = where.userId_companyId;
        const m = s.memberships.find((x) => x.userId === k.userId && x.companyId === k.companyId);
        if (!m) return null;
        if (select?.user) {
          const u = s.users.find((x) => x.id === m.userId);
          const c = s.companies.find((x) => x.id === m.companyId);
          return { status: m.status, role: m.role, user: { email: u.email, fullName: u.fullName }, company: { name: c.name } };
        }
        return { ...m };
      },
      findFirst: async ({ where }) => s.memberships.find((m) => m.companyId === where.companyId && (!where.role || m.role === where.role)) ?? null,
      findMany: async ({ where }) => s.memberships.filter((m) => (!where.companyId || m.companyId === where.companyId) && (!where.userId || m.userId === where.userId)),
      create: async ({ data }) => {
        if (s.memberships.some((m) => m.userId === data.userId && m.companyId === data.companyId)) throw unique("membership");
        s.memberships.push({ id: id("m"), ...data });
      },
    },
    platformSyncQueue: {
      upsert: async ({ where, create }) => {
        const k = where.kind_localId;
        if (!s.queue.some((r) => r.kind === k.kind && r.localId === k.localId)) s.queue.push({ id: s.queue.length + 1, version: 1, doneAt: null, lockedUntil: null, ...create });
      },
      findMany: async ({ where }) => s.queue.filter((r) => r.kind === where.kind && r.companyId === where.companyId && !r.doneAt),
      updateMany: async ({ where, data }) => {
        const r = s.queue.find((x) => x.id === where.id);
        if (!r || (where.doneAt === null && r.doneAt)) return { count: 0 };
        Object.assign(r, Object.fromEntries(Object.entries(data).filter(([k]) => k !== "attempts")));
        return { count: 1 };
      },
    },
  };
  return db;
}

function setUpDeps(db, extra = {}) {
  const calls = { links: [], accounts: [], emails: [] };
  const subs = { "owner@acme.test": SUB_A, "second@acme.test": SUB_B };
  return {
    calls,
    deps: {
      db,
      env: {},
      log: quiet,
      client: {
        async linkTenant(tenantId, body) {
          calls.links.push([tenantId, body, calls.emails.length]);
          const fail = Array.isArray(extra.linkFails) ? extra.linkFails.shift() : extra.linkFails;
          if (fail) throw fail;
        },
      },
      findAccount: async (email) => {
        calls.accounts.push(email);
        if (extra.accountFails) throw extra.accountFails;
        return { sub: subs[email] ?? "cccccccc-cccc-4ccc-8ccc-cccccccccccc", created: (extra.createdNow ?? []).includes(email) };
      },
      getSettings: async () => ({ defaultPlan: "trial", trialDays: 14 }),
      uniqueSlug: async () => "acme",
      hashPassword: async () => "hash",
      notify: async (to, details) => calls.emails.push([to, details]),
    },
  };
}

test("set-up makes an active company from the profile, the owner first as owner, the other admin as a full admin, emails each once, links back", async () => {
  const db = setUpDb();
  const { deps, calls } = setUpDeps(db);
  const result = await setUpFromPlatform("d1", parseModuleEnabled(event()), deps);
  assert.equal(result.result, "created");
  const [company] = db.s.companies;
  assert.equal(company.name, "Acme");
  assert.equal(company.status, "active");
  assert.ok(db.s.links.some((l) => l.kind === "tenant" && l.platformId === T1 && l.localId === company.id));
  assert.ok(db.s.links.some((l) => l.kind === "platform_setup" && l.localId === company.id));
  const memberOf = (email) => db.s.memberships.find((m) => m.userId === db.s.users.find((u) => u.email === email).id);
  assert.deepEqual([memberOf("owner@acme.test").role, memberOf("owner@acme.test").companyAdmin], ["COMPANY_OWNER", false]);
  assert.deepEqual([memberOf("second@acme.test").role, memberOf("second@acme.test").companyAdmin], ["ADMIN", true]);
  assert.equal(db.s.users.find((u) => u.email === "owner@acme.test").identitySub, SUB_A);
  assert.equal(calls.emails.length, 2);
  assert.deepEqual(calls.links, [[T1, { local_tenant_id: company.id, local_slug: "acme" }, 0]], "linked back before anyone was emailed");
  assert.ok(db.s.deliveries.some((d) => d.deliveryId === "d1"));

  // the same company again (a repeat with another delivery id): nothing new, nobody emailed again
  const again = await setUpFromPlatform("d2", parseModuleEnabled(event()), deps);
  assert.equal(again.result, "updated");
  assert.equal(db.s.companies.length, 1);
  assert.equal(db.s.memberships.length, 2);
  assert.equal(calls.emails.length, 2);
});

test("set-up on an existing company with an owner marks added company owner/admin as companyAdmin:true, other roles false", async () => {
  const db = setUpDb({
    companies: [{ id: "c1", name: "Existing", slug: "existing" }],
    users: [{ id: "u0", email: "orig@acme.test", identitySub: "00000000-0000-4000-8000-000000000000", fullName: "Orig", status: "active" }],
    memberships: [{ id: "m0", userId: "u0", companyId: "c1", role: "COMPANY_OWNER", status: "active", companyAdmin: false }],
    links: [{ kind: "tenant", localId: "c1", platformId: T1 }],
  });
  const { deps } = setUpDeps(db);
  const ev = event({
    admins: [
      { email: "owner@acme.test", name: "Co Owner", role: "owner" },
      { email: "second@acme.test", name: "Co Admin", role: "admin" },
      { email: "prod@acme.test", name: "Prod Admin", role: "product_admin" },
    ],
  });
  await setUpFromPlatform("d-existing", parseModuleEnabled(ev), deps);
  const memberOf = (email) => db.s.memberships.find((m) => m.userId === db.s.users.find((u) => u.email === email).id);
  assert.deepEqual([memberOf("owner@acme.test").role, memberOf("owner@acme.test").companyAdmin], ["ADMIN", true]);
  assert.deepEqual([memberOf("second@acme.test").role, memberOf("second@acme.test").companyAdmin], ["ADMIN", true]);
  assert.deepEqual([memberOf("prod@acme.test").role, memberOf("prod@acme.test").companyAdmin], ["ADMIN", false]);
});

test("set-up of a company Fleet has: the name is kept, an existing member keeps their role, an email linked to another account is left out, an unproven email is never linked", async () => {
  const db = setUpDb({
    companies: [{ id: "c1", name: "Fleet's own name", slug: "fleets-own" }],
    users: [
      { id: "u1", email: "owner@acme.test", identitySub: null, fullName: "O", status: "active" },
      { id: "u2", email: "second@acme.test", identitySub: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", fullName: "S", status: "active" },
    ],
    memberships: [{ id: "m1", userId: "u1", companyId: "c1", role: "OPERATOR", status: "active" }],
    links: [{ kind: "tenant", localId: "c1", platformId: T1 }],
  });
  const { deps, calls } = setUpDeps(db);
  const result = await setUpFromPlatform("d1", parseModuleEnabled(event()), deps);
  assert.equal(db.s.companies[0].name, "Fleet's own name");
  assert.equal(db.s.memberships.length, 1);
  assert.equal(db.s.memberships[0].role, "OPERATOR");
  // the platform found an existing Figbloom account and can't say its email is verified: never linked by email
  assert.equal(db.s.users[0].identitySub, null);
  assert.deepEqual(result.leftOut, [
    { email: "owner@acme.test", reason: "email_not_proven" },
    { email: "second@acme.test", reason: "email_is_another_figbloom_account" },
  ]);
  assert.equal(calls.emails.length, 0);
});

test("set-up links a Fleet user by email only to a Figbloom account the platform made just now", async () => {
  const db = setUpDb({ users: [{ id: "u1", email: "owner@acme.test", identitySub: null, fullName: "O", status: "active" }] });
  const result = await setUpFromPlatform("d1", parseModuleEnabled(event({ admins: [{ email: "owner@acme.test", role: "owner" }] })), setUpDeps(db, { createdNow: ["owner@acme.test"] }).deps);
  assert.equal(result.result, "created");
  assert.equal(db.s.users[0].identitySub, SUB_A);
  assert.equal(db.s.memberships[0].role, "COMPANY_OWNER");
});

test("a new company whose only admin's email is an unlinked Fleet user and an existing Figbloom account is refused before anything is made", async () => {
  const db = setUpDb({ users: [{ id: "u1", email: "owner@acme.test", identitySub: null, fullName: "O", status: "active" }] });
  await assert.rejects(setUpFromPlatform("d1", parseModuleEnabled(event({ admins: [{ email: "owner@acme.test", role: "owner" }] })), setUpDeps(db).deps), (e) => e.status === 409);
  assert.equal(db.s.companies.length, 0);
  assert.equal(db.s.users[0].identitySub, null);
});

test("the local tenant link is written only after the platform accepts; a timeout, then a lasting refusal, drops the unlinked company", async () => {
  const db = setUpDb();
  const { deps } = setUpDeps(db, { linkFails: [new PlatformError("timed out", 0, "unreachable"), new PlatformError("taken", 409, "local_id_linked_elsewhere")] });
  await assert.rejects(setUpFromPlatform("d1", parseModuleEnabled(event()), deps), PlatformError);
  assert.equal(db.s.companies.length, 1, "made, waiting for the link back");
  assert.ok(!db.s.links.some((l) => l.kind === "tenant"), "no local tenant link before the platform accepts");
  assert.equal(db.s.memberships.length, 0, "nobody added before the link back");
  // the platform's retry (another delivery id) finds that company, and the platform now refuses for good
  await assert.rejects(setUpFromPlatform("d2", parseModuleEnabled(event()), deps), (e) => e instanceof EventRejectedError && e.status === 409);
  assert.equal(db.s.companies.length, 0);
  assert.equal(db.s.links.length, 0);
});

test("a timeout, then success, finishes the company the first try made (no second company)", async () => {
  const db = setUpDb();
  const { deps, calls } = setUpDeps(db, { linkFails: [new PlatformError("timed out", 0, "unreachable")] });
  await assert.rejects(setUpFromPlatform("d1", parseModuleEnabled(event()), deps), PlatformError);
  const result = await setUpFromPlatform("d2", parseModuleEnabled(event()), deps);
  assert.equal(result.result, "created");
  assert.equal(db.s.companies.length, 1);
  assert.ok(db.s.links.some((l) => l.kind === "tenant" && l.platformId === T1 && l.localId === result.companyId));
  assert.equal(db.s.memberships.length, 2);
  assert.equal(calls.emails.length, 2);
});

test("set-up refusals: another platform company's Fleet company, no admins for a new company, a lasting platform refusal; the platform away is retried", async () => {
  const taken = setUpDb({ companies: [{ id: "c1", name: "X", slug: "x" }], links: [{ kind: "tenant", localId: "c1", platformId: T2 }] });
  await assert.rejects(setUpFromPlatform("d", parseModuleEnabled(event({}, { tenant_local_id: "c1" })), setUpDeps(taken).deps), (e) => e.status === 409);

  await assert.rejects(setUpFromPlatform("d", parseModuleEnabled(event({ admins: [] })), setUpDeps(setUpDb()).deps), EventRejectedError);

  const refused = setUpDb();
  await assert.rejects(
    setUpFromPlatform("d", parseModuleEnabled(event()), setUpDeps(refused, { linkFails: new PlatformError("x", 409, "local_id_linked_elsewhere") }).deps),
    (e) => e instanceof EventRejectedError
  );
  assert.equal(refused.s.deliveries.length, 0, "not recorded: nothing was applied for good");
  assert.equal(refused.s.companies.length, 0, "the company made by this delivery is taken back");
  assert.equal(refused.s.links.length, 0, "and its mark");
  assert.equal(refused.s.memberships.length, 0, "nobody was added");

  // a company Fleet had, linked here just now: only that link is taken back
  const had = setUpDb({ companies: [{ id: "c1", name: "X", slug: "x" }] });
  await assert.rejects(
    setUpFromPlatform("d", parseModuleEnabled(event({}, { tenant_local_id: "c1" })), setUpDeps(had, { linkFails: new PlatformError("x", 403, "forbidden") }).deps),
    EventRejectedError
  );
  assert.equal(had.s.companies.length, 1, "a company Fleet had is never deleted");
  assert.equal(had.s.links.length, 0, "and no local link was written");

  const away = setUpDb();
  await assert.rejects(setUpFromPlatform("d", parseModuleEnabled(event()), setUpDeps(away, { accountFails: new PlatformError("down", 503, "x") }).deps), PlatformError);
  assert.equal(away.s.companies.length, 0, "nothing half-made before the accounts are known");
});

test("another product's module is acknowledged and ignored", async () => {
  const db = setUpDb();
  const result = await setUpFromPlatform("d", parseModuleEnabled(event({ module: "crm" })), setUpDeps(db).deps);
  assert.equal(result.result, "ignored");
  assert.equal(db.s.companies.length, 0);
});

// ---- the webhook

function signed(body, { delivery = "del-1", secret = "s3cret", now = Date.now() } = {}) {
  const raw = JSON.stringify(body);
  const { timestamp, signature } = signFigbloomWebhook(secret, raw, now);
  const headers = {
    "x-figbloom-signature": signature,
    "x-figbloom-timestamp": timestamp,
    "x-figbloom-delivery": delivery,
    "x-figbloom-event": "platform.module.enabled",
  };
  return { body: Buffer.from(raw), get: (h) => headers[h.toLowerCase()], set() {} };
}

function response() {
  const res = { statusCode: 200, body: undefined, headers: {} };
  res.status = (c) => ((res.statusCode = c), res);
  res.json = (b) => ((res.body = b), res);
  res.set = (k, v) => ((res.headers[k] = v), res);
  return res;
}

test("the event webhook: 503 while PLATFORM_EVENTS is off, applied once when on, 4xx for an event that can't apply", async () => {
  let runs = 0;
  const db = { platformEventDelivery: { findUnique: async ({ where }) => (where.deliveryId === "seen" ? { deliveryId: "seen" } : null) } };
  const make = (env, setUp) => makeEventWebhookHandler({ db, env: { PLATFORM_WEBHOOK_SECRET: "s3cret", ...env }, log: quiet, setUpFromPlatform: setUp ?? (async () => (runs++, { result: "created", companyId: "c1" })) });

  let res = response();
  await make({})(signed(event()), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers["Retry-After"], "3600");

  res = response();
  await make({ PLATFORM_EVENTS: "on" })(signed(event()), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.outcome, "created");
  assert.equal(runs, 1);

  res = response();
  await make({ PLATFORM_EVENTS: "on" })(signed(event(), { delivery: "seen" }), res);
  assert.equal(res.body.outcome, "duplicate");
  assert.equal(runs, 1);

  res = response();
  await make({ PLATFORM_EVENTS: "on" }, async () => { throw new EventRejectedError("no", 409); })(signed(event()), res);
  assert.equal(res.statusCode, 409);

  res = response();
  await make({ PLATFORM_EVENTS: "on" }, async () => { throw new Error("db down"); })(signed(event()), res);
  assert.equal(res.statusCode, 500);

  res = response();
  const bad = signed(event());
  bad.get = ((get) => (h) => (h.toLowerCase() === "x-figbloom-signature" ? "sha256=00" : get(h)))(bad.get);
  await make({ PLATFORM_EVENTS: "on" })(bad, res);
  assert.equal(res.statusCode, 401);
});

// ---- the dashboard's portal routes (lib/figbloomPortal.js)

function portalDb({ users = [], memberships = [], links = [] } = {}) {
  return {
    user: { findUnique: async ({ where }) => users.find((u) => (where.identitySub ? u.identitySub === where.identitySub : u.id === where.id)) ?? null },
    membership: {
      findMany: async ({ where }) =>
        memberships
          .filter((m) => m.userId === where.userId && m.status === where.status)
          .map((m) => ({ ...m, company: { id: m.companyId, status: m.companyStatus ?? "active", subscriptionPlan: "basic" } })),
    },
    platformLink: { findFirst: async ({ where }) => links.find((l) => l.kind === where.kind && l.platformId === where.platformId) ?? null },
  };
}

const people = {
  users: [
    { id: "ua", identitySub: SUB_A, status: "active", email: "a@x.test" },
    { id: "ub", identitySub: SUB_B, status: "active", email: "b@x.test" },
  ],
  memberships: [
    { userId: "ua", companyId: "c1", role: "COMPANY_OWNER", status: "active" },
    { userId: "ub", companyId: "c2", role: "ADMIN", status: "active" },
  ],
  links: [
    { kind: "tenant", localId: "c1", platformId: T1 },
    { kind: "tenant", localId: "c2", platformId: T2 },
  ],
};

test("the bar's switch: only for this session's own account, and only to an account that can get in", async () => {
  const db = portalDb(people);
  const identity = { id: "ua", via: "customers" };
  const ok = await checkBarSwitch(db, { identity, identitySub: SUB_A, body: { portalSub: SUB_B, productSub: SUB_A, next: "/company/vehicles" } });
  assert.equal(ok.location, "/auth/figbloom/start?auto=1&switch=any&next=%2Fcompany%2Fvehicles");
  assert.equal((await checkBarSwitch(db, { identity, identitySub: SUB_A, body: { portalSub: SUB_B, productSub: SUB_B } })).refused, "not_this_session");
  assert.equal((await checkBarSwitch(db, { identity: { ...identity, via: "staff" }, identitySub: SUB_A, body: { portalSub: SUB_B, productSub: SUB_A } })).refused, "not_this_session");
  const unknown = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  assert.equal((await checkBarSwitch(db, { identity, identitySub: SUB_A, body: { portalSub: unknown, productSub: SUB_A } })).refused, "no_access");
  assert.equal((await checkBarSwitch(db, { identity, identitySub: SUB_A, body: { portalSub: "x", productSub: SUB_A } })).refused, "invalid");
  // a return path is always a path in Fleet
  const offsite = await checkBarSwitch(db, { identity, identitySub: SUB_A, body: { portalSub: SUB_B, productSub: SUB_A, next: "//evil.test" } });
  assert.match(offsite.location, /next=%2F$/);
});

test("the switch at the exchange: never a new account or the same person; a link needs that company", async () => {
  const db = portalDb(people);
  assert.equal((await switchTarget(db, { claims: { sub: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" }, currentUserId: "ua", request: { mode: "any" } })).refused, "unknown_account");
  assert.equal((await switchTarget(db, { claims: { sub: SUB_A }, currentUserId: "ua", request: { mode: "any" } })).refused, "same_account");
  const any = await switchTarget(db, { claims: { sub: SUB_B }, currentUserId: "ua", request: { mode: "any", companyId: "c1" } });
  assert.equal(any.user.id, "ub");
  assert.equal(any.companyId, null, "not the page's company (ub isn't in it): the sign-in picks ub's own");
  assert.equal((await switchTarget(db, { claims: { sub: SUB_B }, currentUserId: "ua", request: { mode: "any", companyId: "c2" } })).companyId, "c2");
  assert.equal((await switchTarget(db, { claims: { sub: SUB_B }, currentUserId: "ua", request: { mode: "link", company: T1 } })).refused, "no_access");
  assert.equal((await switchTarget(db, { claims: { sub: SUB_B }, currentUserId: "ua", request: { mode: "link", company: T2 } })).companyId, "c2");
  assert.equal(readSwitchRequest({ mode: "link" }), null);
  assert.deepEqual(readSwitchRequest({ mode: "link", company: T2 }), { mode: "link", company: T2, companyId: null });
});

test("?figbloom_company=: current, switch to a company the person is in, no access, unknown", async () => {
  const db = portalDb(people);
  assert.equal((await resolveCompanyLink(db, { identity: { id: "ua", companyId: "c1" }, tenantId: T1 })).outcome, "current");
  assert.equal((await resolveCompanyLink(db, { identity: { id: "ua", companyId: null }, tenantId: T1 })).outcome, "switch");
  assert.equal((await resolveCompanyLink(db, { identity: { id: "ua", companyId: "c1" }, tenantId: T2 })).outcome, "no_access");
  assert.equal((await resolveCompanyLink(db, { identity: { id: "ua", companyId: "c1" }, tenantId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" })).outcome, "unknown");
  assert.equal(safeNext("/\\evil"), null);
  assert.equal(switchStartPath("/x", "any"), "/auth/figbloom/start?auto=1&switch=any&next=%2Fx");
});

test("return paths: control characters and backslashes anywhere are refused, and only this site's path and query come back", () => {
  for (const bad of ["/\t/evil.com", "/\n/evil.com", "/\r/evil.com", "/\u0000/x", "/\u007f/x", "//evil.com", "/\\evil.com", "/a\\b", "https://evil.com", "evil", ""]) {
    assert.equal(safeNext(bad), null, JSON.stringify(bad));
  }
  // %09 as the query string decodes it (a real tab) is refused; kept encoded it is only a path
  assert.equal(safeNext(new URLSearchParams("next=%2F%09%2Fevil.com").get("next")), null);
  assert.equal(safeNext(new URLSearchParams("next=%2F%0A%2Fevil.com").get("next")), null);
  assert.equal(safeNext("/%09/evil.com"), "/%09/evil.com");
  assert.equal(safeNext("/company/vehicles?x=1#frag"), "/company/vehicles?x=1");
  assert.equal(safeNext("/a/../../b"), "/b");
  const s = switchStartPath("/\t/evil.com", "any");
  assert.equal(s, "/auth/figbloom/start?auto=1&switch=any&next=%2F");
});

test("the API warns at start when the tenant-link index is missing, and never throws", async () => {
  const warnings = [];
  const log = { warn: (m) => warnings.push(m) };
  assert.equal(await checkTenantLinkIndex({ $queryRaw: async () => [{ found: 1 }] }, log), true);
  assert.equal(await checkTenantLinkIndex({ $queryRaw: async () => [] }, log), false);
  assert.match(warnings[0], /PlatformLink_tenant_platformId_key is missing/);
  assert.equal(await checkTenantLinkIndex({ $queryRaw: async () => { throw new Error("no"); } }, log), false);
});

test("?figbloom_company= is off unless FIGBLOOM_COMPANY_LINKS (or FIGBLOOM_BAR) is on", async () => {
  const { openFigbloomCompany } = await import("../controllers/figbloomController.js");
  const before = { ...process.env };
  try {
    delete process.env.FIGBLOOM_COMPANY_LINKS;
    delete process.env.FIGBLOOM_BAR;
    const res = response();
    await openFigbloomCompany({ body: { company: T1 }, identity: { id: "ua" } }, res);
    assert.equal(res.statusCode, 404);
  } finally {
    process.env = before;
  }
});

test("an any switch never passes on a page company that is refused (suspended) for the new account", async () => {
  const db = portalDb({
    ...people,
    memberships: [...people.memberships, { userId: "ub", companyId: "c3", role: "ADMIN", status: "active", companyStatus: "suspended" }],
  });
  const target = await switchTarget(db, { claims: { sub: SUB_B }, currentUserId: "ua", request: { mode: "any", companyId: "c3" } });
  assert.equal(target.user.id, "ub");
  assert.equal(target.companyId, null);
});

test("the tenant link and the first queueing of the company's people happen in one transaction", async () => {
  const state = { links: [], queued: [] };
  const make = (failQueue) => {
    const db = {
      async $transaction(fn) {
        const snap = structuredClone(state);
        try {
          return await fn(db);
        } catch (err) {
          Object.assign(state, snap);
          throw err;
        }
      },
      platformLink: {
        findUnique: async ({ where }) => state.links.find((l) => l.kind === where.kind_localId.kind && l.localId === where.kind_localId.localId) ?? null,
        upsert: async ({ create }) => state.links.push(create),
      },
      membership: { findMany: async () => [{ userId: "u1" }, { userId: "u2" }] },
      $executeRaw: async (_s, ...values) => {
        if (failQueue) throw new Error("db went away");
        state.queued.push(values[1]);
      },
    };
    return db;
  };
  const env = { PLATFORM_MEMBERS: "on" };
  await assert.rejects(recordTenantLink(make(true), "c1", T1, { env }));
  assert.deepEqual(state, { links: [], queued: [] }, "a failure part-way leaves neither, so the retry does both");
  await recordTenantLink(make(false), "c1", T1, { env });
  assert.equal(state.links.length, 1);
  assert.deepEqual(state.queued, ["u1:c1", "u2:c1"]);
});
