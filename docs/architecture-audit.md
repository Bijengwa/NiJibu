# NiJibu — Architecture, Security and Financial-Integrity Audit

Audit date: 2026-11-12 · Auditor: Claude (read-only engineering audit) · Companion file: [`security-checklist.md`](security-checklist.md) (full checklist and the finding register F-01 … F-33).

**This is an audit, not an implementation.** No application source, configuration, database record or dependency was changed, and nothing was committed or pushed. Remediation is proposed in §14 and awaits the owner's approval, phase by phase.

---

## 1. Executive summary

NiJibu is a small, readable, single-process Express/PostgreSQL marketplace with three clients (customer app, worker app, admin web). The core request lifecycle is carefully built: state changes are guarded single-statement updates, offer acceptance uses row locks and deadlock retry, OTPs are generated and stored correctly, JWTs are pinned to HS256 and revocable, request ownership checks are consistent, and manual payout marking is atomic. Several controls (webhook re-verification, avatar re-encoding, role allow-list for support staff) show real security thinking.

**It is not ready for real money.** The weaknesses cluster around the money path and around production safety, not around the request flow:

| Theme | Headline findings |
|---|---|
| Production safety | **F-01 (Critical):** mock payments, console OTP and the dev DB are selected by `NODE_ENV`; there is no fail-closed guard. One missing env var means "payments succeed without money" and "workers verify themselves for free". |
| Financial records | **F-02 (Critical):** deleting an account is a hard `DELETE` whose foreign keys cascade through requests, payments, payouts, attempts and complaints (confirmed in the dev catalog). Workers with history cannot delete at all (FK error → 500). |
| Payout integrity | **F-03 (High, Critical once live):** `sendPayout()` can call the provider twice under concurrency, and the complaint "resend" deliberately re-pays a payout already marked sent. Selcom payouts are *not implemented* (`NOT_BUILT`), so this is latent today, live in mock/staging. **F-06:** the customer-care role can trigger it. **F-07:** a payout number can be changed without step-up and instantly releases waiting money. **F-08:** there is no audit trail at all. |
| Collections | **F-04:** the registration fee can be charged twice. **F-05:** a payment that succeeds after we gave up (timeout, or an older attempt) is never recovered; only a console line mentions it. |
| Abuse resistance | **F-09:** rate limiting keys on `req.ip` with no proxy configuration, in memory, and lockable per victim. |
| Privacy | **F-10:** 34 NIDA image files remain on disk after the feature was removed. F-16–F-18: location enumeration, no retention, third-party location disclosure. |

What I verified as sound (selection): bcrypt hashing, JWT revocation via `token_version`, OTP design, IDOR checks on requests, Socket.IO room authorisation, guarded state transitions, unique indexes that prevent duplicate open requests/jobs/payments, webhook authenticity by re-query, parameterised SQL, generic error responses, no secrets in git or git history.

**Verdict:** Fine for a closed pilot with **mock mode explicitly confirmed off and manual payouts only** *after* Phase 0 and the payout/record-retention items of Phase 2 are done. Not ready for public launch.

Counts: 33 findings — 2 Critical, 8 High, 17 Medium, 6 Low (severity per the register).

**What was and was not executed** is listed in §12 and §13 of this file and in checklist §K. The most important limitation: the test suite was **not run** because it writes to the developer database configured in `backend/.env`.

---

## 2. Repository and system overview

**Repository state.** Branch `feature/customer-flow`; the brief names `main` as the target, but the user's uncommitted work (hex-grid matching: `backend/src/lib/hex.js`, migration `20240126_hex_grid`, tests and edits to `dispatch.js`, `requests.js`, `server.js`, `admin/src/Complaints.jsx`) is in the working tree, so I audited the working tree. `main` and `origin/feature/*` branches exist; I did not check them out. 16 commits.

| Component | Path | Stack | Notes |
|---|---|---|---|
| Backend API | `backend/` | Node (≥20.6, implied by `--env-file`), Express 5, Knex/pg, Socket.IO 4, Helmet, bcryptjs, jsonwebtoken, multer, sharp | 59 source files (~9.4k lines incl. tests/migrations), 26 migrations, 2 seeds, 11 test files (54 cases) |
| Customer app | `mobile/` | Expo 58 / RN 0.88, SecureStore, Leaflet in WebView | 60 source files |
| Worker app | `NiJibu-Worker/` | Same stack plus local-authentication (unused) | 70 source files; ~30 files duplicate the customer app |
| Admin web | `admin/` | React 19 + Vite 8 (no router/state lib) | 32 files |
| Scripts | `scripts/free-port.js`, `backend/scripts/create-admin.js` | | |
| Docs | `backend/API-requests.md`, `admin/README.md` (Vite template), `*/AGENTS.md` | | No root README, no deployment doc, no `docs/` before this audit |

**Entry points.** `backend/src/server.js` (HTTP + Socket.IO + two `setInterval` jobs), `backend/src/app.js` (middleware and routers), `mobile/index.js`, `NiJibu-Worker/index.js`, `admin/src/main.jsx`.

**Inconsistencies found.**
- Stale: `API-requests.md` (misses payments/complaints/admin/registration; says 2 min offline, code says 5), worker `.env.example` still mentions NIDA, worker permission text still says "selfie and ID photo", `admin/README.md` is the Vite template.
- Dead/stale code: `routes/users.js` (scaffold), push sender and `PUT /me/push-token` (apps no longer register tokens), `payments.PENDING_MS` duplicated in `registrationFee.js`.
- Duplicated implementations: customer and worker apps share ~30 near-identical files (api client, AuthContext, storage, map assets, i18n helpers, theme). The three clients do **not** behave identically: the admin uses `sessionStorage` and no server-side logout, the apps use SecureStore and revoke on logout; the worker has `TEST_MODE` and no account deletion; the customer app has no location permission config.
- Package manifests: lockfiles present for all four packages. No monorepo tooling.

---

## 3. Architecture assessment

**Fit for size: yes.** A modular monolith with services/routes/lib is appropriate for this team and load. No microservice split or rewrite is justified, and I do not propose one.

Strengths
- Clear layering for the request path: routes → `services/requests.js` → `dispatch.js`; business rules are in services, not routes.
- State machine enforced in SQL (`UPDATE … WHERE status IN (…)`) rather than in memory; the matching engine is DB-driven so a restart loses nothing.
- Good pragmatic use of partial unique indexes as invariants.

Weaknesses
1. **Money logic is spread and untransactional.** `payments.js`, `registrationFee.js`, `complaints.js`, `routes/providerProfile.js` and `routes/admin.js` all call `sendPayout`, with no single owner of the payment/payout state machine (F-03, F-05, F-11).
2. **Hidden cycles via inline `require()`.** There are 0 top-level cycles but 21 inline requires (`payments ↔ complaints`, `payments → registrationFee`, admin routes → payments) that exist to dodge cycles. The domain boundaries are tangled.
3. **Oversized modules.** `routes/adminJobs.js` 709 lines mixing queries, notification fan-out and admin logic; `services/requests.js` mixes state machine, view-building (`loadView`) and notifications.
4. **Environment-driven behaviour switches** (`NODE_ENV`, `PAYMENTS_MODE`, `OTP_DELIVERY`, `MESSAGING_MODE`) scattered across modules and evaluated at import time (F-01, F-19). There is no config module.
5. **Background work inside the web process** (two `setInterval`s, no leader election) (F-31).
6. **Authorization is split** between `requireRole`, a regex allow-list in `lib/roles.js`, and ad-hoc masking inside handlers (`showMoney`); several leaks come from the last one (F-06, F-33).
7. **Inconsistent error/logging style.** `HttpError` is used in services, ad-hoc JSON in routes, `console.*` for operations; nothing is structured or redacted (F-26).
8. **Testability.** Services import `db` directly; tests use a live DB with real rows (F-23). No test for concurrency of the money path.

**Recommended incremental path (no rewrite):** (a) a validated `config.js`; (b) a `ledger`/`payments` module that owns every transition of payment, payout and registration fee, with transactional claims and an append-only event table; (c) an `audit` helper; (d) a job runner extracted from `server.js`; (e) split `adminJobs.js`. Details in §14 Phase 5.

---

## 4. Backend assessment

| Area | Assessment |
|---|---|
| Authentication | Solid core (see checklist A). Gaps: weak start-up validation (F-19), enumeration on `/register` and SMS pumping (F-20), admin session (F-12). |
| Authorization | Request/offer/complaint ownership verified. Function-level gaps: support can drive payouts (F-06) and read payout numbers (F-33); payout endpoint lacks `requireProvider`/step-up (F-07). Legacy `/api/users` (F-30). |
| Input handling | Disciplined; SQL is parameterised. Admin series string-interpolation is guarded but fragile (F-27). |
| HTTP hardening | Helmet and closed CORS good; no `trust proxy` (F-09); limits good. |
| Real-time | Handshake auth and room checks are correct (D1–D4, D8); no revocation or throttling (F-13). |
| Files | Avatar upload well hardened; dependency advisory on `sharp` (F-24). |
| Logging | `console.*`; OTP and coordinates printed in some modes (F-26). |
| Reliability | `dispatch.tick`/`reconcilePending` swallow errors per item; no overlap guard; no outbox for notifications. |

Specific notes: `acceptOfferOnce` is the best-engineered function in the repo (lock ordering, retry on deadlock); `markPayoutSent` shows the right pattern that `sendPayout` should copy.

---

## 5. Customer application assessment

- **Auth/token:** SecureStore; logout revokes server-side; unauthorized handler clears session. Good.
- **Payments flow:** The app only calls `POST /requests/:id/pay`; no amount is sent by the client (the server reads `agreed_price`). Good. The customer cannot object to the price after work starts (F-15).
- **Config:** Falls back to `http://<dev host>:3000` if `EXPO_PUBLIC_API_URL` is unset (F-25); `app.json` lacks location/image-picker permission strings and an iOS bundle id, so a release build may be rejected or crash when asking for location.
- **Maps:** WebView with origin whitelist; coordinates sent to OSM/OSRM (F-18).
- **Account deletion:** present, requires password; data effects dangerous (F-02).
- **Not verified:** no lint/tests/build were available or run for this app; runtime behaviour on device untested.

## 6. Worker application assessment

- Same auth pattern as the customer app. Payout screen sets the number with no step-up although `expo-local-authentication` is installed and unused (F-07).
- `TEST_MODE` defaults to **true** unless `EXPO_PUBLIC_TEST_MODE=false` (F-25); shows hints such as "phone code is printed in the backend terminal".
- Camera permission text still refers to a selfie and ID photo (NIDA remnant, F-10).
- No account deletion option (F-17/F-02).
- Location: foreground-only, self-reported; backend cannot prove presence (F-15).
- Registration fee screen polls `GET /registration/pay/:id`; double-tap protection is client-side only (F-04).

## 7. Admin application assessment

- Lint passes cleanly; production build succeeds; `npm audit` clean (0 production vulnerabilities).
- Token in `sessionStorage`; no server-side logout; 7-day token; no MFA (F-12). `localStorage` holds only UI preferences.
- No `dangerouslySetInnerHTML` or `innerHTML` anywhere; React escapes user-supplied text (complaints, names, notes).
- Role-based page access is a UX layer (`session.js`); the server enforces roles (confirmed). Because `support` can still reach money-affecting complaint actions (F-06), UI hiding is not equivalent to a boundary.
- Live updates use `fetch` with a Bearer header (not a query-string token). Good.
- No CSP/security headers are defined for the static host (deployment dependent).

---

## 8. Database and data-integrity assessment

Read-only catalog results (local dev database):
- All 26 migrations applied; none pending.
- FK graph: user→requests→payments→payouts/attempts all `CASCADE`; provider side `NO ACTION`; complaints cascade from request and from the author (F-02).
- Unique invariants: `payments.request_id`, `payouts.payment_id`, open-request-per-customer, job-per-provider (replaced by an application limit), one active complaint.
- Missing: unique `registration_fees` guard (F-04), unique provider references (F-28), **zero CHECK constraints** (F-28), no audit table and no payout actor columns (F-08).
- The dev connection role is a PostgreSQL **superuser**; production privileges unknown.
- Migration hygiene: `20240123_remove_nida` is destructive (drops encrypted NIDA and image-path columns) and its `down` cannot restore data; `20240113` `down` is a no-op; `20240115` backfills assuming a 10% historical commission (documented in the file).
- **Not verified:** migrating a fresh empty DB, orphan scans on real data, data-volume behaviour.

**Can deleting a customer or worker remove records needed for disputes and accounting?** For a customer: **yes** — all payments, payouts, attempts and complaints of that customer are deleted by cascade (code path and FK graph confirmed; the deletion itself was not executed). For a worker: deletion with any job history fails with an FK error (500), and a worker without history can be deleted. Neither outcome is acceptable (F-02).

---

## 9. Financial-integrity assessment

### 9.1 What is implemented and what is not

| Capability | State |
|---|---|
| Customer collection via Selcom (USSD push) | Implemented in `services/selcom.js`, **untested against the sandbox** (file header says so) |
| Mock provider | Implemented; selected by `NODE_ENV`/`PAYMENTS_MODE` (F-01) |
| Selcom webhook | Implemented (token in URL; body untrusted; status re-queried) |
| Selcom **payouts** | **Not implemented**: `paymentProvider.payout()` throws `NOT_BUILT` in `selcom` mode; every real payout becomes `failed/NOT_BUILT` and is settled by hand |
| Manual payout | Implemented (`markPayoutSent`, superadmin, free-text reference) |
| Registration fee | Implemented, same provider; fee = verification (F-14) |
| Refunds / reversals | **Not implemented** |
| Reconciliation | Partial (poll of *current* reference of *pending* payments, 20 s; timeout 10 min) |
| Audit trail | **Not implemented** |
| Admin reports | Superadmin-only SQL aggregates; not reconciled against provider statements |

### 9.2 Lifecycle walk-through (job payment)

1. Provider sets price at `start` → `agreed_price`, `fee_percent`, `fee_due`, `payout_due` stored on the request (good: the commission is frozen at that time).
2. Provider completes; customer confirms; customer pays.
3. `payRequest` inserts or claims one `payments` row (`request_id` UNIQUE; retry only via `UPDATE … WHERE status='failed'`), calls Selcom with order id `NJP{paymentId}A{attempts}`, stores `reference`, status `pending`.
4. Webhook or the 20 s poll calls `settle()`, which atomically flips `pending→paid` once, then calls `sendPayout()`.
5. `sendPayout` inserts a payout row, checks complaints and payout details, then calls the provider (currently `NOT_BUILT`).

**Double charge (job):** well guarded by the unique row and the claimed update — **Verified by design, not concurrency-tested**.
**Double charge (registration fee):** not guarded (F-04).
**Double payout:** not guarded in `sendPayout`; guarded in `markPayoutSent` (F-03). Concurrent triggers include the webhook, the poll, admin retry, worker saving a payout number, and complaint resolution. A "resend" intentionally downgrades a `sent` payout.
**Late notification:** lost for closed payments; older attempts are not polled (F-05).
**Mis-association:** order ids embed payment ids and `reference` lookups are indexed but not unique; association is otherwise correct.
**Commission and rounding:** `fee = Math.round(amount × pct / 100)`, `payout = amount − fee`, integers only; I evaluated five amounts and the sum always equals the amount (e.g. 15,001 → fee 1,950 / payout 13,051). The rounding favours NiJibu by at most 0.5 TZS per job. Invalid configuration produces nonsense (130% → negative payout; non-numeric → NaN) (F-28).
**Bounds:** 15,000–5,000,000 TZS integers, int4 columns — no overflow risk.
**Mock-in-production:** possible by omission (F-01).
**Admin manual payout:** authenticated and authorised as superadmin but unaudited, free-text reference, no second approver (F-08).
**Crash window:** `paid` committed before the payout row exists (F-11).

### 9.3 Precisely: what needs a real Selcom sandbox

- Digest/signature scheme, endpoint paths, the `order-status` response shape and status vocabulary (`COMPLETED`, `PENDING`, `INPROGRESS`, cancelled variants), timing of late approvals.
- Whether Selcom can supply a signed webhook or IP list.
- Whether and how payouts (disbursements) are available, with idempotency semantics — required input for F-03's fix.
- Amount/currency fields returned (to verify amounts, F-22).

---

## 10. Integration assessment

| Integration | Observations |
|---|---|
| Selcom | See §9; retry semantics, error mapping and replay handling unverified; webhook secret in path. |
| Africa's Talking SMS | Timeout 10 s; failure handled for OTP; cost recorded; message text not stored (good). No daily budget or breaker (F-20). |
| Meta WhatsApp | Template-based; used only when the user opted in; falls back to SMS. |
| Expo push | Server code present, clients do not register tokens (dead code, F-29). Titles/bodies pass through Expo. |
| OSRM / Nominatim / Google | Defaults to public demo/free endpoints; coordinates leave the system (F-18); Google results must be shown on Google maps per the file's own rule. |
| Socket.IO | Authenticated; no revocation/throttle (F-13). |
| Usage tracking | `usage.record` inserts per call, fire-and-forget; table has no retention. |

The only "integration boundary" is the thin `paymentProvider.js` facade — a good seed; it lacks payout idempotency, a ledger of provider events and an interface for refunds.

---

## 11. Privacy and data-protection assessment

*This is an engineering assessment against the themes of the Tanzania Personal Data Protection Act, 2022, not legal certification. Counsel should confirm obligations (registration with the Personal Data Protection Commission, lawful bases, cross-border transfers, breach notification, children's data).*

| Data | Where | Concern |
|---|---|---|
| Phone numbers | `users`, `message_log`, `registration_fees`, notifications | Retained after deletion in `message_log` and `registration_fees`; shown to counterparts after completion |
| Names / email | `users` | Admin lists show all; no export |
| Customer addresses & coordinates | `requests`, `search_logs`, `search_misses`, logs | Precise; no retention (F-16, F-26) |
| Live provider coordinates | `provider_profiles` | Continuously updated; blurred pins exposed to any user (F-16) |
| Profile photos | `uploads/avatars`, public static URLs | Random names but unauthenticated; EXIF stripped (good) |
| Payment history / payout numbers | `payments`, `payouts`, `provider_profiles` | Plain text; support can see payout numbers (F-33) |
| Complaints | `complaints` | Free text, cascades with users (F-02) |
| Search history | `search_logs`, `search_misses` | Behavioural profiling, no purpose statement or retention |
| Push tokens | `users.push_token` | Dormant |
| Identity documents (former NIDA) | `backend/private/nida/` | 34 files remain (F-10) |

Gaps: no retention schedule, no privacy notice and purposes, no consent records beyond the terms checkbox, no data-subject access/export, broken erasure semantics, third-party processors undisclosed (F-17, F-18). Positive: data minimisation in offers (no phone or exact point before accept), blurred map pins, OTP not stored, message text not stored.

---

## 12. Testing and DevSecOps assessment

**Executed**
- `node --check` on all 99 backend JS files — passed.
- Admin `eslint .` — passed with no findings; admin `vite build` — passed (output sent to the scratchpad, repository untouched).
- `npm audit --omit=dev`: backend 1 high (`sharp`), admin 0, mobile 10 (1 low/7 moderate/2 high, transitive), worker 10 (same).
- `knex migrate:status` (all applied) and a read-only catalog query (FKs, indexes, CHECKs, audit tables, DB role) on the local dev database.
- Secret scan of tracked files and all git history — no secrets; `.env` never committed.
- Circular-dependency script — 0 top-level cycles, 21 inline requires.
- Pure-function evaluation of `split()` for rounding and bad configuration.

**Not executed (and why)**
- `npm test` (54 cases): the suite uses the database in `backend/.env` and inserts/deletes rows; the audit forbids modifying records and I could not prove the database is a throwaway. **The tests are therefore neither passed nor failed in this report.**
- Mobile/Worker lint, build, tests: no scripts or lint configuration exist.
- Any exploit, concurrency or load test; HTTPS/headers at an actual edge; migration from an empty database; Selcom sandbox; device tests.

**Coverage versus the brief:** authorization (partial — staff roles, ownership via flow tests), payment concurrency (none), duplicate payouts (none), OTP abuse (none), account deletion (none), provider verification (admin approve/reject and fee flow covered). No CI.

---

## 13. Deployment readiness

| Question | Answer |
|---|---|
| Production-safe by default? | **No** (F-01, F-19). |
| HTTPS/TLS and reverse proxy? | Nothing in the repo; `trust proxy` unset (F-09); HSTS from Helmet only meaningful over HTTPS. |
| Process management, restarts, health | Only `npm start`; `/health` pings the DB; shutdown force-exits at 2 s. |
| Database | Local dev role is superuser; production role/privileges, pooling (`min 2 / max 10` set), backups, restore tests unknown. |
| Logging/monitoring | `console.*`; no error reporting; no alert on `MONEY RECEIVED`, payout failure or stale pending payments. |
| Reconciliation and background jobs | In-process timers per instance; scale-out duplicates them. |
| Notification delivery | Best-effort; failures logged; no retry queue except OTP resend. |
| Sensitive values in logs | Possible (F-26). |
| Docs | No runbook or deployment guide. |

---

## 14. Prioritised remediation roadmap

Phases are independent; do not merge unrelated changes. Each item lists the finding IDs and the regression test required (full text in the register).

### Phase 0 — Immediate exposure and production blockers
1. **F-01/F-19** Fail-closed production config validation (explicit `NODE_ENV`; forbid mock/console/off in production; secret strength; Selcom and webhook config; commission validation). *Test:* boot-refusal matrix.
2. **F-02 (stop-gap)** Disable hard account deletion (return a "contact support" response or anonymise) until the retention design exists. *Test:* deletion preserves financial rows; worker deletion does not 500.
3. **F-21** Guard the seed (never `del()`; development only).
4. **F-10** Decide and execute deletion/retention of `backend/private/nida`; confirm production.
5. Confirm with the owner that production runs `NODE_ENV=production`, Selcom live keys and webhook token, and that payouts are manual.

### Phase 1 — Authentication, authorisation and account protection
- **F-06** Remove payout release/resend from the `support` path (superadmin-only, actor recorded).
- **F-33** Mask payout numbers for non-superadmin.
- **F-07** Step-up (OTP/password) + cool-down + notifications for payout-number change; `requireProvider` on `PUT /provider*` as the policy dictates.
- **F-12** Server-side admin logout, short-lived admin tokens, MFA or step-up for sensitive admin actions.
- **F-09** Trusted-proxy configuration; shared rate-limit store; softer per-account limiter.
- **F-20** Atomic OTP attempts; SMS budget breaker; register response policy.
- **F-13** Socket revocation and event throttling; connection caps.
- **F-32** Param validation hygiene.

### Phase 2 — Payment and payout integrity
- **F-03** Claim-then-call payouts with a `processing` state and provider idempotency key; remove "force to failed then resend".
- **F-04** Registration-fee uniqueness/locking.
- **F-05/F-22** Late-success handling, polling of all attempts, unknown ≠ failed, amount verification, `needs_refund` record and refund procedure.
- **F-11** Payment and payout creation in one transaction; periodic "paid without payout" detector.
- **F-08** Audit log + actor columns; ledger-style insert-only events.
- **F-28** CHECK constraints, unique references, commission validation.
- Selcom sandbox certification (collection and payouts) before any automation of disbursements.
- **F-02 (full)** Restrict FKs on money tables, anonymise instead of delete, retention for financial records.

### Phase 3 — Privacy, location and data retention
- **F-17** Retention schedule and purge jobs; privacy notice; export/erasure workflow; masked counterpart contact after completion; processor agreements.
- **F-16** Reduce precision and enumeration of provider pins; log retention.
- **F-18** Own routing service; stop sending coordinates to demo servers in production.
- **F-26** Log redaction (phones, coordinates, OTP).

### Phase 4 — Reliability, testing and deployment
- **F-23** Dedicated test database with a safety assertion; add the missing suites (concurrency of payouts/fees, deletion, OTP abuse, IDOR matrix, socket revocation, support-role payouts, production guards); CI with lint, tests, `npm audit`.
- **F-24** Update `sharp` and validate formats; refresh Expo patch versions.
- **F-31** Process manager/containers, structured logs, error tracking, alerting (payout failures, `MONEY RECEIVED`, stale pending), backups and restore drills, extracted single job runner with advisory-lock leader election, graceful shutdown.
- **F-25** Release-build checks (https URL, `TEST_MODE` off, permission strings, bundle id).
- **F-29** README, runbook, regenerated API docs.

### Phase 5 — Incremental architecture improvements
- Central `config.js`; `payments` domain module owning all money transitions; `audit` helper; job runner module; split `adminJobs.js`; shared package for the two apps' common code; remove dead code (**F-27**, **F-30**, push), move raw SQL to bindings.
- **F-14/F-15** (after owner decisions): onboarding policy implementation and price-approval step.

---

## Appendix A — Business decisions that need the owner's confirmation

1. **Is the 1,000 TZS fee itself the verification**, or fee + admin approval? Should a rejected worker be able to pay their way back in? Is any identity/skills check required now that NIDA is removed? (F-14)
2. **Price authority:** should the customer approve the provider's price before work starts? Cap per service? (F-15)
3. **Who may release, resend or reverse payouts**, and is a second approver required above a threshold? (F-03, F-06, F-08)
4. **Refund policy:** what happens when a customer is charged twice or pays after timeout? (F-05)
5. **Retention periods** for financial records, complaints, location history, search logs, message logs; what must be kept for accounting/tax. (F-02, F-17)
6. **Account deletion semantics:** anonymise vs delete; behaviour with open jobs/unpaid payouts; should workers be able to delete? (F-02)
7. **Suspending bad actors:** is a customer/worker disable function wanted? (checklist A20)
8. **Commission:** confirm 13% (migration back-filled old jobs at 10%) and whether it may vary by service. (F-28)
9. **NIDA images:** purpose, legal retention, secure destruction; whether production holds copies. (F-10)
10. **Third-party processors:** acceptance of OSM/OSRM/Google/Expo/Meta/Africa's Talking and any need for data-processing agreements. (F-17, F-18)
11. **Admin hardening:** MFA requirement and session length. (F-12)

## Appendix B — Items that require a real Selcom sandbox or runtime environment

- Selcom: signature, paths, status vocabulary, late-approval behaviour, payouts API and idempotency, webhook options, amount fields (F-03, F-05, F-22).
- Production configuration actually in force: `NODE_ENV`, `PAYMENTS_MODE`, `OTP_DELIVERY`, `MESSAGING_MODE`, `OSRM_URL`, DB role, secrets (F-01, F-19).
- Behaviour behind the real reverse proxy: client IP, rate limits, HSTS and headers, WebSocket upgrade (F-09).
- Concurrency tests on a scratch database: payout, fee, OTP, deletion (F-03, F-04, F-20, F-02).
- Cross-account IDOR matrix and support-role route matrix (B1, B11).
- Migration from an empty database; restore from backup.
- Client behaviour on devices (release builds, permissions, https).

## Appendix C — Limitations of this audit

- Static review of the working tree plus the listed safe checks; no exploitation, load or fuzz testing; none of the findings is described as a confirmed exploit.
- Local dev database only (read-only queries); production unseen.
- The three client applications were reviewed for authentication, storage, configuration, payment/payout screens and WebView use, not line-by-line for UI logic.
- `main` was not checked out; the working tree on `feature/customer-flow` was audited as-is.
- Counts (e.g. "34 files") come from file listings; file contents in `backend/private/` were not opened.
