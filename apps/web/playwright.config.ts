import { defineConfig, devices } from "@playwright/test";
import path from "path";
import { e2eAuthDir } from "./lib/e2e-auth-dir";
import { e2eRunOptions } from "./lib/e2e-run-options";
import { requireBaseUrl } from "./lib/e2e-setup-guard";
import { isLocalOnlyLane } from "./lib/local-fulfilment-guard";
import { selectSuite, suiteFromEnv } from "./lib/e2e-suites";

/**
 * Playwright configuration for full Chrome UI coverage against Railway.
 *
 * Required env vars (create .env.playwright or export before running):
 *   PLAYWRIGHT_BASE_URL   — REQUIRED, no default (unset/empty aborts the run). Local: http://localhost:3001.
 *                           A non-local target is human-only: it needs GITHUB_ACTIONS=true (CI) or a
 *                           human's explicit E2E_ALLOW_REMOTE_AUTH=1 — an agent must never set either.
 *   PLAYWRIGHT_TENANT_SLUG — tenant slug for operator / customer tests
 *
 * Run commands:
 *   npx playwright test                     # headless, all specs
 *   npx playwright test --headed            # headed (watch mode)
 *   npx playwright test e2e/01-super-admin  # single spec
 *   npx playwright test --reporter=html     # HTML report
 *
 * Auth strategy:
 *   A "setup" project runs first and authenticates each role once, saving
 *   browser storage state to e2e/setup/.auth/*.json. Role-specific projects
 *   depend on "setup" and load that state, so tests start already logged-in
 *   without re-hitting the login endpoint on every beforeEach.
 */

// No default: an unset PLAYWRIGHT_BASE_URL used to resolve to PRODUCTION, so a forgotten inline
// variable pointed every login at the live site. requireBaseUrl() throws instead — see
// lib/e2e-setup-guard.ts (the setup project additionally vets locality + tenant).
const BASE_URL = requireBaseUrl();

// Workers, retries, trace and the @quarantine skip (LT-5): defaults unchanged; see lib/e2e-run-options.ts.
const RUN = e2eRunOptions(process.env);

// Path to the pre-authenticated storage state files created by the setup project
const AUTH_DIR = e2eAuthDir();

// P6: E2E_SUITE picks the app or the marketing projects (lib/e2e-suites.ts); unset runs every
// project. The marketing suite is signed out, so it skips the global setup (operator sign-in, seed).
const SUITE = suiteFromEnv(process.env);

const config = defineConfig({
  testDir: "./e2e",
  globalSetup: SUITE === "marketing" ? undefined : "./e2e/setup/global.setup.ts",
  fullyParallel: false, // sequential within a spec; specs run in parallel
  forbidOnly: !!process.env.CI,
  retries: RUN.retries, // default 2: Railway can have cold-start latency
  workers: RUN.workers, // default 1 on CI, 2 locally
  // The gate skips @quarantine titles (each listed in e2e/quarantine.json with a 14-day expiry);
  // E2E_INCLUDE_QUARANTINE=1 runs them (nightly).
  grepInvert: RUN.grepInvert,

  timeout: 60_000, // 60 s per test (Railway cold-start latency)
  expect: { timeout: 15_000 }, // 15 s per assertion

  reporter: [
    [process.env.E2E_REPORTER === "line" ? "line" : "list"], // the nightly sets line: errors print as they happen
    ["html", { outputFolder: "playwright-report", open: "never" }],
    // Machine-readable results for scripts/campaign-check.mjs (the bug-register
    // campaign's gate reads passed/skipped per REG-B### title). Path is relative
    // to this config file; .campaign/runs/ at the repo root is gitignored.
    ["json", { outputFile: "../../.campaign/runs/web-e2e.json" }],
  ],

  use: {
    baseURL: BASE_URL,
    browserName: "chromium",
    headless: !process.env.PLAYWRIGHT_HEADED,
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    trace: RUN.trace,
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
  },

  projects: [
    // ── Auth setup ─────────────────────────────────────────────────────────────
    // Runs once before dependent projects; creates per-role storage state files.
    {
      name: "setup",
      testMatch: /setup\/auth\.setup\.ts/,
      use: { ...devices["Desktop Chrome"] },
    },

    // ── Super Admin tests ──────────────────────────────────────────────────────
    {
      name: "super-admin",
      testMatch: /01-super-admin\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "super-admin.json"),
      },
    },

    // ── Backoffice web cards (BO-01 …): super-admin, approved test tenants only ──
    {
      name: "bo-web",
      testMatch: /(bo-web-.*|setup-widths)\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "super-admin.json"),
      },
    },

    // ── Operator tests ─────────────────────────────────────────────────────────
    {
      name: "operator",
      testMatch: /02-operator\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Customer tests ─────────────────────────────────────────────────────────
    {
      name: "customer",
      testMatch: /03-customer\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "customer.json"),
      },
    },

    // ── Buyer portal tests ─────────────────────────────────────────────────────
    // No pre-auth needed — buyer tests handle their own auth flows.
    {
      name: "buyer",
      testMatch: /04-buyer-portal\.spec\.ts/,
      use: { ...devices["Desktop Chrome"] },
    },

    // ── Cross-cutting tests ────────────────────────────────────────────────────
    // No storageState — each CC test manages its own auth/logout scenarios.
    // They run after all role tests so the throttle window is clear.
    {
      name: "cross-cutting",
      testMatch: /05-cross-cutting\.spec\.ts/,
      use: { ...devices["Desktop Chrome"] },
    },

    // ── Auth & password flows ──────────────────────────────────────────────────
    // No project-level storageState — most of these tests exercise login,
    // forgot-password and reset states, so they manage their own auth. The
    // session-expiry / settings-password block inside the spec opts into the
    // operator state via test.use(), so it needs "setup" to have run first.
    {
      name: "auth-password",
      testMatch: /07-auth-password\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"] },
    },

    // ── Critical-path regression tests ────────────────────────────────────────
    // Money-math and core integrity checks — run after every deploy.
    // Uses operator auth state; no mutations (safe against production data).
    {
      name: "critical-paths",
      testMatch: /06-critical-paths\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Create-order Escape scoping (WP-1) ────────────────────────────────────
    // Uses operator auth state; exercises the order-builder Escape/draft flow.
    // The spec shipped without this project entry, so it NEVER ran.
    {
      name: "create-order-escape",
      testMatch: /08-create-order-escape\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Held (inactive / suspended) customers in the new-sale pickers (W-1918) ──
    // Operator auth; the customer search answers are mocked with page.route, nothing is written to the tenant.
    {
      name: "held-customers-pickers",
      testMatch: /w1918-held-customers-in-pickers\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Regulated compliance smoke ─────────────────────────────────────────────
    // Report-panel UX on /compliance/[categoryId] with every regulated endpoint
    // mocked — no mutations reach any tenant. Self-skips on web builds that
    // predate the report-panel UX, so it is safe to run before the deploy.
    {
      name: "regulated-compliance",
      testMatch: /09-regulated-compliance\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Product demand card ────────────────────────────────────────────────────
    // Sales Demand chart on /products/[id]; every endpoint mocked, so it reaches
    // the never-sold and empty-window states live data cannot. Self-skips on web
    // builds that predate the card.
    {
      name: "product-demand",
      testMatch: /11-product-demand\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Open orders card ────────────────────────────────────────────────────────
    // "Open orders" on /products/[id], above Sales; every endpoint mocked, writes nothing,
    // 390/768/1280 overflow + screenshots. Self-skips on web builds that predate the card.
    {
      name: "product-open-orders",
      testMatch: /77-product-open-orders\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Counter "Today's sales" sheet (POS-7b-2) ───────────────────────────────
    // Mocked reads only (POS-7b-1 contract); 1440/768/390 + 80 mm print emulation.
    {
      name: "counter-todays-sales",
      testMatch: /70-counter-todays-sales\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },
    // ── Rows 342 + 345: hand-over stamp, close form, Z report, counter copy (mocked reads, 1440 / 390) ──
    {
      name: "day-close-ux",
      testMatch: /74-day-close-ux\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },
    // ── R7b Batch 3: the counter return form + New Return by number (mocked reads) ──
    {
      name: "counter-return",
      testMatch: /75-counter-return\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },
    // ── Dashboard CLS (PKG-8) ──────────────────────────────────────────────────
    // /dashboard layout shift with every read delayed 2 s; read-only.
    {
      name: "dashboard-cls",
      testMatch: /69-dashboard-cls\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Dashboard edit mode (W-1497 PR-C) ─────────────────────────────────────
    // Hide a widget, Done, reload; Reset. Touches only the e2e operator's own layout.
    {
      name: "dashboard-edit",
      testMatch: /dashboard-edit.spec.ts/,
      // after dashboard-cls: both write the same operator's own layout, so they must not race
      dependencies: ["setup", "dashboard-cls"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── CSV export then and there ──────────────────────────────────────────────
    // Products export popover, per-card analytics CSVs, product insights export;
    // every endpoint mocked. Self-skips on builds predating each control.
    {
      name: "csv-export",
      testMatch: /63-csv-export\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Search survives Back ───────────────────────────────────────────────────
    // Back-navigation restoration of a list search — the one behavior no other spec
    // covers (nothing else in the suite calls goBack). Read-only: it types in search
    // boxes and navigates, and mutates nothing. Self-skips on builds predating the
    // URL-backed search.
    {
      name: "search-back-nav",
      testMatch: /12-search-back-nav\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Boxed order entry (WP2-13) ─────────────────────────────────────────────
    // Cases/pieces proration read live off the order builder UI. Read-only: it
    // never places the order — it Escapes out, which auto-parks a draft the
    // spec's own afterEach deletes. Uses operator auth state.
    {
      name: "boxed-order-entry",
      testMatch: /13-boxed-order-entry\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Pack-size prompt (WP2-14) ──────────────────────────────────────────────
    // Product-create modal's parser refusal contract (HIGH pre-fills,
    // AMBIGUOUS refuses empty, PIECE_UNIT renders nothing). Read-only: never
    // saves — the modal is always closed by hand, "Create Product" never clicked.
    {
      name: "pack-size-prompt",
      testMatch: /14-pack-size-prompt\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Stock-count UI (WP3-15) ────────────────────────────────────────────────
    // Inventory → Stock Count tab session lifecycle. Discard-only: never
    // commits a session, so zero stock impact by construction.
    {
      name: "stock-count-ui",
      testMatch: /15-stock-count-ui\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Variant-split UI (WP3-16) ──────────────────────────────────────────────
    // "Assign to variants" modal on a parent product. Cancel-only: never
    // applies the split.
    {
      name: "variant-split-ui",
      testMatch: /16-variant-split-ui\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Buyer shop density + product detail (WP3-17) ───────────────────────────
    // No pre-auth needed — self-contained register→invite→accept dance, same as
    // the "buyer" project. A spec without its own project entry never runs.
    {
      name: "buyer-shop",
      testMatch: /17-buyer-shop-density-detail\.spec\.ts/,
      use: { ...devices["Desktop Chrome"] },
    },

    // ── Sales-agents entitlement gate (PR-D 18) ────────────────────────────────
    // Reads the tenant's live addon flag and asserts the nav entry / locked card
    // match it. Read-only: GETs and renders only — nothing is created or approved.
    // Uses operator auth state; the spec reads its token out of that session.
    {
      name: "sales-agents-gate",
      testMatch: /18-sales-agents-gate\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Compliance-pack entitlement gate (tobacco consolidation, 19) ──────────
    // Reads the tenant's live addon flag and asserts the /tobacco redirect and
    // the hub's locked/unlocked state match it. Read-only: GETs and renders only.
    {
      name: "compliance-pack-gate",
      testMatch: /19-compliance-pack-gate\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },
    // ── Ad-hoc trip builder entitlement gate (WP12, spec 20) ────────────────────────
    // Reads the tenant's live order_delivery addon flag and asserts the orders
    // bulkbar action / trip-builder deep-link match it. Read-only: GETs and
    // renders only — Build/Create trip/Send are never clicked.
    // Uses operator auth state; the spec reads its token out of that session.
    {
      name: "trip-builder-gate",
      testMatch: /20-trip-builder-gate\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // ── Destructive-write guards (F02b, spec 21) ───────────────────────────────
    // REG-B24 / REG-B130 / REG-B154: products + customers bulk-delete confirm
    // dialogs, the guarded-product skip report, the customer soft-delete branch,
    // and the products selection reset. Mutating but self-contained: it creates
    // its own `E2E B2x …` throwaway product/customer fixtures on the approved
    // seed tenant and never destroys a discovered record — the guarded product
    // it selects is the one bulkDelete must SKIP.
    // Uses operator auth state; the spec reads its token out of that session.
    {
      name: "destructive-guards",
      testMatch: /21-destructive-guards\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // ── Payment-status truth (F03, spec 22) ────────────────────────────────────
    // REG-B11: a DRAFT (unconfirmed) InvoicePayment must be VISIBLE on the
    // invoice payment-history row with a "Draft - unconfirmed" badge, while
    // being excluded from every money SUM (balanceDue, dashboards, documents).
    // The server half is T1-proven in apps/api; this spec is the T2 leg and
    // proves the badge against the DEPLOYED build.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS - see 08-create-order-escape's
    // header for the precedent where exactly that happened and a spec sat dead.
    {
      name: "payment-truth",
      testMatch: /22-payment-truth\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // ── History panel (W-1504 T37, spec 97) ─────────────────────────────────────
    // A credit-note void shows in its History panel by label and reason. Writes one throwaway customer and one 1.00
    // note on the e2e seed tenant. WITHOUT THIS ENTRY THE SPEC NEVER RUNS - see 22-payment-truth's precedent.
    {
      name: "audit-history-panel",
      testMatch: /97-audit-history-panel\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "tenant-admin.json") },
    },

    // ── Run-settlement visibility (F05, spec 23) ───────────────────────────────
    // REG-B167: a COMPLETED run's detail page must surface its settlementNote,
    // the SIGNED settlementVariance, and the legacy run.notes a pre-F05 mobile
    // build wrote its settlement text to — cash discrepancies currently close
    // invisibly. The server half (settlement endpoint, cash truth, the
    // close-unsettled backstops) is T1-proven in apps/api; this spec is the T2
    // leg and proves the read surface against the DEPLOYED build.
    // Mutating but self-contained: it creates its own stopless `E2E B167 …`
    // route + run, settles and closes THAT run, and touches nothing it did not
    // create. No at-door collection, so no driver_payments addon is needed.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS - see 08-create-order-escape's
    // header for the precedent where exactly that happened and a spec sat dead.
    {
      name: "run-settlement",
      testMatch: /23-run-settlement-note\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // ── Migration hub connector gate (F17, spec 25) ────────────────────────────
    // REG-B08: Start migration must be disabled and relabelled "Connector coming
    // soon" for sources with connected: false (Zoho Books, QuickBooks), and stay
    // enabled for CSV. Read-only: Start is never clicked, so no job is created.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS - see 22-payment-truth's precedent.
    {
      name: "migration-hub-gate",
      testMatch: /25-migration-hub\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "tenant-admin.json") },
    },

    // ── Payments-import duplicate reporting (F17, spec 26) ─────────────────────
    // REG-B99 web leg: /settings/import must surface importPayments' new
    // `duplicates` count in the success toast summary and the Customer Payments
    // card's result badge (the server half is jest-proven in apps/api).
    // Fully mocked: POST /import/payments is intercepted, so no CSV is ever
    // uploaded and nothing on the tenant is written.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS - see 22-payment-truth's precedent.
    {
      name: "import-duplicates",
      testMatch: /26-import-duplicates\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "tenant-admin.json") },
    },

    // ── Order-edit pricing readiness gate (F06, spec 24) ───────────────────────
    // REG-B62: the order-edit page's add-product and substitute controls must
    // stay disabled (with a "Loading customer pricing…" hint) until the
    // customer detail + customer-price queries settle, so a line can never be
    // added or substituted at a transient list price before the customer's
    // contracted tier loads. Makes the race deterministic via `page.route`
    // holding GET /customers/:id rather than racing real network timing.
    // Mutating but self-contained: creates its own throwaway `E2E B62 …`
    // customer + two products + a DRAFT order on the approved seed tenant and
    // deletes nothing (same tolerance 21-destructive-guards/22-payment-truth's
    // own throwaway fixtures take). NOT part of F06's red gate — this spec
    // proves a client-side query race with no web unit runner behind it
    // (campaign decision D1), so it runs only against the DEPLOYED site and is
    // expected red until F06 ships.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's
    // header for the precedent where exactly that happened and a spec sat dead.
    {
      name: "order-edit-pricing",
      testMatch: /24-order-edit-pricing\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // W-4026: the add box on Edit order is on screen without scrolling (20 lines, 1440 and 390).
    {
      name: "order-add-box-in-view",
      testMatch: /order-add-box-in-view\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // ── units_v1 deploy gate: order → edit → invoice lane (#2233, spec 53) ────
    // SA-390: a Case line survives create (server truth in base pieces, SA-388),
    // order-detail display ("3 Cases"), a price-only edit through the web UI
    // (qty/boxes unchanged), and invoice-from-order (the invoice shows the unit
    // too). Self-provisions via the API against the standing units_v1 fixture
    // (`e2e-seed.js`'s `ensureUnitsFixture`, #2195) and the shared
    // "E2E Fixture Deli Three" customer; a missing fixture is a hard failure,
    // never a skip. Mutating but self-contained: leaves one PENDING order + one
    // invoice on e2e-routeflow (same no-cleanup tolerance 21/22/24's own
    // throwaway fixtures take — neither resource has an API delete).
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's
    // header for the precedent where exactly that happened and a spec sat dead.
    {
      name: "units-order-lane",
      testMatch: /53-units-order-lane\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // VU-4a (B1218): the invoice unit picker. Needs the Case-default fixture (e2e-seed.js) and flag.units_v1.
    {
      name: "units-invoice-lane",
      testMatch: /54-units-invoice-lane\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // I-101 item 6: the 10 / 200 / 4800 ladder on two variants of one family, order -> invoice at Case and Pallet.
    // Builds its own family through the API (leaves one family, two variants, and an order + invoice per level on
    // e2e-routeflow; same no-cleanup tolerance as 53/54). WITHOUT THIS ENTRY THE SPEC NEVER RUNS.
    {
      name: "units-ladder-three-level",
      testMatch: /55-units-ladder-three-level.spec.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // ── W-2854: a SPECIAL-tier price saves with no reason (spec 48) ─────────────
    // Same posture as order-edit-pricing above — a client-side requirement
    // with no web unit runner behind it, so this runs only against a live app
    // instance (deploy-triggered or `local:e2e`), self-provisions its own
    // customer/product/order fixtures, and deletes nothing.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's
    // header for the precedent where exactly that happened and a spec sat dead.
    {
      name: "special-tier-reason-required",
      testMatch: /48-special-tier-reason-required\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // ── Cancelled-order "editing closed" banner (F07, spec 27) ────────────────
    // REG-B10: the operator order-detail page must explain WHY the edit window
    // is closed on a CANCELLED order ("Order cancelled — editing closed")
    // instead of silently dropping the Edit Items button. The server already
    // emits editWindow.closedReason "STATUS"; only the page's render condition
    // is wrong, so this has no jest half — it is R17's ONLY proof.
    // Mutating but self-contained: it creates its own throwaway `E2E B10 …`
    // customer + product + PENDING order on the approved seed tenant and
    // API-deletes the order in a `finally`, pass or fail. NOT part of F07's red
    // gate — it runs only against the DEPLOYED site and is expected red until
    // F07 ships.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's
    // header for the precedent where exactly that happened and a spec sat dead.
    {
      name: "cancelled-edit-banner",
      testMatch: /27-cancelled-edit-banner\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // ── PKG-6: dashboard shell skip link (no hash, one Back) + reduced-motion pin + shell no-regress (spec 66).
    {
      name: "shell-skip-link-motion",
      testMatch: /66-shell-skip-link-motion\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // ── B1219: a single fuzzy scan match asks "Did you mean ...?" in Create Order (spec 70).
    {
      name: "scan-did-you-mean",
      testMatch: /70-scan-did-you-mean\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // ── PKG-4: Create Order customer keyboard (ArrowDown+Enter, Tab parity, Escape closes the list) + Change customer Undo (spec 68).
    {
      name: "create-order-customer-keyboard",
      testMatch: /68-create-order-customer-keyboard\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // ── Settings search (settings-search.spec.ts): carrier / low stock / clear at 1440 and 390. READ-ONLY.
    {
      name: "settings-search",
      testMatch: /settings-search\.spec\.ts/,
      dependencies: ["setup"],
      // tenant admin: the spec opens the Low-stock digest, an admin-only setting (an OPERATOR never sees it)
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "tenant-admin.json") },
    },

    // ── Feature access on a phone (W-2228): the sheet and its Save at 390 x 844. READ-ONLY (the permissions read is mocked).
    {
      name: "feature-access-phone",
      testMatch: /feature-access-phone\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "tenant-admin.json") },
    },

    // ── #2791: /invoices/[id]/edit redirects a pending-mirror draft to its order (spec 64).
    {
      name: "invoice-edit-pending-mirror",
      testMatch: /64-invoice-edit-pending-mirror\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // ── Row 711: a boxed invoice line's Boxes / Pieces / Unit Price each hit-test to themselves (spec 78).
    {
      name: "invoice-edit-boxed-qty-hit",
      testMatch: /78-invoice-edit-boxed-qty-hit\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // ── B1188: Settings invoice-numbering card, preview + confirm copy (spec 67). READ-ONLY:
    // never clicks Confirm; asserts no write request leaves the page.
    {
      name: "invoice-numbering-card",
      testMatch: /67-invoice-numbering-card\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "tenant-admin.json") },
    },

    // ── Recurring-template edit + standing-order item edit (F13, spec 30) ──────
    // REG-B92: /invoices/recurring/[id]/edit exists and persists a schedule/notes
    // change; every list card links to it. REG-B09: the Edit Standing Order modal
    // persists item adds and qty changes through PATCH `items`. REG-B106 web leg:
    // after Run Now the card shows the recorded "Succeeded" outcome (the API write
    // is jest-proven in apps/api). Mutating but self-contained: throwaway
    // `E2E B09 …` / `E2E B92 …` fixtures on the approved seed tenant; the recurring
    // template is created with nextRunAt in 2099 and deactivated in a `finally` so a
    // leaked row can never fire the midnight cron, and the Run Now invoice is voided
    // there too. NOT part of F13's red gate; runs only against the DEPLOYED site and
    // is expected red until F13 ships.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's header.
    {
      name: "recurring-standing",
      testMatch: /30-recurring-standing\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // Un-quarantined 2026-09-03 (L-050, #598/#607): only spec 32 (active-sessions) needed a
    // dedicated seeded user — it logs in fresh as e2e_sessions_op and only ever revokes ITS OWN
    // sessions, so it must never consume the shared admin/e2e_admin every storageState:
    // operator.json project also loads. Spec 31 (impersonation-signout) mutates only its own
    // fresh session and stayed on the shared e2e_admin (as on master). e2e_sessions_op is seeded
    // by apps/api/scripts/e2e-seed.js. B138/B155 were never discharged during the quarantine
    // (L-041: a skip is not a discharge).
    // ── Impersonation sign-out (F14, spec 31) ──────────────────────────────────
    // REG-B138: while impersonating, the avatar menu offers "Exit impersonation"
    // and never "Sign out"; exiting POSTs no /auth/logout and the impersonated
    // TENANT_ADMIN's session count is unchanged (server-side, read through a token
    // the UI never touches). No storageState — the spec manages the super-admin
    // and tenant-admin sessions itself. Skips (NOT a discharge — L-041) until
    // PLAYWRIGHT_SA_* are set and e2e-seed.js has seeded `e2e_admin` on the target.
    // Targets e2e-routeflow BY SLUG, never `tenants?limit=1`.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's precedent.
    {
      name: "impersonation-signout",
      testMatch: /31-impersonation-signout\.spec\.ts/,
      use: { ...devices["Desktop Chrome"] },
    },

    // ── Active Sessions identity (F14, spec 32) ────────────────────────────────
    // REG-B155: a session row captured BEFORE a refresh-token rotation is still
    // listed (same id, same createdAt) and can be revoked; the revoke bites (the
    // rotated token then 401s); a failed revoke re-syncs the list, and a sign-out-all
    // whose revokes all fail reports the failure instead of faking success. NO storageState
    // on purpose — the spec revokes its OWN fresh login (e2e_sessions_op) and must never
    // consume the shared operator.json refresh token.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's precedent.
    {
      name: "active-sessions",
      testMatch: /32-active-sessions\.spec\.ts/,
      use: { ...devices["Desktop Chrome"] },
    },

    // ── Calendar-date correctness (F25, spec 34) ───────────────────────────────
    // REG-B59 / REG-B91: a stored UTC-midnight calendar date (a run's
    // scheduledDate, a customer license's expiresAt) rendered and round-tripped
    // a day early for any viewer west of UTC. `timezoneId` pins the browser to
    // America/Los_Angeles so the regression is actually observable — under the
    // suite's default (unset) timezone the bug never disagrees with the stored
    // day and this project would pass a broken build. Deploy-only proof, not
    // part of the jest red gate (T1/T2 are proven directly there); this project
    // resolving via `npx playwright test --list` is what discharges the pre-merge
    // check, the deploy-signal e2e run discharges B59/B91 themselves.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's precedent.
    {
      name: "calendar-dates",
      testMatch: /34-calendar-dates\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
        timezoneId: "America/Los_Angeles",
      },
    },

    // ── Web print surfaces (WP4, spec 38) ──────────────────────────────────────
    // R6.6/R6.10: the invoices-list row Print button must not trigger the
    // row's own navigate-to-detail click handler, and `@media print` must
    // hide the dashboard chrome. Fully mocked — no writes to any tenant.
    // Cloned from "calendar-dates" (name + spec + operator storageState reused).
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's precedent.
    {
      name: "line-note-print",
      testMatch: /38-line-note-print\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Credit-note wallet UI (F09, spec 28) ───────────────────────────────────
    // REG-B19 / REG-B18: invoice number over raw UUID on the credit-notes list
    // and detail pages, and no "Issue Credit Note" affordance. Fully mocked —
    // no writes to any tenant. Uses operator auth state.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's precedent.
    {
      name: "credit-note-wallet",
      testMatch: /28-credit-note-wallet\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Apply advance to invoice (F09, spec 38) ────────────────────────────────
    // REG-B13: web's invoice detail page can now apply a customer's
    // advance-payment wallet balance (previously mobile-only — the web hook
    // had zero callers). Mutating but self-contained: a throwaway `E2E B13 …`
    // customer + invoice on the approved seed tenant, same residue tolerance
    // 21/22/24/27/28/29 already take. Uses operator auth state.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's precedent.
    {
      name: "apply-advance",
      testMatch: /38-apply-advance\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Returns lifecycle (F08, spec 29) ───────────────────────────────────────
    // REG-B166: the returns list search box must actually filter (return #,
    // order #, or customer). REG-B75: the list's Value column and the "Total
    // Return Value" KPI must read the billed refund estimate, not $0.00.
    // REG-B21 + REG-B82: a PENDING return can be cancelled from the detail
    // page, and a cancelled return releases its quota so a second return
    // against the same order succeeds. Mutating but self-contained: throwaway
    // `E2E B08 …` product/customer/order/return fixtures on the approved seed
    // tenant, same residue tolerance 21/22/24/27/28 already take (a DELIVERED
    // order with an invoice and returns against it isn't staff-deletable
    // anyway). NOT part of F08's red gate — it runs only against the DEPLOYED
    // site (no local Playwright — test-plan.md) and is expected red until F08
    // ships. WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's
    // header for the precedent where exactly that happened and a spec sat dead.
    {
      name: "returns-lifecycle",
      testMatch: /29-returns-lifecycle\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Choose-plan routing (F18, spec 33) ─────────────────────────────────────
    // REG-B58: the /choose-plan chooser must route an in-place plan change
    // through POST /billing/subscription (upgrade) or
    // /billing/subscription/downgrade (downgrade) per the quote's `change`
    // classification, never through the fresh-subscribe endpoint. Fully
    // mocked — no writes to any tenant. Uses operator auth state.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's
    // header for the precedent where exactly that happened and a spec sat dead.
    {
      name: "change-plan-routing",
      testMatch: /33-change-plan-routing\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Route delivery-window dispatch warning (F12, spec 35) ──────────────
    // REG-B161 web leg (T2/T4): the template page's Optimize toast must name
    // the stop(s) that miss their delivery window, and the Dispatch modal
    // must warn about them and gate "Dispatch" behind an explicit
    // acknowledge. Mutating but self-contained: creates its own throwaway
    // `E2E B161 …` route + two customers (one with an always-infeasible
    // delivery window) on the approved seed tenant and cleans up nothing,
    // the same tolerance 21/22/23/24's own throwaway fixtures already take.
    // NOT part of F12's local red gate (apps/api's jest lane proves T1-T3) —
    // runs only against the DEPLOYED site and is expected red until F12
    // ships.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's
    // header for the precedent where exactly that happened and a spec sat dead.
    {
      name: "route-windows",
      testMatch: /35-route-windows\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── List caps / silent truncation (F16, spec 37) ───────────────────────────
    // REG-B12 / REG-B80 / REG-B144 / REG-B110: the invoices KPI bar, the
    // payment receipt page, orders search, and the customer statement tiles
    // must all stop silently truncating past a hardcoded fetch-everything
    // limit. Mutating but self-contained: throwaway `E2E B144 …` / `E2E B80
    // …` / `E2E B110 …` customer/invoice/order fixtures on the approved seed
    // tenant, left behind like 21/22/24/27/28's own throwaway fixtures. NOT
    // part of F16's local red gate (apps/api's jest lane proves T1-T6) — runs
    // only against the DEPLOYED site and is expected red until F16 ships.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's
    // header for the precedent where exactly that happened and a spec sat dead.
    {
      name: "list-caps",
      testMatch: /37-list-caps\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Marketing site port (spec 36) ──────────────────────────────────────────
    // Signed-out throughout — no storageState, no "setup" dependency. Proves T1
    // (per-route chrome/copy), T2 (mobile sheet/sign-in/contact-form/tabs/FAQ),
    // T3 (internal link crawl), T12 (mobile UA still reaches the marketing site).
    // Desktop Chrome by default; T2's mobile assertions opt into
    // devices["iPhone 13"] inside the spec via test.use() on that describe block.
    // NOT part of the local red gate (test-plan.md "Harness notes") — this
    // project resolving/running is the post-deploy proof, same convention as
    // 08-create-order-escape's precedent for "without this entry the spec never
    // runs".
    {
      name: "marketing",
      testMatch: /36-marketing-site\.spec\.ts/,
      dependencies: [],
      use: { ...devices["Desktop Chrome"] },
    },
    // Public site proof suite (spec 85: T1 print, T2 headings without a scroll, T9 phone heading
    // rise, T12 parity): geometry, print media and the parity diff for the signed-out site. Plan:
    // .claude/pipeline/2026-11-13-site-wheel-print/README.md. Signed out, `dependencies: []`, no
    // storage state; it blocks the analytics host so visits are never counted. The post-deploy job
    // runs every project, so only specs that are green on master match here (review S9). Spec 84
    // (the wheel, T3-T8, ~16 min on one worker) is the local-lane "site-proof-wheel" project below,
    // kept out of the post-deploy and CI runs for time. Same convention as "marketing": WITHOUT THIS
    // ENTRY THE SPEC NEVER RUNS.
    {
      name: "site-proof",
      // 96 holds the T16 plants (SA-1203 A11); its tests exist only when T16_PLANTS=1.
      testMatch: /(85-site-proof-pages|96-site-t16-plants)\.spec\.ts/,
      dependencies: [],
      use: { ...devices["Desktop Chrome"] },
    },
    // Site type/alignment (spec 86, T49-T53) and site speed budget (spec 87, T44): signed out,
    // `dependencies: []`, no storage state. Same convention as "site-proof": WITHOUT THESE ENTRIES
    // THE SPECS NEVER RUN. The post-deploy job runs every project, so each spec must be green on
    // master: T50-T52 turn green only after lanes 2.1b and 2.3-inner land (waves 2-3), so the
    // rebrand branch must not reach master before then.
    {
      name: "site-type-alignment",
      testMatch: /86-site-type-alignment\.spec\.ts/,
      dependencies: [],
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "site-speed",
      testMatch: /87-site-speed\.spec\.ts/,
      dependencies: [],
      use: { ...devices["Desktop Chrome"] },
    },
    // Site waves 2-3 (specs 88-94): one spec file per lane, signed out, `dependencies: []`, no
    // storage state. Same convention as "site-proof": lanes add spec files, never edit this entry.
    {
      name: "site-waves",
      testMatch: /(8[89]|9[0-5])-site-w[234]-[a-z0-9-]+\.spec\.ts/,
      dependencies: [],
      use: { ...devices["Desktop Chrome"] },
    },
    // Auth interface redesign (spec 46) — same convention as "marketing":
    // NOT part of the local red gate (test-plan.md "Harness notes") — this
    // project resolving/running is the post-deploy proof.
    {
      name: "auth-redesign",
      testMatch: /46-auth-redesign\.spec\.ts/,
      dependencies: [],
      use: { ...devices["Desktop Chrome"] },
    },

    // ── Lite-plan nav/route gating (lite-L2, spec 47) ──────────────────────────
    // R2.2/R2.5/R2.6/R2.8/R3b.8/R4.3/R4.5/R7.7: the sidebar/route gate for a LITE-plan
    // tenant, Settings → Billing's "Complete payment", and choose-plan/marketing never
    // rendering a "Lite" card. Self-skips (test.skip, not a discharge — L-041) when
    // PLAYWRIGHT_LITE_TENANT_SLUG is unset — it needs a dedicated LITE-plan tenant the
    // shared operator.json fixture is not on. NOT in the local Playwright allow-list
    // (apps/web/e2e/LOCAL-LANE.md) — post-deploy only, same convention as
    // sales-agents-gate/compliance-pack-gate/trip-builder-gate above.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's precedent.
    {
      name: "lite-plan-gate",
      testMatch: /47-lite-plan-gate\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },
    // ── Lite locked-route UX (B449, spec 48) ───────────────────────────────────
    // R1-4 of the fix-round: a locked route never mounts the gated page, exactly one
    // plan-gate notice per navigation naming THIS tenant's plan, no stray notice on the
    // LITE dashboard. Fixture is `qa-lite`, a standing LITE-plan tenant every
    // global.setup.ts pass seeds (apps/api/scripts/e2e-seed.js's seedQaLiteTenant) — unlike
    // "lite-plan-gate" above, this project IS in the local allow-list (LOCAL-LANE.md) and
    // does NOT self-skip: the fixture is guaranteed, so a failure here is real.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's precedent.
    {
      name: "lite-locked-route-ux",
      testMatch: /48-lite-locked-route-ux\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // House-tenant / MRR reconciliation (spec 47, review round 2026-09-15) — mirrors
    // "super-admin"'s auth shape exactly (same setup dependency, same storageState). NOT in
    // LOCAL-LANE.md's allow-list, same as "super-admin": no SA creds are seeded locally, so
    // this project's tests self-skip everywhere except where PLAYWRIGHT_SA_* is set (the
    // post-deploy E2E run). Read-only against routeflow-hq — see the spec file's header.
    {
      name: "house-tenant-mrr",
      testMatch: /47-house-tenant-mrr-verify\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "super-admin.json"),
      },
    },

    // ── Deliveries/new mobile bottom sheet (owner UX request, spec 49) ────────
    // Below `lg` (1024px) the fixed two-column desktop layout swaps for a
    // map-canvas + draggable bottom-sheet layout. Read-only /
    // assert-visibility-only, same convention as trip-builder-gate (spec 20):
    // Build/Send are never clicked. Uses operator auth state; the spec reads
    // its token out of that session, same pattern as spec 20. Viewport is set
    // per test.describe (390/768/1440) in the spec.
    // NOT added to LOCAL-LANE.md's allow-list here — that's the landing
    // coordinator's call once this batch has run against the local stack.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's precedent.
    {
      name: "deliveries-mobile-sheet",
      testMatch: /49-deliveries-new-responsive\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // Vendor-bill web line entry allows negative cost (B469, spec 51) — mirrors
    // "order-edit-pricing" (24)'s shape exactly (same setup dependency, same
    // storageState). NOT in LOCAL-LANE.md's allow-list yet; UI proof (screenshots)
    // is pending a compose-slot run. WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see
    // 08-create-order-escape's header for the precedent.
    {
      name: "vendor-bill-negative-cost",
      testMatch: /51-vendor-bill-negative-cost\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // B743 PR B (spec 61): the PACK_SIZE_UNKNOWN dialog at 390/768/1440, with the 409 mocked by
    // page.route (the server gate is dark). Operator storageState, like spec 51.
    {
      name: "vendor-bill-pack-size-unknown",
      testMatch: /61-vendor-bill-pack-size-unknown\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // W-3584 (spec 102): a scan in a line's field on New bill; the lookup is answered by page.route.
    {
      name: "bill-line-scan",
      testMatch: /102-bill-line-scan\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // ── Connected mailbox card (F-10b, #2078) ─────────────────────────────────
    // Settings → Email → MailboxCard: every card state at 1440/768/390, Connect Gmail/Outlook,
    // the confirm / error / admin-consent / Google-cancel returns, and Disconnect three ways.
    // The provider is ALWAYS stubbed (page.route; a `.invalid` consent origin; a guard that
    // fails the test on any real Google/Microsoft OAuth, Gmail or Graph request), and nothing
    // is written server-side: the only real call is the read-only GET /tenants/me/addons.
    // NOT in the local:e2e gate (LOCAL-LANE.md) yet: it was authored on a host with no container
    // runtime and has never run. F2 runs it once against a compose slot, and a follow-up adds it
    // to the gate after its first green run. WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see
    // 08-create-order-escape's header for the precedent.
    {
      name: "mailbox-connect",
      testMatch: /mailbox-connect\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "tenant-admin.json"),
      },
    },

    // Platform-admin mobile overflow (B559, spec 52) — proves no element on any
    // platform-admin screen exceeds the 390/768/1440 viewport width, across every
    // tab (tabs are React state, not distinct URLs, so a URL-only sweep never
    // renders them). Mirrors "super-admin" (01)'s shape exactly (same setup
    // dependency, same storageState). WITHOUT THIS ENTRY THE SPEC NEVER RUNS —
    // see 08-create-order-escape's header for the precedent.
    {
      name: "platform-admin-mobile",
      testMatch: /52-platform-admin-mobile-overflow\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "super-admin.json"),
        // This spec walks ~14 screens per viewport in one test — a slower dev
        // box needs more headroom than the config default or a real overflow
        // failure gets masked by a navigation timeout instead.
        navigationTimeout: 60_000,
      },
    },

    // Create-order dialog mobile pan (#2080, P0): the dialog body's own
    // scrollWidth/clientWidth stays 0 at 320/375/390/430 under a model of iOS
    // WebKit's post-cascade date-input sizing (helpers/ios-date-input.ts), and
    // the boxed line's cases/units content fits its grid track; and at
    // 1440/768/390, on create AND a resumed draft with a long product name,
    // typing a focused date never scrolls the document sideways, moves the
    // dialog's left edge off screen, or pans the dialog body. Same
    // setup/operator shape as "create-order-escape" (08). WITHOUT THIS ENTRY
    // THE SPEC NEVER RUNS - see 08-create-order-escape's header.
    {
      name: "create-order-dialog-mobile-pan",
      testMatch: /56-create-order-dialog-mobile-pan\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // #2080 follow-up: date inputs in narrow grid-cols-2/3 tracks (vendor-bills
    // and estimates modals, invoices/new, invoices/[id]/edit) fit their cells
    // at 320/375/390 under the same iOS model. Read-only (one API read).
    {
      name: "date-input-grid-overflow",
      testMatch: /57-date-input-grid-overflow\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // Row 492: the invoice form's bottom action bar wraps at 1440/768/390 and never clips Save and Send.
    // Read-only (nothing is saved or sent). WITHOUT THIS ENTRY THE SPEC NEVER RUNS.
    {
      name: "invoice-action-bar",
      testMatch: /77-invoice-action-bar\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // W-1870: a saved invoice answers the keyboard (spec 79). WITHOUT THIS ENTRY THE SPEC NEVER RUNS.
    {
      name: "saved-invoice-keyboard",
      testMatch: /79-saved-invoice-keyboard-w1870\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: path.join(AUTH_DIR, "operator.json") },
    },

    // Customers list UX (spec 65). Operator auth, same shape as "orders" et al.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's
    // header for the precedent.
    {
      name: "customers-list-ux",
      testMatch: /65-customers-list-ux\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // OB-13: every sidebar route has exactly one h1 and shows its title once. Operator auth,
    // read-only. WITHOUT THIS ENTRY THE SPEC NEVER RUNS.
    {
      name: "one-page-title",
      testMatch: /one-page-title\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // PageHeader action-slot wrap (B749/B770 shared root cause) — proves no
    // page-level header action overflows the viewport at 390px across every
    // affected list page. Operator auth, same shape as "orders" et al.
    // WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's
    // header for the precedent.
    {
      name: "pageheader-action-wrap",
      testMatch: /57-pageheader-action-wrap\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },

    // Orders list mobile card layout + dock clearance (B823, spec 56). Read-only:
    // the "parked draft" scenario mocks GET /drafts rather than creating one, so
    // this never writes to the tenant and needs no cleanup. WITHOUT THIS ENTRY THE
    // SPEC NEVER RUNS — see 08-create-order-escape's header for the precedent.
    {
      name: "orders-mobile-card-list",
      testMatch: /56-orders-mobile-card-list\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },
    // #3168: batch ship + packing slips. Every endpoint is mocked (no tenant writes); WITHOUT THIS
    // ENTRY THE SPEC NEVER RUNS.
    {
      name: "batch-ship",
      testMatch: /48-batch-ship\.spec\.ts/,
      dependencies: ["setup"],
      use: {
        ...devices["Desktop Chrome"],
        storageState: path.join(AUTH_DIR, "operator.json"),
      },
    },
    // ── W-694: SearchableProductPicker closes on Tab / Shift+Tab / outside click / Escape ──────────
    // Real Chromium keyboard focus movement, which jsdom cannot see. Every /api/v1 call is mocked and
    // auth is a locally-minted unsigned JWT, so no tenant is touched and no setup project is needed.
    // Run with SKIP_E2E_SEED=true (globalSetup would otherwise try to seed a DB) against a `next dev`
    // or built web. WITHOUT THIS ENTRY THE SPEC NEVER RUNS — see 08-create-order-escape's precedent.
    {
      name: "picker-tab-close",
      testMatch: /w694-picker-tab-close\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    // ── B1210: counter sale "Ship this order instead" parks the cart as an ORDER draft and resumes it (spec 71).
    // LAST in the list on purpose (it changes the tenant's fulfilment config for its duration). LOCAL LANE ONLY: it rewrites (then restores) the tenant's fulfilment config. ci.yml / post-deploy / nightly run
    // `npx playwright test` with no project filter, so the project is simply NOT REGISTERED unless the base URL is local
    // and this is not GitHub Actions (the spec also refuses on its own: lib/local-fulfilment-guard.ts).
    ...(isLocalOnlyLane(process.env)
      ? [
          // W-2356 (spec 100): receiving a purchase order moves the right stock and average cost. LOCAL LANE ONLY
          // (lead 12-18): its receipts, stock movements and lot have no delete path, so post-deploy would leave them on prod.
          {
            name: "po-receiving-money",
            testMatch: /100-po-receiving-money\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          // W-2356 (spec 101): the collections worklist row shows the API's overdue balance and drops by each payment. LOCAL
          // LANE ONLY (lead 12-18): its sent invoice, payments and contact entry have no delete path, so post-deploy would
          // leave them on prod.
          {
            name: "collections-worklist-money",
            testMatch: /101-collections-worklist-money\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          // W-2356 (spec 99): the statement sheet prints the API's invoice, payment and closing balance. LOCAL LANE ONLY
          // (lead 12-18): its sent invoice and payment have no delete or void path, so post-deploy would leave them on prod.
          {
            name: "statement-money",
            testMatch: /99-statement-money\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          {
            name: "counter-ship-handoff",
            testMatch: /71-counter-ship-handoff\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          // R-1 M17 (SA-1069 A-2): the counter-return spec's 390 tests on WebKit as an iPhone (the clipped-sentence photo did not
          // reproduce on Chromium). Local lane only: CI / post-deploy / nightly install chromium only, so WebKit cannot launch there.
          // Needs `npx playwright install webkit`; run it with --project=counter-return-iphone.
          {
            name: "counter-return-iphone",
            testMatch: /75-counter-return.spec.ts/,
            grep: /(390)/,
            dependencies: ["setup"],
            use: {
              ...devices["iPhone 13"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          // SA-1073 PR-2: a dialog opened from a menu leaves the page working. Same guards as spec 71.
          {
            name: "menu-dialog-freeze",
            testMatch: /81-menu-dialog-freeze.spec.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              viewport: { width: 1280, height: 800 },
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          {
            name: "counter-pos-stack",
            testMatch:
              /(72-counter-pos-stack|75-sa1067-price-history-keys|98-counter-keyboard-only)\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          // Spec 84, the home wheel (T3-T8): signed out like "site-proof", but 38 tests take ~16 min
          // on one worker, so it runs on the local lane only (`--project=site-proof-wheel`).
          {
            name: "site-proof-wheel",
            testMatch: /84-site-proof-wheel\.spec\.ts/,
            dependencies: [],
            use: { ...devices["Desktop Chrome"] },
          },
          // Units v2 (grid / stock-off / family / blank-tiers money): needs a stack built WITH the feature and `flag.units_prices_v2`
          // served to the test tenant; each spec fails (never skips) without it. Local lane only, like 71-73.
          {
            name: "units-v2",
            testMatch: /(units-v2-|k11-).*\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          {
            name: "counter-register-look",
            testMatch: /73-counter-register-look\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          // W-1184 / W-1186: leaving the counter parks the sale; an unknown scan opens New product. Local lane only, like 71-73.
          {
            name: "counter-auto-park",
            testMatch: /83-counter-auto-park\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          {
            name: "till-permission",
            testMatch: /bo-api-till-permission\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          // Row 559 (Get the app): writes the platform-wide app links (restored in afterAll); local lane only like 71-73.
          {
            name: "get-the-app",
            testMatch: /76-get-the-app\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          // I-101: a Pallet of the 10/200/4800 ladder sold in the UI, order + invoice truth (spec 79). It CREATES a product, its
          // units and a $19,200 invoice with no cleanup, so it is local lane only like 71-76 (never on prod's e2e-routeflow);
          // observe-only; not on the local:e2e allow-list.
          {
            name: "units-pallet-ladder-sale",
            testMatch: /79-units-pallet-ladder-sale\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          // SA-1071 A-2: the 16px field rule on touch, desktop unchanged. Read-only.
          {
            name: "ios-zoom",
            testMatch: /81-ios-zoom-touch\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          // W-1861 (spec 98): at 390 the parked-drafts pill clears every fixed bottom bar. Parks and deletes its own draft.
          {
            name: "w1861-dock",
            testMatch: /98-w1861-dock-clear-of-bottom-bars\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          // W-1095 W1 (spec 82): sign up, verify from the caught mail, answer the first question, read the Workspace ID, and the
          // owner mail. It CREATES acme-trial-* workspaces (signed up, loopback only) with no cleanup and reads the stack's mail catcher (MAILPIT_URL), so
          // it is local lane only like 71-81. Signed out, no setup dependency.
          {
            name: "trial-first-run",
            testMatch: /82-trial-first-run.spec.ts/,
            use: { ...devices["Desktop Chrome"] },
          },
          // SA-1042 B9c: return 1 Case through the form, read 200 pcs (1 Case), credit 45.00 (spec 77). It CREATES a product,
          // a customer, an invoice and a credit note with no cleanup, so it is local lane only like 71-76 and 79.
          // W-1064 (SA-1074): the PDF preview on phone settings. It drafts an invoice, so it is local lane only.
          {
            name: "pdf-preview",
            testMatch: /80-pdf-preview-touch\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          {
            name: "return-by-line",
            testMatch: /77-return-by-line\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
          // B1660 PR-3b: a product credit memo in 7 actions from the credit screen. It CREATES a product, a customer and a
          // delivered order, so it is local lane only like 77.
          {
            name: "credit-memo-product",
            testMatch: /credit-memo-product\.spec\.ts/,
            dependencies: ["setup"],
            use: {
              ...devices["Desktop Chrome"],
              storageState: path.join(AUTH_DIR, "operator.json"),
            },
          },
        ]
      : []),
  ],
});

// P6: the after-deploy run (E2E_SUITE=app) leaves the marketing projects to the nightly workflow.
config.projects = selectSuite(config.projects ?? [], SUITE);

export default config;
