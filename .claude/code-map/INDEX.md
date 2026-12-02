# Code Map — RouteFlow

> Signature-level index of this repo. **Read this first; open only the files it points to.**
> Maintained by the `code-map` skill — update it surgically; trust the code over the map.
> Shas: hand notes reviewed to [`_meta.json`](_meta.json) `mappedSha` (hand landings only);
> [`generated/`](generated/README.md) (every file's exports and routes) at `generated.sha` (fleet job).

## Stack & shape

Multi-tenant delivery / route-management SaaS. **npm workspaces + Turbo** monorepo.

- **API** — [`apps/api`](api.md): NestJS 11, Prisma 7 + PostgreSQL, Redis (Socket.io), JWT auth.
  Everything tenant-scoped. Jest specs.
- **Web** — [`apps/web`](web.md): Next.js 14 App Router. The **golden reference** for
  flows/DTOs. Radix + Tailwind, TanStack Query, RHF + zod. Playwright e2e + Jest/RTL unit tests.
- **Mobile** — [`apps/mobile`](mobile.md): Expo 55 / RN 0.83, expo-router, multi-role. Mirrors
  web's API/DTOs/flows; only UI differs. Jest (pure-logic).
- **Packages** — [`packages`](packages.md): `types`, `ui`, `scanning`, `config`, `eslint-config`,
  `typescript-config`.
- **Deploy**: Railway via per-app Docker. `CMD = node dist/main.js` only — never auto-migrate.

## Entry points

- **api** → `apps/api/src/main.ts` — boots Nest on `:3000`, global prefix `/api/v1`, health
  `GET /api/v1/health`. Runs from compiled `dist/main.js` (watch mode is broken).
- **web** → `apps/web/app/layout.tsx` (+ `app/providers.tsx`) — `next dev` on `:3001`.
- **mobile** → `apps/mobile/app/_layout.tsx` — `expo start`. Deep-link scheme `routeflow://`.

## Build / test / run (from repo root)

| Action      | Command                                        |
| ----------- | ---------------------------------------------- |
| dev (all)   | `npm run dev`                                  |
| build       | `npm run build`                                |
| typecheck   | `npm run check-types`                          |
| lint        | `npm run lint` (per-workspace; no root config) |
| test        | `npm run test` (Jest: api, mobile, web)        |
| e2e         | `npm run test:e2e` (Playwright: web)           |
| format      | `npm run format`                               |
| db up/down  | `npm run db:up` / `npm run db:down`            |
| api rebuild | `cd apps/api && npx nest build`                |

## Where to find (global — cross-area greatest hits)

Every row here is a pointer, not a description — open the linked file for the real content.

| Need / symptom                                                 | Start at                                                                                                             |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Tenant isolation engine                                        | [`api`](api.md) → `src/prisma/prisma.service.ts` `forTenant()`                                                       |
| Global guard wiring (Throttler/Tenant)                         | [`api`](api.md) → `src/app.module.ts`                                                                                |
| Startup, CORS, helmet, secrets                                 | [`api`](api.md) → `src/main.ts` `assertSecrets()`                                                                    |
| Env config & secret derivation                                 | [`api`](api.md) → `src/config/configuration.ts`                                                                      |
| Auth (server)                                                  | [`api`](api.md) → `src/auth/`                                                                                        |
| Auth (web client, tokens, tenant cookie)                       | [`web`](web.md) → `lib/api-client.ts`, `lib/auth.ts`, `lib/tenant-cookie.ts`                                         |
| Auth (mobile, SecureStore)                                     | [`mobile`](mobile.md) → `lib/api-client.ts`, `lib/auth.ts`                                                           |
| A domain end-to-end (e.g. invoices)                            | api `src/invoices/` → web `app/(dashboard)/invoices/` → mobile `lib/api/invoices.ts`                                 |
| Money / line totals (round, boxed)                             | [`packages`](packages.md) → `pricing` (`computeLineSubtotal`/`normalizeBoxesPieces`/`roundMoney`)                    |
| Invoice↔Order sync (both directions) | api `invoices.service.ts` `reconcileOrderDraftInvoice` (fwd), `recomputeOrderFromInvoices` (back; stock: `backsync-stock-settle.ts`) |
| Delivered/billable basis for coverage (evidence, not status)    | `api/catchup-2026-09-21-src.md#invoices` — `invoices/delivered-basis-by-line.ts`                                     |
| MSRP / suggested retail on invoices                            | in-flight branch, NOT on master — see `api/where-to-find.md`                                                         |
| Duplicate purchase-invoice detection                           | [`api`](api/feature-modules-6.md) → `import/duplicate-match.service.ts`                                              |
| Supplier-statement reconciliation (AI)                         | [`api`](api/feature-modules-5.md) → `src/supplier-statements/`                                                       |
| Backdating an order (business date)                            | api `orders.service.ts` `parseOrderDate` (staff-only)                                                                |
| Sales agents & commissions (flag-gated)                        | [`api`](api/feature-modules-6.md) → `src/sales-agents/` (dark until `SALES_AGENTS` addon)                            |
| Lite invite-only plan / newly-enforced plan flags (2026-09-15) | [`api`](api/lite-plan.md) — cross-cutting, split out of `feature-modules-4.md`'s cap                                 |
| "When did the money land" on a payment                         | api `InvoicePayment.settledAt` vs `paidAt`; `bookkeeping.service.ts` `settledDateFilter`                             |
| Mobile scan-to-order (split view)                              | mobile `ScanOrderSheet.tsx` + `ScanTray.tsx` + `lib/scan-tray.ts`                                                    |
| Smoke / pre-push verify                                        | `npm run verify`/`smoke`/`post-deploy-check`; `smoke-check` skill                                                    |
| Root tooling, campaign infra, bug registry, Plane harness      | [`api`](api/root-tooling-campaign-infrastructure.md)                                                                 |
| Production data-integrity forensics                            | [`api`](api/root-tooling-campaign-infrastructure.md) → `data-integrity-report.mjs` + `repair-integrity.mjs`          |
| Test-tenant policy guard (allowlist)                           | `scripts/lib/test-tenants.cjs` `assertTestTenant`; policy in CLAUDE.md                                               |
| E2E Playwright                                                 | `apps/web/e2e/` — 6 spec files; `06-critical-paths.spec.ts` = money-math guard                                       |
| Autonomous regression (CI/CD)                                  | `.github/workflows/{ci,nightly,post-deploy}.yml`; `/regression` skill                                                |
| Routes / driver runs / POD                                     | api `src/routes/` → web `routes/`+`deliveries/` → mobile `(driver)/route/`                                           |
| Ad-hoc order trips / Deliveries                                | [`api`](api/feature-modules-3/trips.md) → `src/trips/` → web `deliveries/` → mobile `(operator)/trips/`              |
| Returns / RMA (incl. Returns Inside Order Creation)            | STANDARD flow: [`api`](api/feature-modules-3/returns.md) `returns/`. INLINE (PR-1a+): [`api`](api/returns-inline.md) |
| Developer mode (in-dev surfaces only)                          | [`web`](web.md)/[`mobile`](mobile.md) → `useDeveloperMode()`; addon-only since 2026-08-28                            |
| Recurring routes / order delivery split (2026-08-25)           | `RECURRING_ROUTES_ADDON`/`ORDER_DELIVERY_ADDON` — [`api`](api/feature-modules-3/routes.md)                           |
| Shared DTOs / enums                                            | [`packages`](packages.md) → `packages/types/index.ts`                                                                |
| Shared UI components / tokens                                  | [`packages`](packages.md) → `packages/ui/src/{web,mobile}/`                                                          |
| Security headers / CSP                                         | [`web`](web.md) → `next.config.mjs`                                                                                  |
| File uploads & signed URLs                                     | [`api`](api.md) → `src/uploads/`                                                                                     |
| Realtime (Socket.io)                                           | api `src/gateways/` → web `lib/socket.ts` → mobile `hooks/useSocket.ts`                                              |
| Inventory cost recompute / averageCost drift (B562)            | [`api`](api/feature-modules-4/inventory.md) → `replayProduct` gap detection; recompute UI hidden (#931)              |
| Deploy / Dockerfile / health                                   | per-app `Dockerfile` + `railway.toml`; `debug-deploy` skill                                                          |
| Product capability model (problem → P0/P1/P2)                  | [`docs/product/`](../../docs/product/README.md) — 15 domains                                                         |
| Marketing docs (product doc, strategy, content pack)           | [`docs/marketing/`](../../docs/marketing/README.md)                                                                  |
| Wholesaler onboarding (demo → live, 8 gated stages)            | [`docs/runbooks/wholesaler-onboarding.md`](../../docs/runbooks/wholesaler-onboarding.md)                             |
| Selling restrictions (Lane R), units_v1 order lines | [`api`](api/catchup-2026-09-21-src.md) → `selling-restrictions/`, `orders/unit-line-build.ts` → web `settings/restrictions/` |
| Product labels/categories, credit-limit guard | [`api`](api/catchup-2026-09-21-src.md) → `product-labels/`, `orders/credit-limit-guard.ts` |
| Tenant config snapshots (restore on re-upgrade) | [`api`](api/catchup-2026-09-21-src.md) → `billing/tenant-config-snapshot*.ts` → web admin `ConfigSnapshotsTab` |
| Scanning engine (shared), verify-turbo, release-health | [`packages`](packages.md) → `scanning`; [`api`](api/catchup-2026-09-21-scripts-schema.md) → `scripts/` |
| Purchase orders: create, receive, edit, close | [`api`](api/codemap-refresh-2026-11-22.md#purchase-orders-inventory) → `inventory/inventory.service.ts` `receivePurchaseOrder` |
| Vendor bills: create, receive, void, payments, PO gate | [`api`](api/codemap-refresh-2026-11-22.md#vendor-bills) → `vendor-bills/vendor-bills.service.ts`, `po-bill-match.ts` |
| Counter sale, park, void, pickup, day close | [`api`](api/codemap-refresh-2026-11-22.md#counter-sale-pickup) → `orders/counter-sale/counter-sale.service.ts` `ring`; web `CounterSaleScreen.tsx` |
| Order drafts: autosave, local mirror, resume | [`api`](api/codemap-refresh-2026-11-22.md#order-drafts) → `drafts/drafts.service.ts`; web `lib/order-draft/engine.ts` |
| Payment receipts: idempotency key, ref dedupe, edit | [`api`](api/codemap-refresh-2026-11-22.md#payment-receipts) → `invoices/payment-idempotency.ts`, `payment-ref-dedupe.ts` |
| Billing catch-up: claim, plan, checkout | [`api`](api/codemap-refresh-2026-11-22.md#billing-catchup) → `billing/catchup-claim.ts`, `catchup-plan.ts`, `catchup-checkout.service.ts` |
| Far-from-list price note | [`web`](web/landing-2026-11-26-w49.md) → `lib/far-from-list.ts` |
| Brand seam (mail and layout name, origin, logo) | [`api`](api/landing-2026-11-26-w49.md) → `src/common/brand.ts` |
| Invoice status colour, word and legend (staff screens) | [`packages`](packages/landing-2026-11-27-w51.md) → `types/invoice-status-tone.ts` |
| Admin correction of a delivered line, reopened-order routing | [`api`](api/landing-2026-11-27-w51.md) → `src/orders/delivered-line-correction.ts` |
| Payment terms (Net 7 to Net 365) | [`packages`](packages/landing-2026-11-27-w51.md) → `types/payment-terms.ts` |
| Business buckets on the platform tenant list | [`api`](api/landing-2026-11-27-w51.md) → `src/billing/tenant-bucket.ts` |
| Staff copy of invoice emails | [`api`](api/landing-2026-11-27-w51.md) → `src/invoices/invoice-staff-copy.ts` |
| QuickBooks history storage tables | [`api`](api/landing-2026-11-27-w51.md) → `src/legacy-import/import-history-models.ts` |
| Card-first gate: active business with no card asks for a payment link | [`api`](api/landing-2026-11-28-w52.md) → `src/billing/self-serve-plan-gate.ts` |
| Self-serve plan pick at checkout, applied when paid | [`api`](api/landing-2026-11-28-w52.md) → `src/billing/self-checkout-plan-pick.ts` |
| Admin edits a SENT invoice in place (policy, consent, epilogue) | [`api`](api/landing-2026-11-28-w52.md) → `src/invoices/issued-invoice-edit.ts` |
| Verify job cap and step budget, E2E report on a timeout | [`api`](api/landing-2026-11-28-w52.md) → `.github/workflows/ci.yml` |
| Orders kept out of a merge (money on it, kept-separate reasons) | [`api`](api/landing-2026-11-28-w53.md) → `src/orders/merge-lock-recheck.ts` `readKeptSeparate` |
| Ledger Record payment refuses a DRAFT (one payable rule) | [`api`](api/landing-2026-11-28-w53.md) → `src/bookkeeping/bookkeeping.service.ts` `writeLedgerPayment` |
| Verify session kill at its budget (setsid + pkill -s, exit 125) | [`api`](api/landing-2026-11-28-w53.md) → `scripts/ci-budget.sh` |
| Corrected-units sheet figures for test assertions | [`api`](api/landing-2026-11-28-w53.md) → `src/common/testing/corrected-units-sheet-figures.ts` |
| Subscription link-pending marker and holds | [`api`](api/landing-2026-11-29-w54.md) → `src/billing/link-pending.ts` |
| PO receive refuses a line named twice (DUPLICATE_LINE_ID) | [`api`](api/landing-2026-11-29-w54.md) → `src/inventory/po-receive-resolve.ts` |
| History import staging writer, batch routes, off switch | [`api`](api/landing-2026-11-29-w54.md) → `src/legacy-import/stage/stage-writer.ts` |
| Subscription term helpers (prorate, run-rate, yearSaving) | [`packages`](packages/landing-2026-11-29-w54.md) → `pricing/src/subscription-term.ts` |
| Stop age/ID requirement derived live | [`api`](api/landing-2026-11-29-w54.md) → `src/common/regulated-delivery.ts` `stopRegulatedRequirements` |
| Tester report intake | [`api`](api/landing-2026-11-29-w54.md) → `tools/ops-monitor/lib/intake.mjs` |
| Never-billed return split (truck returns, billed part only) | [`api`](api/landing-2026-11-30-w55.md) → `src/returns/never-billed-split.ts` |
| Invoice line grouping seed, frozen category label | [`api`](api/landing-2026-11-30-w55.md) → `src/invoices/invoice-line-grouping.ts` |
| Invoice lines grouped into category sections | [`packages`](packages/landing-2026-11-30-w55.md) → `pricing/src/invoice-line-groups.ts` |
| Customer Money card (balance, dues, credit, terms) | [`web`](web/landing-2026-11-30-w55.md) → `app/(dashboard)/customers/[id]/_components/CustomerMoneyOverview.tsx` |
| Standalone payment writer (own file) | [`api`](api/landing-2026-11-30-w55.md) → `src/invoices/standalone-payment-writer.ts` |
| Who may see cost and margin (maySeeCost) | [`api`](api/landing-2026-11-30-w55.md) → `src/common/cost-fields.ts` |
| Verify chain steps and timed runner | [`api`](api/landing-2026-11-30-w55.md) → `scripts/verify-chain.txt`, `scripts/verify-chain.mjs` |
| CI Verify lanes and the final Verify gate | [`api`](api/landing-2026-11-30-w55.md) → `scripts/ci-lanes.mjs` |
| Merge desk, review marks, fleet jobs | [`api`](api/landing-2026-11-30-w55.md) → `scripts/fleet/merge-desk.mjs` |
| Fleet routines register and hook modes | [`api`](api/landing-2026-11-30-w55.md) → `.claude/routines/register.json`, `modes.json` |
| Edit a paid or part-paid invoice in place (correctIssued, per-line credit) | [`api`](api/landing-2026-12-01-w56.md) → `src/invoices/invoice-edit-policy.ts` `creditByLineOf` |
| Issued-invoice edit DB harness (qa-* tenants) | [`api`](api/landing-2026-12-01-w56.md) → `src/invoices/testing/issued-edit-db-harness.ts` |
| Invoice-led switch, BILL_ONLY line edit mode (dark) | [`api`](api/landing-2026-12-01-w56.md) → `src/invoices/invoice-led.ts`, `src/orders/delivered-line-edit-mode.ts` |
| Settings reader needs a tenant (configReaderOf) | [`api`](api/landing-2026-12-01-w56.md) → `src/invoices/invoice-line-grouping.ts` |
| Receivables owed at the end of a past day (`at`) | [`api`](api/landing-2026-12-01-w56.md) → `src/receivables/receivables-reader.ts` `receivablesAtSql` |
| Collected-day rule, SQL and TS twins | [`api`](api/landing-2026-12-01-w56.md) → `src/invoices/invoice-balance-sql.ts` `collectedBeforeSql`, `src/common/calendar-date.ts` |
| Grid keyboard nav for inline editing (Enter, arrows, Escape) | [`web`](web/landing-2026-12-01-w56.md) → `lib/use-grid-nav.ts` |
| API type check in chunk programs (K=8, merge by file, line, column, code) | [`api`](api/landing-2026-12-02-infra-ci.md) → `apps/api/scripts/lib/check-types-chunks.mjs` |
| Docs-only push definition (size ratchet, SKIP_VERIFY audit) | [`api`](api/landing-2026-12-02-infra-ci.md) → `scripts/lib/docs-only.mjs` |
| Verify seat jumps (seat taken with no queue ticket) | [`api`](api/landing-2026-12-02-infra-ci.md) → `scripts/lib/verify-seats.mjs` `readSeatJumps` |
| CI resolve job: the one merge a run tests, no by-name merge-ref fetch | [`api`](api/landing-2026-12-02-infra-ci.md) → `scripts/ci/resolve-merge.mjs`, `.github/workflows/ci.yml` |
| Master-green probe, rate-limit floor (exit 3), fleet job runner `amberExitCodes` | [`api`](api/landing-2026-12-02-infra-ci.md) → `scripts/ci/master-green.mjs`, `scripts/fleet/jobs.mjs` |

- **Verification layers:** 4 — `npm run verify` (types+lint+test) → `post-deploy-check`
  (read-only authenticated probe) → `feature-smoke` (write-path, approved test tenant only) →
  Playwright e2e. `npm run regression` chains 1→2→3. Detail: `docs/testing/verification-matrix.md`.

## Areas

- [`api`](api.md) — NestJS API: 30+ tenant-scoped feature modules, the multi-file Prisma schema
  folder (`apps/api/prisma/schema/*.prisma` — 7 domain files, 125 models; split + guarded by
  `scripts/split-prisma-schema.mjs`), auth, finance. Split 2026-09-13 into `api/*.md` parts —
  this file is now a table of contents; see `api.md`'s own module-index table.
- [`web`](web.md) — Next.js dashboard (operator), platform-admin panel, buyer portal, marketing.
  Split 2026-09-13 into `web/*.md` parts — see `web.md`'s module-index table.
- [`mobile`](mobile.md) — Expo multi-role app: `(auth)`, `(customer)`, `(driver)`, `(operator)`,
  `(tenant)`. Split 2026-09-13 into `mobile/*.md` parts — see `mobile.md`'s module-index table.
- [`packages`](packages.md) — shared `types`, `ui`, and build/config presets. Under the 100,000
  byte area cap — kept as a single file.

## How to navigate

1. Read this INDEX. Pick the area(s) the task touches from the table above.
2. Open that `<area>.md` — now a short table of contents — and pick the ONE part row your
   task needs (e.g. `api/feature-modules-3.md`, not all of `api/*.md`).
3. Open only that part file. Expand outward only where an entry's cross-refs say a change
   ripples.
4. After editing, update the touched entries in the part file (not here, unless the pointer
   itself changed) and bump `_meta.json`.
