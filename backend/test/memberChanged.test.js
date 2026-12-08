import { test } from "node:test";
import assert from "node:assert/strict";
import { applyMemberChanged, parseMemberChanged, MEMBER_CHANGED } from "../lib/platform/memberChanged.js";
import { makeEventWebhookHandler } from "../lib/platform/eventWebhook.js";
import { signFigbloomWebhook } from "../lib/platform/signature.js";

// platform.member.changed: the company Admin level (is_admin) in Fleet.

const quiet = { error() {}, warn() {}, log() {}, debug() {} };
const T1 = "11111111-1111-4111-8111-111111111111";
let clock = Date.parse("2026-12-08T10:00:00Z");
const tick = () => new Date((clock += 1000)).toISOString();

function matchWhere(row, where) {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (k === "OR") {
      if (!v.some((clause) => matchWhere(row, clause))) return false;
    } else if (v && typeof v === "object" && "not" in v) {
      if (row[k] === v.not) return false;
    } else if (row[k] !== v) {
      return false;
    }
  }
  return true;
}

function memoryDb({ users = [], memberships = [], tokens = [], failRaw = false } = {}) {
  let state = {
    users: users.map((u) => ({ ...u })),
    memberships: memberships.map((m) => ({
      companyAdmin: false,
      roleBeforeCompanyAdmin: null,
      accessBeforeCompanyAdmin: null,
      companyAdminAt: null,
      adminAccess: null,
      status: "active",
      ...m,
    })),
    tokens: tokens.map((t) => ({ ...t })),
    deliveries: [],
    marks: [],
    queue: [],
    rawQueue: [],
    teamAudit: [],
    locks: 0,
  };
  let n = 0;
  const db = {
    state: () => state,
    async $transaction(fn) {
      const snap = structuredClone(state);
      try {
        return await fn(db);
      } catch (err) {
        state = snap;
        throw err;
      }
    },
    async $queryRaw() {
      state.locks++;
      return [{ locked: "" }];
    },
    async $executeRaw(_strings, ...values) {
      if (failRaw) throw new Error("outbox write failed");
      state.rawQueue.push(values.slice(0, 3));
      return 1;
    },
    platformLink: { findFirst: async ({ where }) => (where.kind === "tenant" && where.platformId === T1 ? { localId: "c1" } : null) },
    user: {
      findUnique: async ({ where }) => state.users.find((u) => (where.identitySub ? u.identitySub === where.identitySub : where.email ? u.email === where.email : u.id === where.id)) ?? null,
      create: async ({ data }) => {
        const u = { id: `u${++n}`, ...data };
        state.users.push(u);
        return { id: u.id, fullName: u.fullName, email: u.email };
      },
      update: async () => {},
    },
    membership: {
      findUnique: async ({ where }) => {
        const m = state.memberships.find((x) => x.userId === where.userId_companyId.userId && x.companyId === where.userId_companyId.companyId);
        return m ? { ...m } : null;
      },
      create: async ({ data }) => state.memberships.push({ id: `m${++n}`, companyAdmin: false, roleBeforeCompanyAdmin: null, accessBeforeCompanyAdmin: null, ...data }),
      update: async ({ where, data }) => Object.assign(state.memberships.find((m) => m.id === where.id), data),
      count: async ({ where }) => state.memberships.filter((m) => matchWhere(m, where)).length,
    },
    refreshToken: {
      updateMany: async ({ where, data }) => {
        const hit = state.tokens.filter((t) => matchWhere(t, where));
        hit.forEach((t) => Object.assign(t, data));
        return { count: hit.length };
      },
    },
    teamAuditLog: {
      create: async ({ data }) => state.teamAudit.push({ id: `ta${++n}`, ...data }),
    },
    platformSyncQueue: { upsert: async ({ create }) => state.queue.push(create) },
    platformMemberEventMark: {
      findUnique: async ({ where }) => {
        const k = where.companyId_personSub;
        return state.marks.find((x) => x.companyId === k.companyId && x.personSub === k.personSub) ?? null;
      },
      upsert: async ({ where, create, update }) => {
        const k = where.companyId_personSub;
        const hit = state.marks.find((x) => x.companyId === k.companyId && x.personSub === k.personSub);
        if (hit) Object.assign(hit, update);
        else state.marks.push({ ...create });
      },
    },
    platformEventDelivery: {
      findUnique: async ({ where }) => state.deliveries.find((d) => d.deliveryId === where.deliveryId) ?? null,
      create: async ({ data }) => {
        if (state.deliveries.some((d) => d.deliveryId === data.deliveryId)) throw Object.assign(new Error("unique"), { code: "P2002" });
        state.deliveries.push(data);
      },
    },
  };
  return db;
}

const body = (data, extra = {}) => ({ event: { type: MEMBER_CHANGED, id: "e1", occurred_at: tick(), platform_tenant_id: T1, tenant_id: T1, data: { status: "active", ...data }, ...extra } });
let d = 0;
const apply = (db, data, extra, depsExtra = {}) => applyMemberChanged(`d${++d}`, parseMemberChanged(body(data, extra)), { db, log: quiet, env: {}, ...depsExtra });
const owner = { id: "mo", userId: "uo", companyId: "c1", role: "COMPANY_OWNER" };
const people = (more = []) => ({
  users: [{ id: "uo", identitySub: "sub-owner", email: "o@x.test" }, { id: "ud", identitySub: "sub-driver", email: "d@x.test" }, { id: "ua", identitySub: "sub-admin", email: "a@x.test" }],
  memberships: [owner, ...more],
});
const m = (db, id) => db.state().memberships.find((x) => x.id === id);

test("a company Admin becomes a full admin; is_admin:false gives back what they had", async () => {
  const db = memoryDb(people([{ id: "md", userId: "ud", companyId: "c1", role: "DRIVER" }]));
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: true, role: "admin", unknown_field: 1 })).outcome, "made_admin");
  assert.deepEqual([m(db, "md").role, m(db, "md").adminAccess, m(db, "md").companyAdmin, m(db, "md").roleBeforeCompanyAdmin], ["ADMIN", "full", true, "DRIVER"]);
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: true })).outcome, "already_admin"); // the same state again
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: false, role: "member" })).outcome, "admin_removed");
  assert.deepEqual([m(db, "md").role, m(db, "md").adminAccess, m(db, "md").companyAdmin, m(db, "md").status], ["DRIVER", null, false, "active"]);
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: false })).outcome, "kept_fleet_admin"); // nothing to undo
  assert.equal(m(db, "md").role, "DRIVER");
});

test("an admin made inside Fleet stays one when the company level says is_admin:false", async () => {
  const db = memoryDb(people([{ id: "ma", userId: "ua", companyId: "c1", role: "ADMIN", adminAccess: "full" }]));
  assert.equal((await apply(db, { user_sub: "sub-admin", is_admin: true })).outcome, "already_admin");
  assert.equal(m(db, "ma").companyAdmin, false);
  assert.equal((await apply(db, { user_sub: "sub-admin", is_admin: false })).outcome, "kept_fleet_admin");
  assert.deepEqual([m(db, "ma").role, m(db, "ma").adminAccess], ["ADMIN", "full"]);
});

test("a narrower Fleet admin is widened, then put back to their own access", async () => {
  const db = memoryDb(people([{ id: "ma", userId: "ua", companyId: "c1", role: "ADMIN", adminAccess: "viewer" }]));
  await apply(db, { user_sub: "sub-admin", is_admin: true });
  assert.equal(m(db, "ma").adminAccess, "full");
  await apply(db, { user_sub: "sub-admin", is_admin: false });
  assert.deepEqual([m(db, "ma").role, m(db, "ma").adminAccess], ["ADMIN", "viewer"]);
});

test("someone new joins as an admin, is disabled on demotion and comes back on promotion", async () => {
  const db = memoryDb(people());
  assert.equal((await apply(db, { user_sub: "sub-new", email: "New@X.test", name: "New", is_admin: true })).outcome, "added_admin");
  const mine = db.state().memberships.find((x) => x.userId !== "uo");
  assert.deepEqual([mine.role, mine.adminAccess, mine.companyAdmin], ["ADMIN", "full", true]);
  assert.equal(db.state().users.find((u) => u.identitySub === "sub-new").email, "new@x.test");
  assert.equal(db.state().queue.length, 1); // the "You've been added" email
  await apply(db, { user_sub: "sub-new", is_admin: false, status: "removed" });
  assert.equal(m(db, mine.id).status, "disabled");
  assert.equal((await apply(db, { user_sub: "sub-new", is_admin: true })).outcome, "made_admin");
  assert.equal(m(db, mine.id).status, "active");
});

test("a membership Fleet disabled itself is not switched back on", async () => {
  const db = memoryDb(people([{ id: "md", userId: "ud", companyId: "c1", role: "DRIVER", status: "disabled" }]));
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: true })).outcome, "disabled_here");
  assert.deepEqual([m(db, "md").role, m(db, "md").status], ["DRIVER", "disabled"]);
});

test("the owner is never touched and the last admin is never demoted", async () => {
  const db = memoryDb({ users: people().users, memberships: [{ ...owner, status: "disabled" }, { id: "md", userId: "ud", companyId: "c1", role: "DRIVER" }] });
  await apply(db, { user_sub: "sub-owner", is_admin: false });
  assert.equal(m(db, "mo").role, "COMPANY_OWNER");
  await apply(db, { user_sub: "sub-driver", is_admin: true });
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: false })).outcome, "last_admin_kept");
  assert.deepEqual([m(db, "md").role, m(db, "md").adminAccess], ["ADMIN", "full"]);
});

test("an older event arriving late is skipped; an unlinked company or unknown person is ignored", async () => {
  const db = memoryDb(people([{ id: "md", userId: "ud", companyId: "c1", role: "DRIVER" }]));
  const old = tick();
  await apply(db, { user_sub: "sub-driver", is_admin: true });
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: false }, { occurred_at: old })).outcome, "stale");
  assert.equal(m(db, "md").role, "ADMIN");
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: true }, { platform_tenant_id: "other" })).outcome, "unknown_tenant");
  assert.equal((await apply(db, { user_sub: "sub-nobody", is_admin: false })).outcome, "not_found");
  assert.equal((await apply(db, { user_sub: "sub-nobody", is_admin: true })).outcome, "not_found"); // no email: nobody to add
});

test("a bad event is refused", () => {
  assert.throws(() => parseMemberChanged(body({ user_sub: "sub-x" })), /is_admin/);
  assert.throws(() => parseMemberChanged(body({ is_admin: true })), /user_sub/);
});

test("the webhook: 503 while PLATFORM_EVENTS is off, applied once, a repeated delivery does nothing", async () => {
  const db = memoryDb(people([{ id: "md", userId: "ud", companyId: "c1", role: "DRIVER" }]));
  const signed = (b, delivery) => {
    const raw = JSON.stringify(b);
    const { timestamp, signature } = signFigbloomWebhook("s3cret", raw);
    const headers = { "x-figbloom-signature": signature, "x-figbloom-timestamp": timestamp, "x-figbloom-delivery": delivery, "x-figbloom-event": MEMBER_CHANGED };
    return { body: Buffer.from(raw), get: (h) => headers[h.toLowerCase()] };
  };
  const res = () => {
    const r = { statusCode: 200, headers: {} };
    r.status = (c) => ((r.statusCode = c), r);
    r.json = (b) => ((r.body = b), r);
    r.set = (k, v) => ((r.headers[k] = v), r);
    return r;
  };
  const make = (env) => makeEventWebhookHandler({ db, env: { PLATFORM_WEBHOOK_SECRET: "s3cret", ...env }, log: quiet, applyMemberChanged });
  const b = body({ user_sub: "sub-driver", is_admin: true });

  let r = res();
  await make({})(signed(b, "x1"), r);
  assert.equal(r.statusCode, 503);
  r = res();
  await make({ PLATFORM_EVENTS: "on" })(signed(b, "x1"), r);
  assert.deepEqual([r.statusCode, r.body.outcome, r.body.applied], [200, "made_admin", true]);
  r = res();
  await make({ PLATFORM_EVENTS: "on" })(signed(b, "x1"), r);
  assert.equal(r.body.outcome, "duplicate");
  r = res();
  await make({ PLATFORM_EVENTS: "on" })(signed(body({ user_sub: "sub-driver" }), "x2"), r);
  assert.equal(r.statusCode, 400);
});

test("per-company advisory lock is acquired on each transaction", async () => {
  const db = memoryDb(people([{ id: "md", userId: "ud", companyId: "c1", role: "DRIVER" }]));
  await apply(db, { user_sub: "sub-driver", is_admin: true });
  await apply(db, { user_sub: "sub-driver", is_admin: false });
  assert.equal(db.state().locks, 2);
});

test("legacy ADMIN rows with adminAccess:null count as full admins (unmarked on grant, counted in last-admin guard)", async () => {
  const db = memoryDb({
    users: people().users,
    memberships: [
      { id: "ma", userId: "ua", companyId: "c1", role: "ADMIN", adminAccess: null, status: "active" },
      { id: "md", userId: "ud", companyId: "c1", role: "DRIVER", status: "active" },
    ],
  });
  // Legacy ADMIN with adminAccess:null is already a full admin: must NOT be marked companyAdmin
  assert.equal((await apply(db, { user_sub: "sub-admin", is_admin: true })).outcome, "already_admin");
  assert.equal(m(db, "ma").companyAdmin, false);
  assert.equal((await apply(db, { user_sub: "sub-admin", is_admin: false })).outcome, "kept_fleet_admin");
  assert.equal(m(db, "ma").role, "ADMIN");

  // Promote driver, then demote: legacy ADMIN with adminAccess:null counts as another full admin (not last_admin_kept)
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: true })).outcome, "made_admin");
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: false })).outcome, "admin_removed");
  assert.equal(m(db, "md").role, "DRIVER");
});

test("parseMemberChanged accepts is_owner fallback only when is_admin is undefined", () => {
  assert.equal(parseMemberChanged(body({ user_sub: "sub-x", is_owner: true })).isAdmin, true);
  assert.equal(parseMemberChanged(body({ user_sub: "sub-x", is_owner: false })).isAdmin, false);
  assert.equal(parseMemberChanged(body({ user_sub: "sub-x", is_admin: false, is_owner: true })).isAdmin, false);
  assert.throws(() => parseMemberChanged(body({ user_sub: "sub-x", is_admin: null, is_owner: true })), /is_admin/);
  assert.throws(() => parseMemberChanged(body({ user_sub: "sub-x", is_admin: "true", is_owner: true })), /is_admin/);
  assert.throws(() => parseMemberChanged(body({ user_sub: "sub-x", is_owner: "true" })), /is_admin/);
});

test("already_admin is a true no-op (no afterChange, no sync queue, no audit); actual changes write TeamAuditLog", async () => {
  const db = memoryDb(people([{ id: "ma", userId: "ua", companyId: "c1", role: "ADMIN", adminAccess: "full" }, { id: "md", userId: "ud", companyId: "c1", role: "DRIVER" }]));
  const afterCalls = [];
  const env = { PLATFORM_MEMBERS: "on", HR_INTEGRATION_ENABLED: "true" };
  const depsExtra = { env, afterChange: async (userId, companyId, res) => afterCalls.push([userId, companyId, res.outcome]) };

  // Existing Fleet full admin -> already_admin: no afterChange, no outbox rows, no TeamAuditLog
  assert.equal((await apply(db, { user_sub: "sub-admin", is_admin: true }, {}, depsExtra)).outcome, "already_admin");
  assert.equal(afterCalls.length, 0);
  assert.equal(db.state().rawQueue.length, 0);
  assert.equal(db.state().teamAudit.length, 0);

  // Promote driver -> made_admin, then repeat -> already_admin
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: true }, {}, depsExtra)).outcome, "made_admin");
  assert.equal(afterCalls.length, 1);
  assert.equal(db.state().teamAudit.length, 1);
  assert.deepEqual([db.state().teamAudit[0].action, db.state().teamAudit[0].targetUserId, db.state().teamAudit[0].email], ["company_admin_granted", "ud", "d@x.test"]);

  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: true }, {}, depsExtra)).outcome, "already_admin");
  assert.equal(afterCalls.length, 1);
  assert.equal(db.state().teamAudit.length, 1);

  // Demote driver -> admin_removed
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: false }, {}, depsExtra)).outcome, "admin_removed");
  assert.equal(afterCalls.length, 2);
  assert.equal(db.state().teamAudit[1].action, "company_admin_removed");

  // Add brand-new admin -> added_admin
  assert.equal((await apply(db, { user_sub: "sub-new", email: "new@x.test", name: "New", is_admin: true }, {}, depsExtra)).outcome, "added_admin");
  assert.equal(afterCalls.length, 3);
  assert.equal(db.state().teamAudit[2].action, "company_admin_added");
});

test("disabling a company-admin membership revokes refresh tokens only when no other active fleet remains", async () => {
  const db = memoryDb({
    ...people([
      { id: "mc1", userId: "ua", companyId: "c1", role: "ADMIN", adminAccess: "full", companyAdmin: true, roleBeforeCompanyAdmin: null },
    ]),
    tokens: [{ id: "t1", userId: "ua", revoked: false }],
  });
  assert.equal((await apply(db, { user_sub: "sub-admin", is_admin: false, status: "removed" })).outcome, "admin_removed");
  assert.equal(m(db, "mc1").status, "disabled");
  assert.equal(db.state().tokens[0].revoked, true);

  // With another active membership in c2: tokens stay active
  const db2 = memoryDb({
    ...people([
      { id: "mc1", userId: "ua", companyId: "c1", role: "ADMIN", adminAccess: "full", companyAdmin: true, roleBeforeCompanyAdmin: null },
      { id: "mc2", userId: "ua", companyId: "c2", role: "OPERATOR", status: "active" },
    ]),
    tokens: [{ id: "t2", userId: "ua", revoked: false }],
  });
  assert.equal((await apply(db2, { user_sub: "sub-admin", is_admin: false, status: "removed" })).outcome, "admin_removed");
  assert.equal(m(db2, "mc1").status, "disabled");
  assert.equal(db2.state().tokens[0].revoked, false);
});

test("status !== active does not enqueue member sync when restoring a prior active Fleet role, but does when disabling", async () => {
  const env = { PLATFORM_MEMBERS: "on", HR_INTEGRATION_ENABLED: "true" };
  const db = memoryDb(people([{ id: "ma", userId: "ua", companyId: "c1", role: "OPERATOR" }]));
  await apply(db, { user_sub: "sub-admin", is_admin: true }, {}, { env });
  db.state().rawQueue.length = 0;

  // Removed at company level, restored to active OPERATOR: must NOT enqueue "member" sync (would reactivate on platform)
  assert.equal((await apply(db, { user_sub: "sub-admin", is_admin: false, status: "removed" }, {}, { env })).outcome, "admin_removed");
  assert.deepEqual([m(db, "ma").role, m(db, "ma").status], ["OPERATOR", "active"]);
  assert.deepEqual(db.state().rawQueue.map(([kind]) => kind), ["staff"]);

  // Demoted while still active: DOES enqueue both "member" and "staff" sync
  await apply(db, { user_sub: "sub-admin", is_admin: true }, {}, { env });
  db.state().rawQueue.length = 0;
  assert.equal((await apply(db, { user_sub: "sub-admin", is_admin: false, status: "active" }, {}, { env })).outcome, "admin_removed");
  assert.deepEqual(db.state().rawQueue.map(([kind]) => kind), ["member", "staff"]);

  // Joined via companyAdmin and removed at company level -> disabled: DOES enqueue "member" (reports removed) and "staff"
  await apply(db, { user_sub: "sub-new", email: "n@x.test", is_admin: true }, {}, { env });
  db.state().rawQueue.length = 0;
  assert.equal((await apply(db, { user_sub: "sub-new", is_admin: false, status: "removed" }, {}, { env })).outcome, "admin_removed");
  assert.deepEqual(db.state().rawQueue.map(([kind]) => kind), ["member", "staff"]);
});

test("outbox enqueue runs inside the transaction so a failure rolls back the membership change", async () => {
  const db = memoryDb({ ...people([{ id: "md", userId: "ud", companyId: "c1", role: "DRIVER" }]), failRaw: true });
  await assert.rejects(apply(db, { user_sub: "sub-driver", is_admin: true }, {}, { env: { PLATFORM_MEMBERS: "on" } }), /outbox write failed/);
  assert.deepEqual([m(db, "md").role, m(db, "md").companyAdmin], ["DRIVER", false]);
  assert.equal(db.state().deliveries.length, 0);
});

test("an undated event is refused (400), not given the time it arrived", async () => {
  assert.throws(() => parseMemberChanged(body({ user_sub: "sub-x", is_admin: true }, { occurred_at: undefined })), (err) => err.status === 400 || err.statusCode === 400 || /occurred_at/.test(err.message));
  assert.throws(() => parseMemberChanged(body({ user_sub: "sub-x", is_admin: true }, { occurred_at: "not a time" })), /occurred_at/);
  const db = memoryDb(people());
  await assert.rejects(applyMemberChanged("dx", { tenantId: T1, sub: "sub-driver", isAdmin: true, status: "active", occurredAt: null }, { db, log: quiet, env: {} }), /occurred_at/);
});

test("two different events with the same occurred_at are ordered by delivery id, not dropped", async () => {
  const db = memoryDb(people([{ id: "md", userId: "ud", companyId: "c1", role: "DRIVER" }]));
  const at = tick();
  const ev = (isAdmin) => parseMemberChanged(body({ user_sub: "sub-driver", is_admin: isAdmin }, { occurred_at: at }));
  const run = (id, isAdmin) => applyMemberChanged(id, ev(isAdmin), { db, log: quiet, env: {} });
  assert.equal((await run("t-a", true)).outcome, "made_admin");
  assert.equal((await run("t-b", false)).outcome, "admin_removed"); // same time, later delivery id: applied
  assert.equal(m(db, "md").role, "DRIVER");
  assert.equal((await run("t-0", true)).outcome, "stale"); // same time, earlier delivery id: skipped
  assert.equal(m(db, "md").role, "DRIVER");
});

test("an existing Fleet user with the same email but no Figbloom sub is never linked: left out and logged", async () => {
  const db = memoryDb({ users: [...people().users, { id: "ux", email: "x@x.test", identitySub: null }], memberships: [owner] });
  const warns = [];
  const r = await applyMemberChanged("dl", parseMemberChanged(body({ user_sub: "sub-x", email: "X@x.test", is_admin: true })), {
    db,
    env: {},
    log: { ...quiet, warn: (s) => warns.push(s) },
  });
  assert.equal(r.outcome, "left_out");
  assert.equal(db.state().users.find((u) => u.id === "ux").identitySub, null);
  assert.equal(db.state().memberships.length, 1);
  assert.match(warns.join("\n"), /email_not_proven/);
});

test("a removal for someone with no Fleet membership is remembered: a late older grant creates nothing", async () => {
  const db = memoryDb(people());
  const t1 = "2026-12-09T09:00:00.000Z";
  const t2 = "2026-12-09T09:05:00.000Z";
  const at = (iso) => ({ occurred_at: iso });
  // the new person: removal (t2) arrives first, then the older grant (t1)
  assert.equal((await apply(db, { user_sub: "sub-new", email: "new@x.test", is_admin: false, status: "removed" }, at(t2))).outcome, "not_found");
  assert.equal((await apply(db, { user_sub: "sub-new", email: "new@x.test", is_admin: true }, at(t1))).outcome, "stale");
  assert.equal(db.state().users.some((u) => u.identitySub === "sub-new"), false);
  // an existing user with no membership: same
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: false, status: "removed" }, at(t2))).outcome, "not_found");
  assert.equal((await apply(db, { user_sub: "sub-driver", is_admin: true }, at(t1))).outcome, "stale");
  assert.equal(db.state().memberships.some((x) => x.userId === "ud"), false);
});

test("a legacy mark with no delivery id lets the first event at the same time apply, then orders by id", async () => {
  const { isStale } = await import("../lib/platform/memberChanged.js");
  const at = new Date("2026-12-09T10:00:00.000Z");
  assert.equal(isStale({ companyAdminAt: at, companyAdminDeliveryId: null }, at, "d-x"), false);
  assert.equal(isStale({ companyAdminAt: at, companyAdminDeliveryId: "d-x" }, at, "d-x"), true);
  assert.equal(isStale({ companyAdminAt: at, companyAdminDeliveryId: "d-x" }, at, "d-y"), false);
});
