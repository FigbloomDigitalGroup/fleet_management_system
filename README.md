# Fleet System — Vehicle Tracking & Fleet Analytics Platform

## About This Project

Fleet System is a multi-tenant SaaS platform for tracking and managing
vehicle fleets in real time. Our company owns and operates the platform;
vehicle-owning businesses subscribe as clients to track their own fleets
through it.

### The Problem It Solves

Vehicle-owning businesses currently lack an affordable, ready-to-use way to
monitor their fleets in real time, review trip history, enforce geofenced
boundaries, and get automated alerts on unsafe or unauthorized vehicle use.
Fleet System solves this by giving any vehicle company a subscription-based
platform they can start using immediately, without building or maintaining
their own tracking infrastructure.

### System Roles & Hierarchy

```
Platform Owner (our company)
        │
        ▼
Site Owner (Vehicle Company — our client)
        │
        ▼
Admin (does the actual day-to-day tracking work)
        │
        ▼
Driver (mobile app — Phase 2)
```

| Role | Represents | Responsibility |
|---|---|---|
| **Platform Owner** | Our company | Onboards vehicle companies, manages subscriptions/billing, views cross-company analytics, manages the platform itself |
| **Site Owner** | A vehicle company (client) | Owns the company account, creates/manages Admin users, views company-level analytics and billing |
| **Admin** | Company staff / fleet manager | Live tracking, vehicle management, geofencing, alerts, driver management, reports |
| **Driver** *(Phase 2)* | Vehicle operator | Mobile app: shares location, views assigned trips, sends SOS alerts |
| **Operator** | Company staff | Runs the day: jobs, routes, dispatch, messages, alerts. Sees vehicles and drivers, can't change them |
| **Accountant** | Company staff | Expenses, billing, reports, HR & Payroll; the rest read-only |
| **Mechanic** | Company staff | Maintenance, inspections and defects (maintenance and failed-inspection alerts); the rest read-only |
| **Supervisor** | Company staff | Reads everything in the fleet, closes alerts and signs off inspections; no settings, team or billing |

The owner and full admins add these in **Team**. Each role's API permissions are a whitelist in
`backend/lib/staffRoles.js`, checked for every request; the web menu (`frontend/app/lib/staffRoles.ts`) only shows
what the role can use. Drivers stay app-only.

### Full Feature Set (Vision)

- Live, real-time vehicle tracking on a map
- Trip and route history with playback
- Vehicle availability and status monitoring
- Geofencing with entry/exit alerts
- Real-time alerts (speeding, idle time, unauthorized movement, offline devices)
- Distance and ETA calculation
- Driver management and performance scoring
- Nearby vehicle search (geospatial queries)
- Exportable reports (trips, mileage, driver activity)
- Cross-company analytics for the Platform Owner
- Company-level analytics for Site Owners
- *(Later)* rule-based → AI-assisted driver behaviour analysis & anomaly detection
- *(Later)* mobile app for drivers

This repository currently contains the **early foundation**: a working
Express + PostgreSQL backend connection, with the full feature set above
being built out in phases on top of it.

---

## Project Structure

```
fleet-system/
├── backend/          # Express.js + PostgreSQL API server
│   ├── server.js
│   ├── package.json
│   ├── .env            (not committed to git)
│   └── README.md
└── frontend/          # Next.js web dashboard (Site Owner & Admin)
    ├── app/ or pages/
    ├── package.json
    ├── .env.local       (not committed to git)
    └── README.md
```

## Tech Stack

**Backend**
- Node.js + Express.js
- PostgreSQL (via the `pg` driver)
- JWT-based authentication (planned)
- Socket.IO for real-time vehicle location updates (planned)
- Role-based access control (RBAC) + multi-tenant data isolation (planned)

**Frontend**
- Next.js (React framework)
- Talks to the backend via REST API calls to `http://localhost:4000`
- Handles Site Owner and Admin dashboards, live map, and reports

**Database**
- PostgreSQL, planned core tables:
  - `companies` — tenant accounts (vehicle companies)
  - `users` — all roles (platform_admin, company_owner, admin, driver), scoped by `company_id`
  - `vehicles` — fleet vehicles per company
  - `location_pings` — high-frequency GPS location data per vehicle
  - `trips` — start/end trip records derived from location pings
  - `geofences` — company-defined zones (circle or polygon)
  - `alerts` — generated alerts per vehicle/company

---

## Prerequisites

- Node.js installed (`node -v`)
- PostgreSQL installed and running, with a database named `fleetdb`

---

## Backend Setup

```bash
cd backend
npm install
```

Create `backend/.env`:
```
DATABASE_URL=postgresql://postgres:YOUR_PASSWORD@localhost:5432/fleetdb
PORT=4000
```
URL-encode special characters in your password if present, e.g.:
`#` → `%23`, `@` → `%40`, `:` → `%3A`, `/` → `%2F`, `%` → `%25`

Run it:
```bash
npm run dev
```
Server runs at `http://localhost:4000`. On success you'll see:
```
demo_pings table ready
Server running: http://localhost:4000
```

**Current backend endpoints (Phase 1 — connection demo):**

| Method | Endpoint  | Description                                |
|--------|-----------|---------------------------------------------|
| GET    | `/health` | Confirms server is running and DB is connected |
| POST   | `/ping`   | Inserts a test record into the database      |
| GET    | `/pings`  | Returns the last 20 test records             |

### Example: POST /ping
**Request body:**
```json
{ "message": "hello from express" }
```
**Response:**
```json
{
  "id": 1,
  "message": "hello from express",
  "created_at": "2026-09-02T10:00:00.000Z"
}
```

---

## Frontend Setup (Next.js)

From the `fleet-system` root folder:
```bash
npx create-next-app@latest frontend
cd frontend
npm install
npm run dev
```
Frontend runs at `http://localhost:3000`.

Create `frontend/.env.local`:
```
NEXT_PUBLIC_API_URL=http://localhost:4000
```

Example of calling the backend from a Next.js page/component:
```javascript
const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL}/health`);
const data = await res.json();
```

**Note:** since frontend (`3000`) and backend (`4000`) run on different
ports, the backend must explicitly allow requests from the frontend (CORS)
— this will be added to `server.js` once real API endpoints are built.

---

## Running Both Together (Development)

Two terminals, running at the same time:

**Terminal 1 — backend:**
```bash
cd backend
npm run dev
```

**Terminal 2 — frontend:**
```bash
cd frontend
npm run dev
```

Then visit `http://localhost:3000` in your browser.

---

## Figbloom platform (company registration and approval)

Fleet is a product on the Figbloom platform (contract: `FLEET_PLATFORM_CONTRACT.md`, section 2). One Fleet
company is one platform **organization** and one **tenant** under it, both with the company's id as their local id.

- **Registration (Fleet to platform).** Registering a company, renaming it (and, later, an owner/contact change) puts
  it in the outbox table `PlatformSyncQueue`; a job every minute (`Index.js`, `backend/lib/platform/sync.js`) sends it
  with `PUT /products/fleet/organizations/{companyId}` and `PUT /products/fleet/tenants/{companyId}`. Failed sends are
  retried after 1, 2, 4 ... minutes, at most an hour apart. What the platform knows is kept in `PlatformLink`.
- **Decisions (platform to Fleet).** Approve, reject, suspend and reactivate are decided in the Figbloom console
  (https://console.figbloom.org). The platform posts each decision, signed, to `POST /api/platform/decisions`; Fleet
  checks the signature (HMAC-SHA256 over `"<timestamp>.<raw body>"`, header `x-figbloom-signature: sha256=...`,
  `x-figbloom-timestamp` within 5 minutes), ignores repeats (`x-figbloom-delivery`, table `PlatformDecisionDelivery`)
  and older decisions, and sets the company's status the same way Fleet's own approve button did: the owner gets the
  approval email, and pending, suspended and rejected companies can't sign in.
  Status mapping: platform `active` = Company `active`, `suspended` = `suspended`, `rejected` = `rejected` (new
  status), `pending` = `pending`.
- **`PLATFORM_DECISIONS_ENABLED`.** Off (the default): Fleet's own `/platform` approve/suspend works as before, and a
  correctly signed decision is answered `503` and not applied, so the platform keeps it and delivers it again later
  (nothing decided in the console is lost; it is applied at the first retry after switch-on). On: decisions are
  applied, Fleet's own approve/suspend answers `409` ("decided in the Figbloom console") and the company page shows a
  link to the console instead of its buttons, and every new company starts `pending` here until the platform's answer
  (pending, or active with the platform's auto-approve) is applied.
- **Console summaries.** `GET /api/platform/companies` and `GET /api/platform/companies/:id`, for the console's
  backend only (header `x-platform-secret` = `PLATFORM_CONSOLE_SECRET`): per company id, name, status, created date,
  owner name and email, plan, counts (vehicles, drivers, admins, trips in the last 30 days) and the time of the last
  location ping. No location data, nothing about drivers beyond the count.

### Settings (backend environment)

| Setting | What |
|---|---|
| `PLATFORM_API_URL` | The platform API's address |
| `PLATFORM_TOKEN_URL` | The platform's Cognito token endpoint (`.../oauth2/token`) |
| `PLATFORM_CLIENT_ID`, `PLATFORM_CLIENT_SECRET` | Fleet's machine client on the platform (client credentials; scopes `platform/tenants.read platform/tenants.write`) |
| `PLATFORM_WEBHOOK_SECRET` | The decision webhook's signing secret (the platform's `figbloom/platform/webhook/fleet`) |
| `PLATFORM_DECISIONS_ENABLED` | `true` once the console decides (see above); off when unset |
| `PLATFORM_CONSOLE_SECRET` | The shared secret the console's backend sends as `x-platform-secret` (at least 32 characters) |
| `PLATFORM_CONSOLE_URL` | Optional: the console's address for the link on the company page (default `https://console.figbloom.org`) |
| `PLATFORM_WEBHOOK_URL` | Optional: the default address for `platform:register-webhook` |

Without the first four, nothing is sent and companies wait in the queue.

### Figbloom HR (`FLEET_HR_CONTRACT.md` section 3)

| Setting | What |
|---|---|
| `HR_INTEGRATION_ENABLED` | `true` to connect Figbloom HR; off when unset. Off: no `fleet.staff.*` events are queued, HR's events are answered 503 (the platform keeps them), and HR & Payroll and My HR are hidden |
| `HR_MY_HR_URL` | HR's My HR API, e.g. `https://hr.figbloom.org/api/integrations/my-hr` (https) |
| `PLATFORM_EVENT_WEBHOOK_URL` | Optional: the default address for `platformRegisterWebhook.js --events` |

- **Out:** every active person (owner, team, drivers) goes to the platform as `fleet.staff.created|updated|left`
  through the same outbox. Switching someone off in Team, or a role change, is sent; switching off is `left`.
- **In:** `POST /api/platform/events`, signed like decisions. `hr.employee.left` deactivates that person (signed out at
  their next request; the owner is never deactivated this way). `hr.leave.approved|cancelled` marks a driver away on
  those dates: a job or vehicle given to them then comes back with a `warning`. Events about people or companies
  Fleet doesn't know (Schools people, other products' tenants) are answered 200 and ignored.
- **HR & Payroll** (owner, full admins, accountants): one click into HR through the platform's `POST /handoffs`.
- **My HR** (everyone in a company): payslips, leave (apply, cancel), attendance and KPIs from HR, through `/api/hr/my/*`;
  the person comes from the session only.

Switch-on: run the migration, set the settings, `node scripts/platformRegisterWebhook.js --events <url>/api/platform/events`,
then `node scripts/hrStaffBackfill.js <companyId> --apply` for each company with HR (or `--all`).

### One-off scripts (in `backend/`)

```bash
npm run platform:register-webhook -- https://fleet-api-staging.figbloom.org/api/platform/decisions
npm run platform:backfill              # dry run: lists every company and the status it would send
npm run platform:backfill -- --apply   # registers them, each with its current status
```

On the AWS server: `docker exec app-app-1 node scripts/platformRegisterWebhook.js <url>` and
`docker exec app-app-1 node scripts/platformBackfill.js [--apply]`.

### The ERP portal, stage 1 (ERP `PORTAL_CONTRACT.md` 4.2, 5 and 11.3)

The ERP portal (https://erp.figbloom.org) lists a person's companies from the platform, and people move between
Figbloom products with the Figbloom bar. The switches are API settings (backend), so turning one on is a restart,
never a new dashboard image: the dashboard reads them from `GET /api/auth/figbloom-settings`.

**What merging changes.** Members, events, the bar and `?figbloom_company=` switching are **off** until switched on.
Three things are live at once:
- **Sign-in without a click is on wherever `COGNITO_SIGN_IN=on`** (as in CRM and Accounting), so in production a link
  that carries `?figbloom_company=` or `?figbloom=1` and finds no Fleet session goes to Figbloom sign-in with
  `prompt=none` instead of Fleet's sign-in page. `FIGBLOOM_AUTO_SIGN_IN=off` stops it.
- Pages send `Supports-Loading-Mode: credentialed-prerender` (other *.figbloom.org sites may prerender them).
- The short entry pages (`/dashboard`, `/vehicles`, `/drivers`, `/trips`, `/maintenance`) exist.

| Setting (backend) | Values | Default | What it does |
|---|---|---|---|
| `PLATFORM_MEMBERS` | `on` / off | off | Reports who is in each company: `PUT /products/fleet/tenants/{companyId}/members { sub, status, is_admin }`, through the outbox (`lib/platform/members.js`) |
| `PLATFORM_EVENTS` | `on` / off | off | Applies `platform.module.enabled` for `fleet` at `POST /api/platform/events` (`lib/platform/moduleEnabled.js`). Off: such an event is answered 503 and kept by the platform |
| `FIGBLOOM_BAR` | `on` / off | off | The Figbloom bar across the company and admin areas, and every sign-out ends with the portal's sign-out (also turns on company links) |
| `FIGBLOOM_COMPANY_LINKS` | `on` / off | off (on with `FIGBLOOM_BAR`) | `?figbloom_company=` on a signed-in page opens that company, or switches to the portal's account |
| `FIGBLOOM_PORTAL_URL` | https address | `https://erp.figbloom.org` | The portal (staging: `https://erp-staging.figbloom.org`) |
| `FIGBLOOM_AUTO_SIGN_IN` | `off` stops it | **on whenever `COGNITO_SIGN_IN=on`** | Sign-in without a click for links from Figbloom |

All of them need the existing `PLATFORM_*` settings (the events webhook also `PLATFORM_WEBHOOK_SECRET`); sign-in
without a click needs Figbloom sign-in (`COGNITO_SIGN_IN=on`, and a dashboard built with `-FigbloomSignIn`).

- **Members.** Reported when someone joins (sign-up, a new fleet, an invitation accepted, added by the owner or by
  Figbloom staff), changes role or access, is switched off or on (also by an HR exit), or links their Figbloom account
  (every company they are in). "Active": an active membership, an active account, and not a driver (drivers use the
  app). Admin: the owner, or an admin with full access. Only people with a Figbloom account are reported. A company
  still being registered makes the report wait (1, 2, 4 ... minutes, at most 30; 30 at once when the company's own
  registration has failed); waits aren't counted as attempts. The first time a company is linked, its people are
  queued.
- **Set-up from the platform.** Finds the company linked to the platform company (or the Fleet company the event
  names), or creates an active one from the profile's name. The admins join (the company's owners first: the first
  becomes the owner when there is none, the others full admins), each found by email through the platform, and gets
  "You've been added to ... in Figbloom Fleet" once. It links back to the platform before anyone is added; if the
  platform refuses that for good, what this delivery made here is taken back. Someone already in the company keeps their role; an existing
  company's name never changes. Fleet keeps no other company details the profile has. It links back, reports the
  people, and records the delivery only when all of that is saved. A company set up this way is never registered by
  Fleet's own outbox. A partial unique index keeps one Fleet company per platform company; the API warns at start if
  it is missing.
- **The bar.** `<figbloom-bar product="fleet">` with the person's Figbloom sub, the platform's id for the company and a
  fixed page name; the menu and pages sit under its 48 pixels. Not in Figbloom staff's area or a support view. Pages
  send `Supports-Loading-Mode: credentialed-prerender`. Sign-out ends at the portal's sign-out and comes back to
  `/signed-out`, for every session except Figbloom staff's (they keep the staff sign-in's own sign-out).
- **Sign-in without a click.** A page opened with `?figbloom_company=<id>` (or `?figbloom=1`) and no session starts
  Figbloom sign-in with `prompt=none` (`/auth/figbloom/start`) and comes back to the page. A 5-minute
  `figbloom_auto_tried` cookie stops loops. `login_required`, `interaction_required` and `consent_required` land quietly
  on `/login`. Look-ahead requests (`Sec-Purpose: prefetch`/`prerender`) to the start route get **425, never a 2xx**,
  and nothing starts while a page is only prerendered. Return paths are paths on this site only: any control character
  or backslash is refused, then the path must resolve to this origin.
- **`?figbloom_company=`** on any signed-in page (with `FIGBLOOM_COMPANY_LINKS` or `FIGBLOOM_BAR` on) switches to that
  company when the person is in it, on the same page in the new role's area (else its dashboard).
- **Switching to the portal's account.** On the bar's `figbloom-bar-account-mismatch`, or a `?figbloom_company=` link to
  a company the person isn't in, Fleet signs in again by itself as the account Figbloom is signed in as. The session is
  replaced only by an existing Fleet account that can get in (for a link, in that company); otherwise it is kept and the
  person goes back to the page. Guards: 10 minutes per pair of accounts in a tab, a 5-minute pause cookie
  (`figbloom_switch_tried`, an hour after the same account came back).
- **Short entry pages** for the portal's catalogue: `/dashboard`, `/vehicles`, `/drivers`, `/trips`, `/maintenance`
  forward to the person's own area (`/company/...` or `/admin/...`; maintenance is Inspections & maintenance).

```bash
npm run platform:members-backfill                       # dry run: who would be reported, and what can't be yet
npm run platform:members-backfill -- --apply            # sends them (needs PLATFORM_MEMBERS=on)
npm run platform:members-backfill -- --company <id|slug>
```

### Tests

`cd backend && npm test` (Node's built-in test runner; no database needed): webhook signatures, outbox retry and
backoff, applying decisions once, the console secret, staff role permissions, HR events, staff sync and My HR, and the
ERP portal's stage 1 (`test/portalStage1.test.js`). `cd frontend && npm test`: the dashboard's portal logic
(`test/figbloomPortal.test.mjs`: sign-in without a click, the start route's 425 and pauses, the account switch's guards).

---

## Demo Fleet (sample data for demos)

`backend/scripts/seedDemoFleet.js` creates **Figbloom Demo Fleet** (slug `figbloom-demo-fleet`), a company with a week
of made-up activity around Nairobi, so a fresh environment has something to show prospects:

```bash
cd backend
npm run seed:demo -- owner@example.com            # creates it (a second run changes nothing)
npm run seed:demo -- owner@example.com --reset    # wipes the demo company's data and seeds it again, up to now
```

On the AWS server: `docker exec app-app-1 node scripts/seedDemoFleet.js <owner-email> [--reset]`.

- **The company:** active, plan `pro` (no trial to expire), industry logistics. The email given becomes its
  **company owner** with a random password nobody sees: open *Forgot password* on the sign-in page, enter that email
  and set a password from the emailed link (as for `createPlatformAdmin.js`). The email can't already belong to
  another company or be a platform admin; use an alias such as `you+demo@...` if it is.
- **People:** one admin and four drivers named "Demo ..." at `@demo.invalid` (a domain that never receives mail),
  each with a random password, so nobody can sign in as them.
- **Data:** 6 vehicles (Kenyan plates; active, idle, offline, in maintenance), about 3,000 GPS pings on Mombasa
  Road, Uhuru Highway, Thika Road and Ngong Road over the last 7 days, about 90 trips, speeding and harsh-braking
  events (driver scores from Excellent to Fair), 2 geofences (depot in Industrial Area, a client site at Athi River
  EPZ) with their entry/exit events, open and resolved alerts, jobs (yesterday, today and tomorrow) with their
  optimized lines, 2 recurring routes, fuel and other expenses, daily pre-trip inspections (one failed), service
  records and reminders, and a few messages. Every page of the company dashboard and the Reports tabs show data.
- **It's a snapshot.** Times are relative to when it ran, so the "last 7 days" empty out as days pass, and resolved
  alerts are deleted 30 minutes after resolving like any other. Run it with `--reset` shortly before a demo.
- **Figbloom platform:** it is registered the way the backfill does it (`PUT` organization with `status: active`,
  `backfill: true`, then the tenant), then queued in `PlatformSyncQueue` like a normal registration. So it appears in
  the console as active, and with `PLATFORM_DECISIONS_ENABLED` on the platform's answer can't turn it back to pending.
  If the console has already decided otherwise (e.g. suspended it), that decision stands (and, with decisions on, is
  applied here too). If the platform can't be reached while decisions are on, it isn't queued (it would arrive
  pending): run the script again.
- **Safety:** it only touches the company with that slug, and refuses one it didn't create. `--reset` keeps the
  company row (same id, so the same platform record) and the given owner (and their password); everything else in
  the demo company is deleted and recreated. It prints the company id and counts, never a password.

---

## Security Notes (for later phases)

- Passwords must be hashed (bcrypt/argon2) — never stored in plain text
- JWT access tokens should be short-lived, paired with longer-lived refresh tokens
- Every database query must be scoped by `company_id` (tenant isolation) — enforced at the query layer, not just the UI
- The location-ping ingestion endpoint should eventually use a separate device API key rather than user JWTs, since GPS trackers aren't logged-in users
- Rate limiting should be applied to login endpoints to slow brute-force attempts

---

## Development Roadmap

**Phase 1 — Core Foundation** *(in progress)*
- [x] Express + PostgreSQL connection proven
- [ ] Next.js frontend scaffolded
- [ ] Authentication (JWT, role-based: Platform Owner, Company Owner, Admin, Driver)
- [ ] Multi-tenant database schema (companies, users, vehicles)
- [ ] Vehicle CRUD (backend + frontend UI)
- [ ] Live GPS tracking ingestion pipeline
- [ ] Trip history logging

**Phase 2 — Operational Features**
- [ ] Real-time map updates (Socket.IO)
- [ ] Distance & ETA calculation
- [ ] Real-time alerts (speeding, idle, offline)
- [ ] Nearby vehicle search

**Phase 3 — Advanced Logic**
- [ ] Geofencing (circle & polygon zones)
- [ ] Driver performance scoring
- [ ] Company-level & platform-level analytics dashboards

**Phase 4 — Intelligence Layer**
- [ ] Driver behaviour analysis (harsh braking/acceleration)
- [ ] AI-assisted anomaly detection

**Phase 5 — Mobile Expansion**
- [ ] Driver mobile application, integrated with existing backend APIs


















