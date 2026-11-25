# NiJibu — Pre-implementation report and plan

Date: 2026-11-24 · Branch: `feature/customer-flow` · Status: **proposal, nothing implemented, nothing pushed**.
Builds on [`architecture-audit.md`](architecture-audit.md) and [`security-checklist.md`](security-checklist.md) (finding IDs F-01…F-33 are reused here, not re-derived).

## 1. Current architecture

| Path | Role | Stack | Own lockfile |
|---|---|---|---|
| `mobile/` | Customer app | Expo 58, RN 0.88, React 19.3.0 | yes |
| `NiJibu-Worker/` | Worker app | same + `expo-local-authentication` (unused) | yes |
| `admin/` | Admin dashboard | React 19.3.1, Vite 8, ESM | yes |
| `backend/` | API | Express 5, Knex/pg, Socket.IO, CommonJS, Node ≥ 20.6 | yes |
| `scripts/free-port.js` | dev helper, referenced as `../scripts/...` by admin and backend | | |

No root `package.json`, no CI (`.github` absent), no deployment files. Remote: `Bijengwa/NiJibu`; `main` does not contain the hex-grid work.

**Duplication (customer vs worker `src/`):** 26 files byte-identical (api client, storage, realtime, SettingsContext, Terms screens, Password screens, map/Leaflet assets, 14 UI components, `utils/errors`), 14 present in both but different, 30 worker-only (earnings, registration, payout screens). The identical set is the only safe extraction candidate; the 14 divergent files need a per-file read before anything is merged.

**Env vars:** backend reads 42 (`DB_*`, `JWT_*`, `OTP_DELIVERY`, `PAYMENTS_MODE`, `MESSAGING_MODE`, `SELCOM_*`, `AT_*`, `WA_*`, `OSRM_URL`, `PLACES_*`, …) directly from `process.env` across modules — no config module (F-01, F-19). Apps use `EXPO_PUBLIC_API_URL`, `EXPO_PUBLIC_TEST_MODE`; admin uses `VITE_API_URL`.

**Database:** 26 Knex migrations, 2 seeds. Existing finance tables: `service_usage`, `service_prices`, `service_settings` (migration 22) **and `service_expenses`** (migration 24, monthly plan costs, used by `profitReport.js`). The brief's "Expenses" model must evolve `service_expenses`, not sit beside it.

**Tests:** 12 backend files (54+ cases) using `node:test`; run against the DB in `backend/.env` (`DB_NAME=nijibu`, a superuser, with `OTP_DELIVERY=console`). **Not run in this session** for that reason (see risk R1). Admin has lint + build; apps have no scripts for lint/build/test.

## 2. Key risks found during this inspection

| # | Risk | Consequence |
|---|---|---|
| R1 | `npm test` inserts/deletes rows in the configured DB, which is the developer DB. | Running "all existing tests" is unsafe until a dedicated test database and a boot assertion exist. |
| R2 | Working tree has 15 modified + 6 untracked paths of the user's uncommitted hex-grid work. | A mass file move on top of it makes the diff unreviewable and risks losing it. Needs a baseline commit first. |
| R3 | `react` 19.3.0 (RN renderer needs the exact version) vs 19.3.1 (admin). | Plain npm-workspace hoisting would put one React at the root and break either Expo or Vite. |
| R4 | Three module systems: CommonJS (API), ESM (admin), Metro/Babel (apps). | A shared package must be plain JS with no build step, or ship dual output. |
| R5 | `service_expenses` already exists. | Duplicate expense tables, split reporting. |
| R6 | Prior audit F-01/F-02/F-03/F-04 (mock payments by omission, cascading deletes, double payout, double fee) are still open. | Financial work built on top of an unsafe money path is not "financially accountable". |
| R7 | Selcom payouts are `NOT_BUILT`; Selcom sandbox never exercised. | Idempotency design for payouts cannot be finalised or certified from code alone. |

## 3. Proposed structure and compatibility notes

```
apps/customer   apps/worker   apps/admin   services/api
packages/shared  packages/api-client  packages/validation  packages/config
infrastructure   docs   scripts
```

- Expo SDK 58 configures Metro for npm workspaces automatically, but this must be **proven by a spike** (`expo export` / `expo-doctor` for both apps) before any move on the real branch.
- R3 handling: keep each app's React pinned in its own `package.json`, align admin to 19.3.0 *or* install the apps' tree nested; decide from the spike result. Fallback: only `services/api`, `apps/admin` and the pure-JS packages join the workspace; apps stay installable standalone and consume packages via Metro `watchFolders`.
- `packages/shared` = platform-neutral code only (money split, status enums, constants). RN-specific shared UI (the 26 identical files) needs its own home; **proposed deviation from your list: `packages/mobile-ui`** so Vite and Node never import React Native.
- `packages/api-client`: one fetch/auth core used by the three clients; each keeps its own endpoint modules (customer and worker APIs differ).
- `packages/validation`: request validators used by the API now, apps later.
- `packages/config`: validated env loader (the fail-closed production config of F-01/F-19), plus shared ESLint/Prettier presets.
- Use `git mv` in moves-only commits so history follows; no content edits in the same commit.

**Potential breaking changes:** `../scripts/free-port.js` paths; `knexfile.js` and `.env` locations (deployment unit changes to `services/api`); four lockfiles → one; EAS/Expo project roots and `app.json` paths; Metro config; any IDE/CI/deploy scripts outside the repo that cite old paths. Migration files are moved verbatim (names unchanged → Knex history intact). API routes and payloads are not touched.

## 4. Financial model (design only)

Reuse: `service_usage`, `service_prices`, `service_settings` and their reports stay as the *estimated, client/usage-derived* layer. New *actual* layer, all amounts as integer minor units + ISO currency:

`providers`, `expense_categories`, `expenses` (absorbs `service_expenses` rows via a data-preserving migration; old table kept until reports are switched), `expense_payments` (cash actually paid, payment reference), `subscriptions`, `subscription_renewals`, `invoices` + `invoice_files` (private storage, not public static), `receipts`, `budget_periods`, `budget_allocations`, `exchange_rates` (dated history; each payment stores the rate used).

Rules: usage rows never create expenses (`source = estimated` vs `verified`); cash paid (payment date) and annualized cost (amount ÷ term) are separate columns/report views; outstanding invoices = invoiced − paid; append-only audit entries for every finance write; new `finance` permission (superadmin plus an explicit grant) — `support` and any worker/customer token get 403, enforced server-side and tested with a role matrix.

**Spaceship record (as supplied):** nijibu.app · Spaceship · USD 23.17 (2,317 cents) · paid 2026-10-30 · 2 years · renews 2028-10-30 · Paid · invoice 9A-202610300658924 → annualized USD 11.585/year. Not inventing: payment method/reference (invoice number is stored as the invoice reference; payment reference left empty) and TZS equivalent (needs the actual rate you were charged, or leave unset).

## 5. Milestones (each: tests → diff review → unintended-change check → docs → report; nothing pushed)

| M | Scope | Gate |
|---|---|---|
| M0 | Baseline commit of current WIP; dedicated test DB + refuse-to-run guard; run all backend tests, admin lint/build | your approval to commit; a throwaway Postgres DB |
| M1 | Config module + fail-closed production guard (F-01/F-19), seed guard (F-21), deletion stop-gap (F-02) | tests for boot matrix |
| M2 | Workspace spike, then moves-only restructure; shared packages extracted from the 26 identical files + api client | spike passes both app builds |
| M3 | Financial schema, permissions, Spaceship record, admin pages | role-matrix tests |
| M4 | Payout/webhook integrity: claim-then-call, idempotency, replay protection, audit log, socket limits (F-03…F-08, F-13) | Selcom sandbox for anything provider-facing |
| M5 | Infrastructure: Nginx/HTTPS, systemd, Postgres roles, encrypted daily backups to R2 (separate account/credentials), restore + verification scripts, monitoring, dependency scanning CI | I will not purchase or configure the IONOS backup add-on |
| M6 | Maps (OSM kept; native Google Maps SDK assessment; own OSRM) and Africa's Talking SMS parts/charges, consent separation | — |
| M7 | Legal-readiness documents with an explicit "requires legal confirmation" list (PDPA 2022, ETA 2015, breach response, refunds) | no compliance claims |

## 6. Decisions needed

1. Approve committing the current working tree as a baseline before any restructure.
2. Provide or approve creating a separate local Postgres database for tests.
3. Approve the `packages/mobile-ui` deviation.
4. Finance access: superadmin only, or a new `finance` role?
5. Confirm the Spaceship record's payment method and whether to record a TZS equivalent.

## 7. M0 result (2026-11-24)

- Baseline commit `4305b2f` holds the previous working tree.
- Tests now run only against a database whose name ends in `_test` (`backend/test/guard.js`, loaded by `npm test`; `test/test.env` sets `nijibu_test`). One-time setup: create the database, then `npm run test:setup` (migrates and seeds it; the service seed is required by the worker and flow tests).
- Backend: 63 of 63 tests pass. All 26 migrations apply to an empty database. Admin: lint clean, production build succeeds.
- Not yet verified: customer and worker app builds (needs the M2 spike), `npm audit` status after the baseline.

## 8. M1 result (2026-11-24)

Most of M1 was already in the baseline commit and is now covered by tests: fail-closed start-up check (`lib/startupCheck.js`, F-01/F-19), seed guard (F-21), account-deletion stop-gap (F-02, 409 `DELETE_BLOCKED` when job/payment history exists).

Added: `src/config.js` as the single place that resolves payments, messaging and OTP modes (replaces three scattered `process.env` defaults); production now ignores `OTP_DELIVERY=console`. New tests: `config.test.js`, `deleteAccount.test.js`. Backend: 68 of 68 pass (4 consecutive runs). One earlier run failed at file level in `auth.test.js` and did not reproduce in 4 further full runs or 2 isolated runs; cause unknown.

Still open from the audit: F-02 full fix (anonymise instead of delete, restrict FKs), F-10 (NIDA files on disk, needs your decision), F-19 beyond length (no entropy check), `server.js` still checks `JWT_SECRET` presence separately from the start-up check.

## 9. M2 result (2026-11-24) — branch `chore/monorepo-workspaces`

Done on a separate branch (worktree `../NiJibu-spike`, cut from `b93222d`); `feature/customer-flow` is untouched.

- Commit `953bd75`: 316 pure renames (0 content changes): `mobile`→`apps/customer`, `NiJibu-Worker`→`apps/worker`, `admin`→`apps/admin`, `backend`→`services/api`. History follows with `git log --follow`.
- Commit `57b4b84`: root `package.json` (workspaces, convenience scripts), one root `package-lock.json` replacing four, script paths fixed, admin React pinned to 19.3.0.
- **Why the React pin:** with admin on 19.3.1, npm hoisted 19.3.1 to the root next to `react-native` and nested 19.3.0 in each app, which would load two Reacts (broken hooks). With one pinned version there is a single `node_modules/react` (19.3.0).
- Verified in the workspace: admin lint and build pass; API 68 of 68 tests pass; `expo export --platform android` succeeds for customer and worker. Not verified: iOS export, running on a device/emulator, EAS cloud builds (project roots changed), `expo-doctor`.
- Breaking for you: re-run `npm install` at the root; `.env` files stay in their folders (`services/api/.env`, etc.) but the old `backend/`, `mobile/` paths are gone on this branch; EAS/CI/deploy scripts that cite old paths need updating; delete the old per-folder `node_modules`.
- **Not done: shared-package extraction.** The 26 byte-identical customer/worker files are not freely movable: `api/client.js`, `realtime.js`, `utils/errors.js` import app-specific `config.js`; `SettingsContext`, the password and terms screens import `AuthContext`, `i18n/translations.js` (813 differing lines), `theme/colors.js` and `api/*`. Extraction needs those injected (config/theme/translations passed in), which is a design change to review, not a mechanical move. Proposed order: (1) pure UI components with theme passed through, (2) api client with `baseUrl`/token callbacks, (3) screens last.

## 10. M3 result (2026-11-24) — financial management

**Preserved:** `service_usage`, `service_prices`, `service_settings`, `service_expenses` and their reports are untouched. Correction to §4: the old `service_expenses` rows (monthly plan costs) are **not** migrated into the new `expenses` table, because they carry no payment evidence; they stay the "estimated" layer. The new tables are the actual layer.

**Added** (migration `20240127000000_finance.js`, `services/api/src/services/finance.js`, `routes/adminFinance.js`, admin page *Finance*): providers, expense categories, expenses, expense payments, invoices (+ private PDF/PNG/JPEG file), receipts table, subscriptions and renewals, budget periods and allocations, exchange-rate history, and an audit table written in the same transaction as every finance change.

**Rules enforced**
- Amounts are whole minor units plus a currency (USD cents, TZS); decimals such as `23.17` are rejected by the API (the admin form converts). CHECK constraints on amounts, currencies, statuses and date ranges.
- Only a payment row is cash paid. Overpayment, duplicate payment references (also under concurrency; tested with 5 parallel calls), paying a cancelled expense and cancelling an expense that has payments are refused. Nothing is deleted; cancel/void instead.
- Annualized cost (amount ÷ term × 12) is reported separately from cash paid. Estimated usage is shown apart and is never added to actual totals (tested).
- A TZS value exists only when you record the exchange rate you were charged. None was invented.
- Paying a renewal needs the real price; the renewal is booked as expense + payment and the next one is scheduled in one transaction.
- Access: `canManageFinance` in `lib/roles.js` (superadmin only today; widening to a finance role is one line). Support, customer and anonymous callers get 403/401 on every route (tested). Invoice files live under `services/api/private/finance` (git-ignored, never served statically), type-checked by file signature, downloaded only through the authenticated route.

**Spaceship record** (seeded by the migration): nijibu.app, Spaceship, USD 23.17 (2,317 cents), 2026-10-30, 24 months, renews 2028-10-30, Paid, invoice 9A-202610300658924; annualized USD 11.585/year. Payment method, payment reference and TZS equivalent are empty because they were not supplied; the renewal price is "not confirmed". Please confirm or supply them.

**Tests:** API 76 of 76 (8 new finance tests). Admin lint clean, build passes. **Not verified:** the Finance page was not opened in a browser, and the migration was applied only to the empty test database, not to your dev database. `down` drops the finance tables and their data; take a backup before any rollback.

## 11. M4 result (2026-11-25) — payout and webhook integrity

Migration `20240128000000_payout_integrity.js`; changes in `services/payments.js`, `registrationFee.js`, `paymentAlerts.js`, `routes/admin.js`.

- **F-03 concurrent payouts:** `sendPayout` claims the payout (`pending/failed → processing`, one atomic UPDATE) before calling the provider; only the claimer calls it, with a stable idempotency key `NJO<payment id>`. Eight parallel triggers produce one provider call (test; the same test fails on the old code). A payout left in `processing` is never retried automatically: after 15 minutes it raises a `PAYOUT_STUCK` alert, and a superadmin either marks it sent with the real transaction ID or resets it after checking no money left.
- **F-11:** a paid payment with no payout row (crash between steps) is repaired by the 20-second reconcile job and reported.
- **F-04 registration fee:** the database now allows one paid and one pending fee per worker phone; simultaneous taps charge once (test). The migration refuses to run if existing rows already break this, so you can review them first (a duplicate paid fee may need a refund).
- **F-05/F-22 webhooks:** replays are harmless (only a pending payment changes). A "paid" notice for an order we closed as failed becomes a `LATE_SUCCESS` alert, for a request already paid a `DUPLICATE_PAID` alert, each recorded once. If the provider reports an amount that differs from ours, the payment stays pending and the fundi is not paid (`AMOUNT_MISMATCH`). Every notice is logged in `webhook_events`.
- **F-06/F-08 authorization and audit:** retry, mark-sent, reset and the alert endpoints are superadmin only (care, customers and anonymous callers get 403/401, tested). Each payout action writes `payout_events` with the acting admin. A manual transaction ID can be used for only one sent payout.
- **F-07 (partial):** changing the payout number now notifies the worker. A password/OTP step-up before the change needs an app change and was not made, to keep the API contract.
- Audit tables carry plain ids without foreign keys on purpose so history survives any row deletion.

**Not done / unverified**
- Selcom payouts are still `NOT_BUILT`; the idempotency key is passed to `provider.payout` but a real provider call must be written and tested in the Selcom sandbox. The `amount` field name in Selcom's order-status answer is assumed and also needs sandbox confirmation (if it is absent the check is skipped).
- Late-success polling of old attempts is not added; such payments are caught only when Selcom notifies us.
- No admin screen for payment alerts yet (API only). Socket.IO limits (F-13), webhook source verification beyond the secret URL, JWT/admin session hardening (F-12) and rate-limit store (F-09) remain for a follow-up.
- API tests 83 of 83 pass on the test database; not run against real data.
