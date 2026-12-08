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

function memoryDb({ users = [], memberships = [] } = {}) {
  let state = { users: users.map((u) => ({ ...u })), memberships: memberships.map((m) => ({ companyAdmin: false, roleBeforeCompanyAdmin: null, accessBeforeCompanyAdmin: null, companyAdminAt: null, adminAccess: null, status: "active", ...m })), deliveries: [], queue: [] };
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
      count: async ({ where }) =>
        state.memberships.filter(
          (m) => m.companyId === where.companyId && m.status === where.status && m.id !== where.id.not && where.OR.some((o) => m.role === o.role && (o.adminAccess === undefined || m.adminAccess === o.adminAccess)),
        ).length,
    },
    platformSyncQueue: { upsert: async ({ create }) => state.queue.push(create) },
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
const apply = (db, data, extra) => applyMemberChanged(`d${++d}`, parseMemberChanged(body(data, extra)), { db, log: quiet });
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
