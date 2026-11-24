# NiJibu — Security Checklist and Finding Register

Audit date: 2026-11-12 · Branch audited: `feature/customer-flow` (working tree, including uncommitted hex-grid changes). The `main` branch was not checked out; see the limitations in `architecture-audit.md` §1.
Nothing in this document is legal certification. No fix has been applied; every recommendation awaits owner approval.

## How to read this file

Status legend:

| Status | Meaning |
|---|---|
| **Verified** | The control exists and I confirmed it by reading the code and/or a read-only runtime check. "Verified" does not mean "exploit-tested". |
| **Failed** | The control is missing or defective, evidenced in code or catalog. A matching finding ID explains it. |
| **Not implemented** | The capability does not exist (not necessarily a defect; may be a business decision). |
| **Requires runtime verification** | The code suggests a result but it was not executed, or it depends on the deployment, Selcom sandbox, or production configuration. |
| **Not applicable** | Does not apply to this system. |

Rules I applied: no issue is called a "confirmed exploit" unless it was executed. Everything marked **Failed** below was established by reading source or by a read-only catalog query against the local dev database; none was exploited. The test suite and any DB-writing check were deliberately not run (see §K).

---

## Checklist

### A. Authentication and account security

| # | Control | Status | Evidence / what is missing |
|---|---|---|---|
| A1 | Passwords hashed with bcrypt, length 8–72 enforced | **Verified** | `routes/auth.js` (cost 10), `adminStaff.js` and `scripts/create-admin.js` (cost 12). No breached-password or complexity check (Low). |
| A2 | JWT algorithm pinned (HS256), `sub` + `tv` claims, expiry | **Verified** | `middleware/auth.js authenticate()` uses `algorithms:['HS256']`; `lib/token.js`. Default lifetime is 7 days (see F-12). |
| A3 | Token revocation | **Verified** | `token_version` compared on every request; incremented on logout, password change/reset, and staff edits. Disabled and unverified users are rejected. |
| A4 | JWT secret strength validated at start-up | **Failed** | `server.js` checks only that `JWT_SECRET` exists. No minimum length or entropy check (F-19). Local secret is 64 chars (value not displayed). |
| A5 | OTP entropy / storage / expiry / single-use | **Verified** | `services/otp.js`: `crypto.randomInt`, HMAC-SHA256 keyed by `JWT_SECRET` and purpose, 10-minute TTL, deleted after use, timing-safe compare. |
| A6 | OTP attempt limit | **Verified (with caveat)** | 5 attempts per code, then code deleted. The counter is a read-then-increment, not atomic (F-20). |
| A7 | Concurrent OTP verification races | **Requires runtime verification** | Static reading shows a window; the per-phone limiter (10/15 min) bounds it in a single instance. Not executed (F-20). |
| A8 | Resend cooldown, SMS failure handling | **Verified** | 60 s cooldown; failed send resets the cooldown and returns `502 OTP_SEND_FAILED`. In `OTP_DELIVERY=console` or `MESSAGING_MODE=off` no SMS is sent and the API still reports success (F-01). |
| A9 | Account enumeration | **Failed (partial)** | `/login`, `/forgot`, `/resend`, `/verify`, `/admin-login` answer uniformly and equalise timing with a dummy hash. `/register` returns `409 PHONE_TAKEN` for verified numbers (F-20). |
| A10 | Brute-force protection / rate limiting | **Failed** | In-memory limiter keyed by `req.ip` and by phone; no `trust proxy`; per-phone key allows targeted lockout; resets on restart; not shared across instances (F-09). Behaviour behind a proxy: **Requires runtime verification**. |
| A11 | SMS pumping / cost abuse | **Failed** | `/register` to many distinct numbers costs one SMS each; limit is only 100 requests / 15 min / IP; no CAPTCHA or per-destination-prefix cap (F-20). |
| A12 | Password reset logs out all devices | **Verified** | `/reset` increments `token_version`; separate code namespace for reset vs sign-up. |
| A13 | Password change needs current password | **Verified** | `routes/me.js POST /password`, limiter 5 per 15 min per user, rotates token. |
| A14 | Admin login restricted to staff | **Verified** | `/admin-login` requires staff role, verified phone, not disabled; generic error. |
| A15 | Admin MFA / lockout / server-side logout | **Not implemented** | No MFA. Admin "logout" only clears `sessionStorage` (F-12). |
| A16 | Account deletion requires password | **Verified** | `routes/me.js DELETE /`. |
| A17 | Account deletion preserves financial and dispute records | **Failed** | Hard `DELETE` with cascading FKs (confirmed in catalog) (F-02). |
| A18 | Account deletion blocked while jobs/payments/payouts are open | **Not implemented** | No pre-check (F-02). |
| A19 | Worker can delete account in the app | **Not implemented** | No UI/endpoint wiring in NiJibu-Worker; backend would return 500 for a worker with history (F-02, F-17). |
| A20 | Ability to suspend a customer or worker | **Not implemented** | `disabled_at` is only settable for staff via `PATCH /admin/staff/:id`. No admin action disables a fraudulent customer/worker. Business decision. |

### B. Authorization (IDOR/BOLA and function-level)

| # | Control | Status | Evidence / what is missing |
|---|---|---|---|
| B1 | Request ownership (view / cancel / confirm / pay) | **Verified (code)** | `loadView` returns null for non-participants; `cancelRequest`, `confirmWork`, `payRequest` filter on `customer_id`/provider join. No automated negative tests for cross-user access were found; **Requires runtime verification** with two accounts. |
| B2 | Provider stage transitions | **Verified** | `moveStage` joins `provider_profiles.user_id` and uses guarded `UPDATE … WHERE status IN (…)`. |
| B3 | Offer accept/decline ownership and races | **Verified** | `acceptOfferOnce`: transaction, row locks, guarded update, deadlock retry; covered by a test with concurrent accepts (flow.test.js). |
| B4 | Admin gate | **Verified** | `app.js` requires staff role; `routes/admin.js` allowlist for `support`; default deny for everything else. |
| B5 | Support role cannot touch money | **Failed** | `POST /admin/complaints/:id` is allowed for `support` and can trigger payout resend/release (F-06). `/admin/people/:id` returns unmasked payout numbers to support (F-33). |
| B6 | Role escalation / mass assignment | **Verified** | Only superadmin staff routes and the CLI script change `role`; profile/settings endpoints whitelist fields. |
| B7 | Provider-only endpoints require verification | **Failed (partial)** | `requireProvider` guards offers, online, location, jobs, stages. `PUT /api/provider` and `PUT /api/provider/payout` only require login (F-07). |
| B8 | Complaint authorization | **Verified** | Participant-only, 7-day window, one active per user per request (partial unique index). |
| B9 | Payout/payment visibility | **Verified** | Customers see status/amount only; workers see their own fee/payout; fee split visible to provider side only. |
| B10 | Legacy `/api/users` | **Verified (superadmin only)** | Scaffold route inserts users without phone/password (F-30). |
| B11 | Every superadmin-only route rejects `support` (runtime) | **Requires runtime verification** | Partly covered by `staff.test.js`; not run. |

### C. HTTP and API security

| # | Control | Status | Evidence / what is missing |
|---|---|---|---|
| C1 | Input validation | **Verified (with gaps)** | Explicit validation on almost all routes. Gap: `Number(req.params.requestId)` → NaN → SQL error → 500 in provider payment routes (F-32). |
| C2 | SQL injection | **Verified** | Knex bindings throughout. Raw SQL interpolates only server constants or integer-validated ids (`adminSeries.js`) — fragile pattern (F-27). No user string reaches an identifier. |
| C3 | XSS (admin) | **Verified** | React escaping; no `dangerouslySetInnerHTML`/`innerHTML` in admin or apps (grep). No CSP on the admin host (deployment-dependent). |
| C4 | CORS | **Verified** | Closed unless `CORS_ORIGINS` is set; no credentials mode. The allowed list is never validated for `*`. |
| C5 | Security headers | **Verified (API)** | `helmet()` defaults. HSTS only meaningful over HTTPS: **Requires runtime verification** at the real edge. |
| C6 | Request body limits | **Verified** | `express.json({limit:'10kb'})`; avatar upload 5 MB, 1 file. |
| C7 | File upload hardening | **Verified (with caveat)** | Re-encoded to 512×512 JPEG, EXIF stripped, pixel cap, random filenames. MIME is client-declared; decoder runs on any detected format; `sharp` has a high-severity advisory (F-24). |
| C8 | Error disclosure | **Verified** | Generic 500; only `HttpError` messages are exposed. |
| C9 | HTTP method handling | **Verified** | Express 5 router; unknown → JSON 404. |
| C10 | Proxy trust / client IP | **Failed** | No `app.set('trust proxy', …)`; limiter and webhook limiter use `req.ip` (F-09). |
| C11 | Resource exhaustion | **Failed (partial)** | No cap on SSE/Socket.IO connections; location socket events not throttled; reconcile loop unbounded (F-13, F-31). |
| C12 | Webhook authenticity | **Verified (design)** | Secret in URL compared in constant time; the message body is never trusted; status is re-queried from Selcom. Selcom's own signature/IP allowlisting is not used; token travels in the URL (F-22). **Requires Selcom sandbox**. |

### D. Real-time (Socket.IO)

| # | Control | Status | Evidence / what is missing |
|---|---|---|---|
| D1 | Token verified at connection | **Verified** | `realtime.js io.use` calls the same `authenticate`. |
| D2 | User room isolation | **Verified** | Server joins `user:{id}` from the verified token only. |
| D3 | Request room membership | **Verified** | `request:join` re-checks customer/assigned-provider in the DB. |
| D4 | Provider location authorization | **Verified** | Only the assigned provider, only while `on_the_way`; lat/lng validated. |
| D5 | Event validation | **Verified (location) / Not implemented (rate)** | No per-socket/per-user rate limit; each event writes to DB (F-13). |
| D6 | Connection limits | **Not implemented** | (F-13). |
| D7 | Revocation of live sockets | **Failed** | Token checked only at handshake; password reset/logout/disable does not drop open sockets (F-13). |
| D8 | Data leakage between parties | **Verified** | Status payload contains only ids/status/time; offers omit phone and exact point until accept. |

### E. Financial integrity

| # | Control | Status | Evidence / what is missing |
|---|---|---|---|
| E1 | Customer job payment cannot be charged twice | **Verified (design) / Requires runtime verification** | `payments.request_id` is UNIQUE; a retry only proceeds through `UPDATE … WHERE status='failed'`. Order id `NJP{payment}A{attempts}` is unique per attempt. Not concurrency-tested. |
| E2 | Registration fee cannot be charged twice | **Failed** | No uniqueness/lock; check-then-insert (F-04). |
| E3 | Payout cannot be sent twice (`sendPayout`) | **Failed** | Read-then-act, no claim/`processing` state, no idempotency key; admin "resend" forces a sent payout back to `failed` (F-03). Latent while Selcom payout is unbuilt. |
| E4 | Manual payout (`markPayoutSent`) cannot double-complete | **Verified** | Atomic `UPDATE … WHERE status <> 'sent'`; only one caller notifies. |
| E5 | Transaction boundaries | **Failed** | Payment and payout writes are separate autocommit statements; crash between "paid" and `sendPayout` leaves a paid payment with no payout row and nothing re-drives it (F-11). |
| E6 | Idempotency keys | **Not implemented** | Provider-side idempotency only through unique order ids for collections; none for payouts. |
| E7 | Provider order references | **Verified (partly)** | Unique per attempt; `payments.reference` has a **non-unique** index. |
| E8 | Status reconciliation | **Failed (partial)** | `reconcilePending` polls only the *current* reference of *pending* payments (F-05). |
| E9 | Late success after TIMEOUT/failed | **Failed** | Closed payments are never re-checked; only a webhook produces a log line, and registration fees log nothing (F-05). |
| E10 | Payment ↔ request association | **Verified** | Via `payments.request_id` UNIQUE and attempt rows. |
| E11 | Commission calculation and rounding | **Verified (arithmetic)** | `split()`: `fee=round(amount*pct/100)`, `payout=amount−fee`; checked with 5 amounts (sum always equals amount). Config unvalidated: 130% gives a negative payout; non-numeric gives NaN (F-28). |
| E12 | Amount bounds / overflow | **Verified** | Integer 15,000–5,000,000 TZS; columns are int4 (max ≈ 2.1 bn). |
| E13 | Amount verified against provider response | **Not implemented** | `selcom.status()` ignores the amount reported by Selcom (F-22). |
| E14 | Webhook authenticity | **Verified (design)** | See C12. |
| E15 | Mock mode cannot reach production | **Failed** | Selected by `NODE_ENV !== 'production'` or explicit env var; no guard (F-01). |
| E16 | Manual payout authorization | **Failed (partial)** | Superadmin-only (good) but unaudited (no actor), no four-eyes, any text ≥3 chars is a valid "reference" (F-08). |
| E17 | Refunds / reversals | **Not implemented** | No refund code path anywhere. |
| E18 | Duplicate transaction references | **Failed** | No unique constraint on `payouts.reference` or `payments.reference` (F-28). |
| E19 | Financial record deletion/modification | **Failed** | Cascades (F-02); retry overwrites payment row fields (reference/failure/phone); history kept only in `payment_attempts`, which cascades too. |
| E20 | Auditability | **Failed** | No audit table; no actor columns on payouts (catalog-verified) (F-08). |
| E21 | Selcom payouts implemented? | **Not implemented** | `paymentProvider.payout()` throws `NOT_BUILT` in `selcom` mode, so every real payout lands as `failed/NOT_BUILT` until paid by hand. |
| E22 | Admin financial reports correct | **Requires runtime verification** | Queries read-only superadmin-gated; numbers not reconciled against ledger data. |

### F. Provider verification and marketplace rules

| # | Control | Status | Evidence / what is missing |
|---|---|---|---|
| F1 | Registration fee is intended to equal verification | **Requires owner decision** | `registrationFee.activate()` sets `verified` on payment; `/provider/apply` says "pending until fee or admin approves". Both paths exist (F-14). |
| F2 | Admin approve / reject exists | **Verified** | `POST /admin/providers/:id/verify|reject`, superadmin only. |
| F3 | A rejected provider can re-verify by paying | **Failed (edge)** | `activate()` overrides `rejected` if `registered_at` is null (F-14). |
| F4 | Customer can become a provider without identity checks | **Verified (current behaviour)** | Any logged-in user: pay 1,000 TZS → `verified`. NIDA removed. Business decision (F-14). |
| F5 | Unverified user cannot receive offers/go online | **Verified** | `requireProvider` + `findCandidates` filter `verification_status='verified'`. |
| F6 | Location freshness and online state | **Verified** | 5-minute freshness; the tick turns stale providers offline. Location is self-reported and spoofable (F-15). |
| F7 | Offer expiry | **Verified** | 45 s TTL, re-offer once, widen 3→5→10 km, give up after 5 min. |
| F8 | Multiple active jobs | **Verified** | `MAX_ACTIVE_JOBS` (default 3) under a locked provider row. DB index replaced by app-level limit. |
| F9 | Price agreed by both sides | **Failed** | Provider sets price alone at `start`; customer cannot refuse after start (F-15). |
| F10 | Presence proof at start/complete | **Not implemented** | Only `arrived` is proximity-checked and only if provider location is non-null (F-15). |
| F11 | Completion confirmation | **Verified** | Customer must confirm before paying; payout waits for open customer complaint. |
| F12 | Cancellation | **Verified** | Guarded transitions; reasons required once a worker is involved. |

### G. Database and data integrity

| # | Control | Status | Evidence / what is missing |
|---|---|---|---|
| G1 | Foreign keys on money tables | **Verified** | Catalog shows FKs for all relationships. |
| G2 | Cascade rules protect financial history | **Failed** | `requests.customer_id→users CASCADE`, `payments.request_id→requests CASCADE`, `payouts.payment_id→payments CASCADE`, `payment_attempts→payments/requests CASCADE`, `complaints→requests CASCADE` (F-02). |
| G3 | Provider deletion behaviour | **Failed** | `requests.provider_id`, `payments.provider_id`, `payouts.provider_id` are NO ACTION, so deleting a provider with history raises an FK error → generic 500; it cannot complete (F-02). |
| G4 | Unique constraints | **Verified (partly)** | One payment per request, one payout per payment, one open request per customer, one provider profile per user, one complaint in progress. Missing: unique `registration_fees` per paid phone, unique references (F-04, F-28). |
| G5 | CHECK constraints / enums | **Not implemented** | Zero CHECK constraints on `payments`, `payouts`, `registration_fees`, `requests` (catalog) (F-28). |
| G6 | Indexes | **Verified** | Present for status, provider/time, reference. |
| G7 | Migrations apply on dev DB | **Verified** | `knex migrate:status`: all 26 applied; none pending. |
| G8 | Migration reproducibility from an empty DB | **Requires runtime verification** | Not run (would need a scratch database). |
| G9 | Rollback safety | **Failed (partial)** | `20240113` down is a no-op; `20240123_remove_nida` up drops NIDA columns irreversibly; its down restores empty columns. |
| G10 | DB account privileges | **Failed (dev) / Requires runtime verification (prod)** | Dev connection role is a PostgreSQL superuser. Production role unknown. |
| G11 | Seed safety | **Failed** | `seeds/01_users.js` runs `knex('users').del()` (cascades to everything) and inserts a known-password account (F-21). |
| G12 | Orphans / duplicate profiles | **Verified (constraints)** | Unique `provider_profiles.user_id`; orphan scan on real data not run. |
| G13 | Request/payment/payout state consistency | **Failed (partial)** | State is free text without CHECKs; crash windows (F-11). |

### H. Mobile and admin applications

| # | Control | Status | Evidence / what is missing |
|---|---|---|---|
| H1 | Token storage — mobile apps | **Verified** | `expo-secure-store`. |
| H2 | Token storage — admin | **Verified (acceptable)** | `sessionStorage` (cleared on tab close). Exposed to any XSS in the admin origin. |
| H3 | Mobile logout revokes server-side | **Verified** | `authApi.logout` (best effort) then local clear. |
| H4 | Admin logout revokes server-side | **Failed** | Clears local token only (F-12). |
| H5 | Role-based page access (admin) | **Verified (UX only)** | `session.js` mirrors server rules; the server enforces. |
| H6 | HTTPS enforcement in apps | **Failed** | `API_URL` falls back to `http://<dev-host>:3000`; production relies on `EXPO_PUBLIC_API_URL` being set (F-25). |
| H7 | Production flags in the worker app | **Failed** | `TEST_MODE` defaults to true unless `EXPO_PUBLIC_TEST_MODE=false` (F-25). |
| H8 | Permissions configuration | **Failed (customer app)** | `mobile/app.json` configures no location/image-picker permission strings although the code uses them; no iOS bundle id (F-25). Worker permission text still mentions "selfie and ID photo". |
| H9 | WebView hardening | **Verified (partly)** | Customer map has an origin whitelist; injected values escaped for U+2028/9. Worker `MapFrame` loads `uri` with `https://*`. |
| H10 | Worker payout-change step-up (biometric) | **Not implemented** | `expo-local-authentication` is installed and never called (F-07). |
| H11 | Push token handling | **Verified (inactive)** | Apps no longer register push tokens (commit 7c12e34); server endpoint and sender remain (dead code, F-29). |
| H12 | Admin dependencies | **Verified** | `npm audit --omit=dev`: 0 vulnerabilities. |
| H13 | Mobile dependency advisories | **Failed (Medium/Low)** | 10 advisories per app, all transitive via Expo CLI/tooling (F-24). |

### I. Privacy and data protection

| # | Control | Status | Evidence / what is missing |
|---|---|---|---|
| I1 | Data minimisation | **Failed (partial)** | Exact customer coordinates in `requests`, `search_logs`, `search_misses`, logs; provider coordinates stored continuously (F-16, F-26). |
| I2 | Retention / purge policy | **Not implemented** | No retention job anywhere (grep) (F-17). |
| I3 | Consent / privacy notice | **Failed (partial)** | Terms checkbox exists; no privacy policy, purposes, or third-party disclosures in the repo (F-17). |
| I4 | Data subject access / export | **Not implemented** | (F-17). |
| I5 | Deletion/erasure | **Failed** | Customer deletion destroys records that should be retained; worker cannot delete (F-02, F-17). |
| I6 | NIDA data after feature removal | **Failed** | `backend/private/nida/` holds 34 image files locally (gitignored, content not opened). Production state unknown (F-10). |
| I7 | Third-party transfers | **Failed (disclosure)** | Coordinates go to the public OSRM demo server by default; queries to OSM/Google; phone numbers to Africa's Talking/Meta; push via Expo (F-18). |
| I8 | Location exposure to other users | **Failed (partial)** | Any user can query availability at any coordinate and receive ~100 m-blurred pins of online providers (F-16). Provider/customer phone visibility persists after completion. |
| I9 | Sensitive data in logs | **Failed (partial)** | OTP printed in console mode; customer lat/lng and phone numbers logged (F-26). |
| I10 | Payout numbers | **Failed (partial)** | Plain text in DB; visible unmasked to support staff (F-33). |

### J. Deployment and operations

| # | Control | Status | Evidence / what is missing |
|---|---|---|---|
| J1 | Production vs development behaviour | **Failed** | F-01. |
| J2 | HTTPS / reverse proxy / trusted proxy | **Not implemented** | No documentation or config in repo (F-09, F-31). |
| J3 | Process management / containers | **Not implemented** | Only `npm start`; no PM2/systemd/Docker files. |
| J4 | Structured logging / error reporting / monitoring | **Not implemented** | `console.*` only (F-31). |
| J5 | Backups and restore | **Not implemented** | Nothing in repo; **Requires owner/infra confirmation**. |
| J6 | Payment reconciliation scheduling | **Failed (partial)** | In-process `setInterval`, per instance, no overlap guard (F-31). |
| J7 | Health checks | **Verified** | `GET /health` pings the DB. No readiness vs liveness split. |
| J8 | Graceful shutdown | **Failed (minor)** | Force `process.exit(0)` after 2 s; DB pool not destroyed. |
| J9 | CI/CD | **Not implemented** | No workflows. |
| J10 | Deployment documentation | **Not implemented** | No root README or runbook (F-29). |

### K. Testing and DevSecOps — what actually ran

| # | Check | Result |
|---|---|---|
| K1 | Backend syntax check (`node --check` on all 99 files: 59 `src`, 11 `test`, 26 `migrations`, 2 seeds, 1 script) | **Executed — passed** |
| K2 | Backend automated tests (`npm test`) | **Not executed.** The suite connects to the database in `backend/.env` (the developer database) and inserts/deletes rows. Running it would modify records, which the audit forbids. Needs an isolated test database (F-23). |
| K3 | Admin lint (`eslint .`) | **Executed — passed, no findings** |
| K4 | Admin production build | **Executed — passed** (output sent to the scratchpad, not the repo) |
| K5 | Mobile / Worker lint, build, tests | **Not executed — none defined** (no lint config, no scripts) |
| K6 | `npm audit --omit=dev` backend | **Executed — 1 high** (`sharp`/libvips/libheif) |
| K7 | `npm audit --omit=dev` admin | **Executed — 0** |
| K8 | `npm audit --omit=dev` mobile and worker | **Executed — 10 each** (1 low, 7 moderate, 2 high; all transitive in Expo tooling and `zod`/`node-forge`/`glob`) |
| K9 | Migration status | **Executed — all applied** (local dev DB; read-only) |
| K10 | Catalog inspection (FKs, indexes, CHECKs, audit tables, DB role) | **Executed — read-only session** |
| K11 | Secret scan (tracked files + all git history for `.env`, keys, tokens, JWT-shaped strings) | **Executed — no secrets found.** `.env` is gitignored and never committed. |
| K12 | Circular dependency scan (custom script, no new dependency) | **Executed — 0 top-level cycles**, but 21 inline `require()` calls conceal cycles (e.g. `payments ↔ complaints`). |
| K13 | `split()` rounding evaluation (pure function, no DB) | **Executed** |
| K14 | Test coverage review | Tests exist (54 test cases across 11 files) for flow, jobs, services, money, complaints, SMS, Selcom mock, staff roles. **No tests** for: concurrent payout, duplicate registration fee, account deletion, OTP brute force/concurrency, cross-user IDOR matrix, socket revocation, support-role payout resend, NODE_ENV production guard. |

---

# Finding Register

Severity key: **Critical** = can lose or mis-state money or destroy records in ordinary operation, or leaves production wide open; **High** = serious money/privacy/authorization weakness needing an unusual but realistic trigger; **Medium** = meaningful weakness or missing control; **Low** = hygiene.
Evidence labels: **[code]** = read in source; **[catalog]** = read-only DB catalog query on the local dev DB; **[run]** = executed. No finding below was exploited.

---

### F-01 — Mock payments, console OTP and dev DB are selected by `NODE_ENV` and nothing stops them in production · **Critical**
- **Where:** `services/paymentProvider.js` (`MODE`), `services/messaging.js` (`mode()`, `sendOtp()`), `services/registrationFee.js` (`status()` mock branch), `db/index.js` / `knexfile.js` (defaults to `development`), `NiJibu-Worker/src/config.js` (`TEST_MODE`).
- **Evidence [code]:** `MODE = process.env.PAYMENTS_MODE || (NODE_ENV==='production' ? 'selcom' : 'mock')`. In mock mode any phone not ending in `0000`/`1111` pays instantly; `registrationFee.status()` marks a pending fee `paid` after 8 s whenever `MODE==='mock'`. `sendOtp` defaults to `console` and prints the code when `NODE_ENV` is not `production`. `PAYMENTS_MODE=mock` is honoured even when `NODE_ENV=production`.
- **Explanation:** The only safeguard is one environment variable on a deployment I cannot see. The failure is silent: the app works, nobody is charged.
- **Scenario:** The service is started under a process manager without `NODE_ENV=production`. A customer's job is "paid" with no money collected, a payout shows "sent", and a customer who registers as a worker is verified for free after 8 seconds. OTP codes appear in the server log instead of being sent by SMS.
- **Impact:** Direct revenue loss; fraudulent providers; total bypass of fee-as-verification; OTP codes in logs.
- **Recommendation:** Fail-closed start-up validation: refuse to boot unless `NODE_ENV` is explicitly one of `production|development|test`; in `production` refuse `PAYMENTS_MODE=mock`, `OTP_DELIVERY=console`, `MESSAGING_MODE∈{off,console}`; require Selcom variables, webhook token, and a strong `JWT_SECRET`. Make the dev-only branches in `registrationFee.status()` depend on an explicit `ALLOW_MOCK_PAYMENTS` flag. Default the worker `TEST_MODE` to false.
- **Regression test:** Boot the app with `NODE_ENV=production` plus each forbidden setting and with `NODE_ENV` unset in a "production-like" run; assert a clear start-up failure each time.
- **Verification status:** Behaviour follows from code; actual deployment settings **require runtime verification**.

### F-02 — Deleting an account cascades through requests, payments, payouts and complaints; provider deletion fails · **Critical**
- **Where:** `routes/me.js` (`DELETE /` → `db('users').where(...).del()`); migrations `20240105` (requests), `20240110` (payments/payouts), `20240115` (payment_attempts), `20240116` (complaints).
- **Evidence [catalog]:** `requests.customer_id→users CASCADE`; `payments.request_id→requests CASCADE`; `payouts.payment_id→payments CASCADE`; `payment_attempts.payment_id/request_id CASCADE`; `complaints.request_id CASCADE`, `complaints.from_user_id CASCADE`; `provider_profiles.user_id→users CASCADE`; but `requests.provider_id`, `payments.provider_id`, `payouts.provider_id` are NO ACTION.
- **Explanation:** One `DELETE FROM users` removes every request, payment record, payment attempt, payout record, and complaint belonging to that customer. For a provider with any history the same statement hits an FK violation and returns a generic 500, so the worker can neither delete nor be deleted. There is no check for open jobs, pending payments, or unpaid payouts.
- **Scenario A:** A customer with a pending Selcom payment deletes the account; the `payments` row disappears; the later webhook finds nothing; the money was taken and the worker's payout row is gone. **Scenario B:** A customer who lost a dispute deletes the account and the complaint, payment and payout evidence vanish. **Scenario C:** A worker's "delete account" fails with a 500.
- **Impact:** Loss of accounting and dispute evidence; money stranded; probable conflict with record-keeping duties; broken erasure right for workers.
- **Recommendation:** Replace hard delete with anonymisation (blank name/email/phone-hash, disable login, keep financial rows); change FKs on money tables to RESTRICT; block deletion while a request is active, a payment is pending, or a payout is unsettled; define a retention period for records that must be kept.
- **Regression test:** Create customer → completed job → paid payment → payout; delete the account; assert payment, payout, attempts and complaint rows still exist and personal fields are anonymised. Same for a worker (must succeed, not 500). Delete with an open request / pending payment must return 409.
- **Verification status:** FK graph confirmed on the dev DB; actual deletion was not executed.

### F-03 — `sendPayout()` is not concurrency-safe and "resend" re-pays a payout already marked sent · **High** (becomes **Critical** when Selcom payouts go live)
- **Where:** `services/payments.js` `sendPayout()`, `markPayoutSent()`; `services/complaints.js` `answer()` (`resend`); `routes/admin.js` `/payouts/:id/retry`; `routes/providerProfile.js` `PUT /payout`.
- **Evidence [code]:** `sendPayout` does `SELECT payout` → `if status==='sent' return` → `provider.payout(...)` → unconditional `UPDATE … SET status='sent'`. No lock, no `processing` state, no idempotency key. Callers that can run it at the same time: `settle()` (webhook and the 20 s poll), `payRequest()`, admin retry, worker saving payout details (loops over all pending/failed payouts), complaint resolution. `complaints.answer` with `resend:true` first sets the payout to `failed` and then calls `sendPayout`, overriding the `sent` guard. By contrast `markPayoutSent` uses an atomic `UPDATE … WHERE status<>'sent'` and is safe.
- **What is live today:** In `selcom` mode `provider.payout()` throws `NOT_BUILT`, so no external money moves automatically; the double-send risk is real in `mock` mode (staging) and becomes real money the day the payout API is connected. Also: a crash after the external call but before the DB update leaves the payout `failed` and the next retry pays again.
- **Scenario (once live):** Customer pays; the webhook and the poll settle at the same time, or an admin double-clicks Retry, or the worker saves a new payout number while a retry runs; two `provider.payout` calls go out for one payout record.
- **Impact:** Duplicate disbursements; direct loss.
- **Recommendation:** Claim before calling: `UPDATE payouts SET status='processing', attempt_ref=<uuid> WHERE id=? AND status IN ('pending','failed')`; proceed only if one row changed; use that reference as the provider idempotency key; finalise with a conditional update; add a reconciliation job for stale `processing`. Remove the "force to failed then resend" path; resend only after the provider confirms non-delivery, with an explicit reason and actor.
- **Regression test:** Fire N parallel `sendPayout(sameId)` against the mock provider; assert exactly one provider call and one `sent`. Resolving a worker complaint with `resend` on a `sent` payout must be refused unless reversal is confirmed.
- **Verification status:** **Requires runtime verification** (not executed). **Requires Selcom sandbox** for the real payout contract.

### F-04 — Registration fee can be charged twice · **High**
- **Where:** `services/registrationFee.js` `pay()`; table `registration_fees` (no unique/exclusion constraint).
- **Evidence [code][catalog]:** `pay()` reads "already paid", then "pending for same phone + pay_phone", then inserts and calls `provider.collect`. There is no lock and no DB uniqueness. The "waiting" check also requires the same `pay_phone`, so a second tap with a different pay number starts a second collection. Rate limit is 20 per 10 min per user.
- **Scenario:** Double tap or retry on a flaky network → two rows, two USSD prompts; the worker approves both; both settle `paid`.
- **Impact:** Customer-visible double charge on a non-refundable fee; no refund mechanism exists (E17).
- **Recommendation:** Per-user advisory lock or a partial unique index (e.g. one `pending` row per user, one `paid` row per user) and make the insert the claim; derive the user from `user_id` instead of the phone string.
- **Regression test:** 10 parallel `POST /registration/pay` for one worker produce one `registration_fees` row and one provider call.
- **Verification status:** **Requires runtime verification**.

### F-05 — A payment that succeeds after we closed it is never recovered, and old attempts are never polled · **High**
- **Where:** `services/payments.js` `settle()`, `onProviderNotice()`, `reconcilePending()`, `payRequest()`; `services/registrationFee.js` `settle()`.
- **Evidence [code]:** `reconcilePending` iterates only `payments.status='pending'` and polls only the current `payments.reference`. After 10 minutes it closes the row as `failed/TIMEOUT`. `settle` matches only `status='pending'` rows. A retry clears `reference` and writes a new order id, so an earlier attempt is no longer polled. If the customer approves the prompt late, Selcom reports COMPLETED, but the row is already `failed`; `onProviderNotice` only prints `console.error("MONEY RECEIVED …")` for job payments; `registrationFee.settle` logs nothing. `payRequest` also marks a payment `failed` when the second Selcom call times out although the order exists. `selcom.status()` maps every unrecognised state to `failed`.
- **Scenario:** The customer is slow, the payment times out, the customer retries and pays (new order). The first prompt is approved afterwards: the customer is charged twice, nothing flags it except a log line, and no refund path exists. For a registration fee the worker is charged but never activated.
- **Impact:** Double charges, stranded customer money, unreconciled provider balance, support load.
- **Recommendation:** Add a non-terminal `unknown/late_paid` handling: poll every attempt for a grace window beyond the timeout; on late success either settle (if the request is still unpaid) or create a `needs_refund` record with an alert; persist a ledger entry per provider event; treat unknown statuses as `pending`, not `failed`; write a durable "money received for a closed payment" row instead of a console line.
- **Regression test:** With the Selcom mock: pending → timeout → provider reports COMPLETED → assert payment becomes paid or a `needs_refund` record exists; second attempt after timeout, first attempt approved late → exactly one paid and one refund-needed.
- **Verification status:** **Requires Selcom sandbox** to learn real status vocabulary and timing; the code path is established by reading.

### F-06 — Customer-care (`support`) role can trigger and release payouts via complaint answers · **High**
- **Where:** `lib/roles.js` `SUPPORT_ALLOWED` (`['POST', /^\/complaints\/\d+$/]`); `routes/admin.js` `POST /complaints/:id`; `services/complaints.js` `answer()`.
- **Evidence [code]:** The route passes `resend: req.body?.resend === true`. `answer()` with `resend` on a payout complaint resets the payout to `failed` and calls `sendPayout`; resolving or rejecting a customer complaint calls `sendPayout` for the paid payment, i.e. releases the hold. The documented role description says support has "no money".
- **Scenario:** A support agent (or a stolen support token) resolves a customer's complaint with `resend:true`, or closes it as rejected, releasing the worker's money; or re-sends a payout.
- **Impact:** Privilege boundary between customer care and finance is not real; together with F-03, a payout can be duplicated by a low-privilege account.
- **Recommendation:** Split "answer complaint" from "release/resend payout"; make payout release and resend superadmin-only with a recorded actor and reason.
- **Regression test:** As `support`, `POST /api/admin/complaints/:id` with `resend:true` and with status `resolved` on a held payout must not change any payout; as superadmin it must.
- **Verification status:** Code path confirmed; **requires runtime verification**.

### F-07 — Payout destination can be changed without step-up, by any logged-in user, and immediately triggers payments · **High**
- **Where:** `routes/providerProfile.js` `PUT /payout`; `NiJibu-Worker` (`expo-local-authentication` installed, never invoked).
- **Evidence [code]:** The route only needs `requireAuth` (not `requireProvider`), has no rate limit, no password/OTP re-entry, no cool-down, no notification to the old number, and then calls `sendPayout` for all of that worker's `pending`/`failed` payouts. `sendPayout` reads the number from the profile at send time.
- **Scenario:** An attacker with a stolen token (or an unattended unlocked phone) changes the payout number and receives every waiting payout; the genuine worker is told nothing.
- **Impact:** Redirected earnings; disputes that cannot be resolved without an audit trail (F-08).
- **Recommendation:** Require recent password or OTP confirmation; apply a cool-down (e.g. 24 h before the new number can receive money); send an SMS to the old and new numbers; log old/new values with actor; apply `requireProvider`; rate-limit; snapshot the destination on the payout row at settlement time.
- **Regression test:** Changing the number without a fresh OTP is rejected; a change triggers a notification and does not release payouts before the cool-down.
- **Verification status:** Confirmed by reading; **requires runtime verification**.

### F-08 — No audit trail for financial or administrative actions · **High**
- **Where:** `routes/admin.js` (`payouts/:id/retry`, `mark-sent`, providers verify/reject), `routes/adminStaff.js`, `services/payments.js`.
- **Evidence [catalog]:** No table with "audit" in its name; `payouts` has no actor columns (`admin_id/marked_by/created_by` absent). `payments` rows are updated in place on retry. Complaints do record `admin_id`, the only partial exception.
- **Scenario:** A payout is marked "sent" with an invented reference, or a provider is verified/rejected, or a staff role is changed; nobody can later prove who did it or what the previous value was.
- **Impact:** Internal fraud cannot be detected or proven; disputes with workers unresolvable; weak accounting evidence.
- **Recommendation:** Append-only `audit_log` (actor, role, action, entity, before/after, IP, time) written in the same transaction as each sensitive change; actor columns on payouts; make `payments`/`payouts` state changes insert-only ledger events.
- **Regression test:** Every admin mutation endpoint creates exactly one audit row with the actor id; the audit table rejects updates/deletes (privileges or trigger).
- **Verification status:** Catalog-verified absence.

### F-09 — Rate limiting is IP-keyed with no proxy configuration, in-memory, and lockable per victim · **High**
- **Where:** `middleware/rateLimit.js`; `routes/auth.js` (IP + per-phone keys); `routes/webhooks.js`; `app.js` (no `trust proxy`).
- **Evidence [code]:** `key: req.ip`. Without `trust proxy`, behind any reverse proxy or load balancer `req.ip` is the proxy's address for every client. Counters are in a process-local `Map` (reset on restart; not shared across instances). The per-phone key is `path:phone`, so anyone can exhaust a victim's login/forgot/verify budget (10 per 15 min).
- **Scenario 1 (availability):** All customers appear to come from one address; after 100 auth calls in 15 minutes nobody can log in or register. **Scenario 2:** If someone later sets `trust proxy` to `true`, clients can spoof `X-Forwarded-For` and bypass IP limits. **Scenario 3:** An attacker sends 10 bad logins/hour for a victim's number to keep them locked out of `/login` and `/forgot`.
- **Impact:** Self-inflicted outage at modest scale or trivial targeted denial of service; reduced brute-force protection when scaled out.
- **Recommendation:** Set the exact proxy hop count; use a shared store (Redis/Postgres) for counters; combine IP + account keys with progressive back-off rather than hard lock; add alerting on repeated failures.
- **Regression test:** With `trust proxy=1`, requests with different `X-Forwarded-For` from the proxy are limited per client; a single victim phone cannot be locked by requests from other IPs beyond a defined softer limit.
- **Verification status:** **Requires runtime verification** behind the real proxy.

### F-10 — Identity images remain on disk after the NIDA feature was removed · **High** (privacy)
- **Where:** `backend/private/nida/` (34 `.jpg` files), `backend/private/_verify/`; `NiJibu-Worker/app.json` camera text; `NiJibu-Worker/.env.example`.
- **Evidence [run]:** `find backend/private -type f` returned 34 files (names only; I did not open any file). The directory is gitignored. Migration `20240123_remove_nida` dropped the DB columns, not the files. The worker app still declares "camera for your selfie and ID photo".
- **Explanation:** Government-ID/selfie images are special-category-adjacent identity data with no purpose any more and no deletion process.
- **Impact:** Unnecessary exposure if the disk or backup leaks; contradicts data minimisation.
- **Recommendation:** Owner decides retention; securely delete if not legally required; make the deletion part of the NIDA-removal runbook; remove stale camera wording. Confirm whether production holds a copy.
- **Regression test:** Not code; add a start-up/CI check that `private/` is absent and not referenced.
- **Verification status:** Local state verified; production state **unknown**.

### F-11 — A paid payment can exist without a payout row, and nothing repairs it · **Medium**
- **Where:** `services/payments.js` `settle()`, `payRequest()`, `sendPayout()`.
- **Evidence [code]:** The payment is marked `paid` first (own statement), then `sendPayout` creates the payout row. If the process stops between (deploy, crash), no payout row exists. `reconcilePending` handles only `pending`. `sendPayout`'s insert can also throw a unique violation under a race despite "never throws", surfacing after `paid` was committed. The summary report lists only unpaid requests, not paid-without-payout.
- **Impact:** Worker not paid and no alert.
- **Recommendation:** Create the payout row in the same transaction that sets `paid`; add a periodic job that finds `paid` payments with no payout and alerts.
- **Regression test:** Kill between the two steps (inject failure): after recovery exactly one payout exists.

### F-12 — Admin portal session hygiene · **Medium**
- **Where:** `admin/src/App.jsx` (`logout`), `admin/src/session.js`, `routes/auth.js` (`/admin-login`), `lib/token.js`.
- **Evidence [code]:** Admin logout only clears `sessionStorage`; it does not call `/api/auth/logout`, so the 7-day token remains valid. No MFA, no idle timeout, no login alerts, no lockout beyond F-09. Staff creation sets a verified phone and a password chosen by the superadmin with no forced change. Superadmin controls payouts and verification.
- **Scenario:** A superadmin token copied from a shared computer stays usable for up to 7 days after "logout".
- **Impact:** Financial-control account is protected by one factor and long-lived tokens.
- **Recommendation:** Call server logout; short-lived admin tokens (e.g. 15–60 min) with refresh; step-up (OTP) for payouts, staff changes, verification; forced password change on first login.
- **Regression test:** After admin logout the old token returns 401; a payout action without recent step-up is refused.

### F-13 — Socket sessions are not revoked and events are not rate-limited · **Medium**
- **Where:** `lib/realtime.js` (`io.use`, `provider:location`).
- **Evidence [code]:** Authentication happens once at handshake; `token_version` bumps (logout, password reset, staff disable) do not disconnect open sockets. No per-socket event rate limit; each valid `provider:location` performs a DB read and update and a broadcast. No connection cap per user or global; SSE `/admin/events` also unbounded.
- **Impact:** A revoked token continues to receive private events until reconnect; an abusive client can load the database.
- **Recommendation:** Re-validate on an interval or on revoke (emit to `user:{id}` and disconnect); throttle location events (e.g. one per 2–5 s); cap sockets per user.
- **Regression test:** After password reset the existing socket is disconnected within N seconds; flooding location events is throttled.

### F-14 — Paying the registration fee is the verification, with an override edge case · **Medium** (business decision)
- **Where:** `services/registrationFee.js` `activate()`; `routes/provider.js` `/apply` comment; `routes/admin.js` `decide()`.
- **Evidence [code]:** `activate()` creates the profile (if missing) and sets `verification_status='verified'`, `verified_at=now` on payment, or updates an existing profile if `registered_at` is null — even when an admin had set `rejected`. The admin verify/reject endpoints remain; `/apply` states that status stays "pending until the worker pays the fee or an admin approves".
- **Current behaviour (for the owner):** Any registered user can become a verified provider for 1,000 TZS with no identity or skills check (NIDA was removed in migration `20240123`). One person can hold many accounts. I did not invent a KYC requirement; the owner must confirm the intended policy.
- **Recommendation:** Decide whether fee = verification or fee + admin approval; if the latter, change `activate()` to set `registered_at` only; never let a payment override `rejected`; consider device/phone limits.
- **Regression test:** Rejected-then-pays stays rejected; policy-dependent verification status after fee.

### F-15 — Price set unilaterally and presence not proven · **Medium** (marketplace integrity)
- **Where:** `services/requests.js` `moveStage` (`start`, `arrived`, `complete`).
- **Evidence [code]:** The provider supplies `price` (15,000–5,000,000 TZS) at `start`; the customer cannot accept or refuse and cannot cancel after `arrived`; the customer is blocked from new requests until paid (`unpaidJobOf`). The `arrived` proximity check runs only if the provider's stored location is non-null and `ARRIVE_MAX_KM>0`; the position is self-reported. `start`→`complete` has no minimum duration or location check.
- **Impact:** Overcharging, fabricated jobs between colluding accounts to farm payouts, bypass of complaint window if the customer is blocked.
- **Recommendation:** Add customer approval of the price before `in_progress` (or a dispute hold); optional price ceiling per service; basic anomaly flags (very short jobs, repeated pairs).
- **Regression test:** Work cannot start until the customer accepts the quoted price (if adopted).

### F-16 — Provider location can be enumerated by any user; precise coordinates are retained · **Medium** (privacy)
- **Where:** `routes/services.js` `GET /:id/availability`; `search_logs`, `search_misses`, `provider_profiles.lat/lng`.
- **Evidence [code]:** Any authenticated user may pass arbitrary `lat/lng` (30 req/min) and receive up to 30 pins of online providers rounded to 3 decimals (~100 m). Calls are stored with user id and coordinates and nothing deletes them.
- **Impact:** Sweeping the city reveals movement patterns of workers; long-lived search history reveals customer behaviour.
- **Recommendation:** Coarsen further (grid cell or counts only), restrict to the caller's verified location radius, cap sweeps, add a retention limit for logs.
- **Regression test:** Pins differ by at most the declared precision; queries far from the user's last location are refused or aggregated.

### F-17 — Data-protection programme gaps (PDPA 2022 relevant) · **Medium**
- **Evidence [code]:** No retention/purge job (grep); no privacy notice or purposes text, only terms; no data export; no worker deletion UI; counterparts keep seeing each other's phone/name after completion (`loadView`); `message_log` keeps phone numbers; `search_logs`/`search_misses` keep coordinates; complaints keep free-text indefinitely (until cascade).
- **Recommendation (not legal advice):** Define purposes, lawful basis, retention periods per table; a privacy notice shown at sign-up; masked counterpart contact after completion; export/erasure workflow; breach-notification procedure; data-processing agreements with Africa's Talking, Meta, Expo, Selcom. Have counsel confirm obligations including registration and cross-border transfer rules.
- **Regression test:** Retention job deletes rows older than the policy; a deleted user's personal fields are removed from all tables except the retained financial rows.

### F-18 — Customer and provider coordinates are sent to public third-party services by default · **Medium** (privacy)
- **Where:** `lib/route.js` (`OSRM_URL` defaults to `router.project-osrm.org`), `routes/places.js` (Nominatim/Google).
- **Evidence [code]:** The comment says the OSRM demo server is for development only, but it is the default when `OSRM_URL` is unset, including production. Each active job view sends worker and customer coordinates to it.
- **Recommendation:** Self-host or contract a router; disclose in the privacy notice; fail to the straight-line estimate when not configured in production.
- **Regression test:** In `production`, an unset `OSRM_URL` must not call the public host.

### F-19 — Production configuration is not validated at start-up · **Medium**
- **Where:** `server.js`.
- **Evidence [code]:** Only `JWT_SECRET` presence is checked (no length/entropy); `SELCOM_WEBHOOK_TOKEN` shorter than 16 silently disables the webhook (returns 404); `CORS_ORIGINS`, Selcom keys, `AT_*`, and `COMMISSION_PERCENT` are unchecked; `JWT_EXPIRES_IN` accepts anything.
- **Recommendation:** One config module validated at boot (see F-01).
- **Regression test:** Boot with weak/short secrets or missing Selcom keys in production → exit code ≠ 0.

### F-20 — OTP and registration abuse paths · **Medium**
- **Where:** `services/otp.js` `checkCode()`; `routes/auth.js` `/register`, `/resend`.
- **Evidence [code]:** The attempt counter is read then incremented (not atomic); each `/resend` issues a new code after 60 s, so a 6-digit space can be sampled about 10 times per 15 min per phone (≈10⁻⁵ chance per window) — low per victim but unmonitored and multiplied by running several instances. `/register` returns `409 PHONE_TAKEN` (enumeration). Each registration for a new number sends one SMS; limits are 100 per IP per 15 min with no CAPTCHA or country/prefix caps.
- **Impact:** SMS-cost pumping and number enumeration; weak account-takeover odds but undetected.
- **Recommendation:** Atomic `UPDATE … SET attempts=attempts+1 … WHERE attempts<5 RETURNING`; alert on repeated code failures; uniform register response (or accept enumeration deliberately); daily SMS budget and per-prefix throttles.
- **Regression test:** 50 parallel wrong-code attempts yield ≤5 evaluations; SMS budget breaker stops sending.

### F-21 — Seeds can wipe the database; known test credential · **Medium**
- **Where:** `seeds/01_users.js`, `package.json` (`seed`).
- **Evidence [code]:** `knex('users').del()` then inserts a verified user with a published phone and password; the `del()` cascades through F-02's chain. Nothing prevents `npm run seed` on a production database.
- **Recommendation:** Seed only inside `NODE_ENV=development` with an explicit guard; never delete; remove the known password from production paths.
- **Regression test:** Running the seed with `NODE_ENV=production` aborts.

### F-22 — Selcom integration is unverified and trusts weak signals · **Medium**
- **Where:** `services/selcom.js`, `routes/webhooks.js`.
- **Evidence [code]:** The file states it was written from public examples and must be tested in the sandbox; the digest method, paths and status vocabulary are assumptions. `status()` ignores the amount and currency returned; unknown statuses become `failed`; the webhook secret is in the URL path (captured by proxy/access logs); there is no timestamp/replay check (mitigated because the body is never trusted and status is re-queried).
- **Recommendation:** Sandbox certification; compare reported amount/order with our records; treat unknown as pending; store a provider event ledger; consider Selcom IP allow-listing and moving the token to a header if Selcom supports it.
- **Regression test:** A COMPLETED response with a different amount does not mark the payment paid.
- **Verification status:** **Requires Selcom sandbox**.

### F-23 — Test strategy: no isolated test database, no CI, coverage gaps · **Medium**
- **Evidence [code]:** `npm test` loads `backend/.env` (`dotenv`) and uses that database (host: localhost); tests insert users/requests and delete them by phone prefix; `test.env` does not set DB variables. No CI. Missing tests listed in K14. No client tests.
- **Recommendation:** Dedicated `nijibu_test` DB created and migrated by the test runner; fail if the database name lacks `test`; add the missing suites; run lint/tests/audit in CI.
- **Regression test:** The test bootstrap aborts if the target DB is not a designated test DB.

### F-24 — Dependency advisories · **Medium**
- **Evidence [run]:** Backend production: `sharp` high (libvips/libheif advisories) and the avatar endpoint decodes user files; mobile and worker: 10 transitive advisories each (Expo CLI tooling, `zod`, `node-forge`, `glob`, `minimatch`, `deepmerge`) — mostly build-time; admin: none.
- **Recommendation:** Update `sharp`; verify format with `metadata()` before processing (allow only jpeg/png/webp); refresh Expo SDK patch versions; run `npm audit` in CI.
- **Regression test:** Uploading a non-jpeg/png/webp payload declared as `image/jpeg` is rejected.

### F-25 — Client builds can ship development behaviour · **Low**
- **Evidence [code]:** `mobile` and `NiJibu-Worker` `config.js` fall back to `http://<host>:3000`; worker `TEST_MODE` defaults on; `mobile/app.json` lacks location/image-picker permission strings and an iOS bundle id; no certificate pinning (optional).
- **Recommendation:** Build-time check that `EXPO_PUBLIC_API_URL` is https in release builds; default `TEST_MODE` off; complete permission configuration.

### F-26 — Sensitive values reach logs · **Low**
- **Evidence [code]:** `sendOtp` prints OTP in console mode; `messaging.deliver` prints message text and phone in console mode; `dispatch` logs customer `lat,lng` every ~30 s for unmatched requests; `app.js` `console.error(err)` may print driver errors containing query values (e.g. duplicate-key details with phone numbers).
- **Recommendation:** Redact phones to last 3 digits; never log coordinates; structured logger with redaction.

### F-27 — Fragile string-built SQL in admin series · **Low**
- **Evidence [code]:** `routes/adminSeries.js` interpolates `id`/`pid` into `where` strings (guarded by `Number.isInteger`); `lib/series.js` builds aggregates from strings. Not injectable today.
- **Recommendation:** Use bindings; add a lint rule against interpolated raw SQL.

### F-28 — Money data model lacks constraints; commission config unchecked · **Medium**
- **Evidence [catalog][run]:** 0 CHECK constraints; status columns are free text; no uniqueness on references; `split(15000,130)` returns `payout:-4500`, and a non-numeric `COMMISSION_PERCENT` yields `NaN` (verified by evaluating the pure function); `fee_percent` is an `integer` column, so a fractional percent would fail to insert.
- **Recommendation:** CHECKs (`amount>0`, `fee+payout=amount`, status enums, `payout>=0`); unique indexes on provider references; validate `COMMISSION_PERCENT` as an integer 0–100 at boot.
- **Regression test:** Inserting an inconsistent payment row fails; invalid percent aborts boot.

### F-29 — Documentation is thin and stale · **Low**
- **Evidence [code]:** `backend/API-requests.md` omits payments, complaints, admin and registration and says "2 min of silence = offline" (code: 5 min); no root README, deployment guide, runbook or ADRs; `NiJibu-Worker/.env.example` still describes a NIDA mock; push code remains though apps no longer register tokens; `mobile/` and `NiJibu-Worker/` duplicate about 30 files (api client, auth context, storage, map, i18n).
- **Recommendation:** README + runbook; regenerate the API doc; delete dead push endpoints or finish the feature.

### F-30 — Scaffold `/api/users` route · **Low**
- **Evidence [code]:** `routes/users.js` (superadmin only) lists users and inserts rows with `name,email` only — no phone, no password. Harmless but dead.
- **Recommendation:** Remove.

### F-31 — Operations: no process, logging, backup, monitoring or job isolation · **Medium**
- **Evidence [code]:** Only `npm start`; `setInterval` background jobs run inside every web instance (`dispatch.tick` every 5 s, `reconcilePending` every 20 s, no overlap guard); `console.*` only; no error reporting; no backups, TLS or proxy documentation; server binds `0.0.0.0`; shutdown force-exits after 2 s.
- **Recommendation:** Process manager/container with health probes; run background jobs as a single worker with DB advisory-lock leader election; structured logs + error tracker + alerts on `MONEY RECEIVED`, payout failures, stale pending; automated backups with restore drills.

### F-32 — Unvalidated numeric route params in provider payment routes · **Low**
- **Evidence [code]:** `routes/provider.js` passes `Number(req.params.requestId)` (NaN possible) to SQL → 500 instead of 400.
- **Recommendation:** Validate with the same `idOf` helper used elsewhere.

### F-33 — Customer-care staff can read payout numbers · **Medium**
- **Where:** `routes/adminUsers.js` `GET /people/:id`.
- **Evidence [code]:** The query selects `payout_network, payout_number` into `as_provider.profile`; the "no money" masking nulls earnings fields but not the profile, so `support` receives full payout numbers.
- **Recommendation:** Mask for non-superadmin (last 3 digits) and log access.
- **Regression test:** `support` response contains no full payout number.
