/**
 * e2e-seed.js
 *
 * Idempotent seed for Playwright E2E tests.
 * Creates the `e2e-routeflow` tenant with:
 *   • Operator:            admin / Admin@123
 *   • Customer:            harbor_cafe / Customer1!
 *   • Tenant admin:        e2e_admin / TenantAdmin1!
 *   • Sessions operator:   e2e_sessions_op / Sessions1! (dedicated — spec 32, L-050)
 *   • Pricing-off operator: e2e_pricing_off / PricingOff1! (default operator, PRICING off — beta persona, W-2348)
 *   • Finance-off operator: e2e_finance_off / FinanceOff1! (default operator, FINANCE off — beta persona, W-2353)
 *   • Approved buyer:      e2e_buyer@e2e-routeflow.test / BuyerPortal1! — ACTIVE-linked to its own
 *                          dedicated customer (e2e_buyer_cust); no address, no selling rule
 *
 * Safe to run multiple times — skips creation if data already exists. On an
 * existing tenant it also sweeps stale parked SaleDrafts the web e2e suite
 * left in the operator's dock (see 08-create-order-escape.spec.ts).
 *
 * Usage (from repo root):
 *   Local (compose stack): node scripts/local-env.mjs --db -- "node apps/api/scripts/e2e-seed.js"
 *     (`npm run local:seed` runs prisma/seed.ts, NOT this script, so it never seeds the fixtures here)
 *   Local:                  node apps/api/scripts/e2e-seed.js
 *   Railway (explicit URL): DATABASE_URL="postgresql://..." node apps/api/scripts/e2e-seed.js
 *   Railway (via runner):   railway run --service postgres node apps/api/scripts/e2e-seed.js
 *     (that service exposes only POSTGRES_USER/POSTGRES_PASSWORD/POSTGRES_DB/
 *     RAILWAY_TCP_PROXY_DOMAIN/RAILWAY_TCP_PROXY_PORT, no DATABASE_URL — the target is
 *     resolved from those via scripts/lib/railway-db-url.mjs, same helper prod-migrate.mjs
 *     and schema-drift.mjs use. The resolved host is always logged before connecting,
 *     the password never is; a run with neither DATABASE_URL nor the POSTGRES_* vars
 *     loudly falls back to the local default instead of silently targeting it.)
 *   Dry check (no connection): railway run --service postgres node apps/api/scripts/e2e-seed.js --print-target
 *     (prints the resolved target host/fallback line, then exits 0 before opening any
 *     Pool/PrismaClient connection — run this first to confirm where a real reseed would land.)
 */

// #2146: these four are loaded LAZILY in bootstrap(), after the --print-target early exit —
// requiring them here cost ~2.3s of pure module loading per `--print-target` child (three
// spawns in e2e-seed-script.spec.ts) that never opens a connection or hashes anything.
let PrismaClient;
let PrismaPg;
let Pool;
let bcrypt;
const { assertTestTenant } = require("../../../scripts/lib/test-tenants.cjs");
const { isLocalDbTarget, localConnectionConfig } = require("./lib/local-db-target.cjs");
const { ensureDriverUser } = require("./lib/driver-fixture.cjs");
// money: every written figure goes through the one rounding helper (CLAUDE.md "Money discipline")
const { computeLineSubtotal, roundMoney } = require("@routeflow/pricing");
const { groupedInvoiceFixtures } = require("./lib/grouped-invoice-fixtures.cjs");

const LOCAL_DEFAULT_DB_URL = "postgresql://user:pass@localhost:5432/routeflow_dev";

// Resolves the seed's DB target the same way prod-migrate.mjs/schema-drift.mjs do (Railway
// proxy vars win over DATABASE_URL, since under `railway run` DATABASE_URL is the unreachable
// *.railway.internal host) — imported dynamically because the shared helper is an ESM module
// (`.mjs`) and this script was written when CI ran Node 20, which cannot `require()` ESM (CI is Node 24 since B570, so the workaround is now optional).
async function resolveTargetDbUrl() {
  const { resolveDatabaseUrl } = await import("./lib/railway-db-url.mjs");
  try {
    return resolveDatabaseUrl(process.env, { requireProxy: false });
  } catch {
    console.log("e2e-seed: DATABASE_URL not set and no POSTGRES_* vars — using the local default");
    return LOCAL_DEFAULT_DB_URL;
  }
}

let dbUrl;
let pool;
let adapter;
let prisma;

// Resolves the DB target and logs it — host/port/db only, never the password — before
// opening any connection, then wires up the Prisma client used by the rest of the script.
async function bootstrap() {
  dbUrl = await resolveTargetDbUrl();
  const target = new URL(dbUrl);
  console.log(
    `e2e-seed: target host = ${target.hostname}:${target.port || "5432"}${target.pathname}`,
  );
  // --print-target: a dry check that only resolves and prints where a real reseed would
  // land — exit before opening any connection (no Pool, no PrismaClient). Lets a human/CI
  // confirm the target host against a live DB without ever touching it.
  console.log(`e2e-seed: units_v1 fixture = ${unitsFixturePlan(dbUrl)}`);
  console.log(`e2e-seed: landed_cost add-on = ${unitsFixturePlan(dbUrl)}`);
  console.log(`e2e-seed: W-2423 beta fixtures = ${unitsFixturePlan(dbUrl)}`);
  if (process.argv.includes("--print-target")) {
    process.exit(0);
  }
  ({ PrismaClient } = require("../../../node_modules/@prisma/client"));
  ({ PrismaPg } = require("../../../node_modules/@prisma/adapter-pg"));
  ({ Pool } = require("../../../node_modules/pg"));
  bcrypt = require("../../../node_modules/bcrypt");
  // A provably-local target dials the vetted explicit fields (a `?host=` on the raw string could redirect it).
  pool = new Pool(localConnectionConfig(dbUrl) ?? { connectionString: dbUrl });
  adapter = new PrismaPg(pool);
  prisma = new PrismaClient({ adapter });
}

const TENANT_SLUG = assertTestTenant("e2e-routeflow", "e2e-seed");
// B449 fix-round finding 3: a real, standing LITE-plan tenant for
// 48-lite-locked-route-ux.spec.ts (and any future LITE-plan spec) — same
// operator credentials as e2e-routeflow (usernames are per-tenant, disambiguated
// by the x-tenant-slug header/cookie the login flow already sets), so the SAME
// loginAsOperator() helper works unmodified against either tenant.
const LITE_TENANT_SLUG = assertTestTenant("qa-lite", "e2e-seed");
// W-1816: a standing PAST-DUE manual-invoice business for the beta runner (the W-1812 payment-due banner never
// shows on an ACTIVE, paid tenant). `e2e-*` matches the approved throwaway pattern; assertTestTenant runs here,
// before any write below.
const PASTDUE_TENANT_SLUG = assertTestTenant("e2e-pastdue", "e2e-seed");
const PASTDUE_INVOICE_NUMBER = "RF-E2E-PASTDUE-001"; // not RF-<year>-<n>: it never skews the real number sequence
const PASTDUE_AMOUNT_CENTS = 14900;
const PASTDUE_TENANT_CLASS = "TEST"; // TenantClass: never PRODUCTION (the default), so no production cron or notice reads it
const PASTDUE_DAYS_BACK = 3; // inside the grace window: no read-only, no "last day" (that starts at 312 h)
// W-2423: a carrier-only business (ships by carrier, owns no fleet add-on) so the shipping-only order screen has a workspace to open.
// Local database only (ensureCarrierTenantIfLocal). `e2e-*` is an approved throwaway pattern; assertTestTenant runs here, before any write.
const CARRIER_TENANT_SLUG = assertTestTenant("e2e-carrier", "e2e-seed");
// W-2602: a business whose sent invoices move stock. Its own workspace, so the switch never touches e2e-routeflow. Local
// database only (ensureInvoiceLedTenantIfLocal).
const LED_TENANT_SLUG = assertTestTenant("e2e-invoiceled", "e2e-seed");
const OPERATOR_USERNAME = "admin";
const OPERATOR_PASSWORD = "Admin@123";
const CUSTOMER_USERNAME = "harbor_cafe";
const CUSTOMER_PASSWORD = "Customer1!";
const TENANT_ADMIN_USERNAME = "e2e_admin";
const TENANT_ADMIN_PASSWORD = "TenantAdmin1!";
// Dedicated identity for the spec that revokes /auth/sessions rows server-side (L-050,
// #598) — never the shared OPERATOR_USERNAME/TENANT_ADMIN_USERNAME above, which every
// storageState: operator.json project also loads.
const SESSIONS_OP_USERNAME = "e2e_sessions_op";
const SESSIONS_OP_PASSWORD = "Sessions1!";
// W-2348: beta persona (BETA_LOGINS.pricingOff reads PRICING_OFF_PASSWORD from here by name). A normal operator
// (column default, BAD_DEBT denied) with Pricing turned off, so a beta shows what a real staff member sees.
const PRICING_OFF_USERNAME = "e2e_pricing_off";
const PRICING_OFF_PASSWORD = "PricingOff1!";
// W-2353: same shape (BETA_LOGINS.financeOff reads FINANCE_OFF_PASSWORD from here by name); FINANCE turned off.
const FINANCE_OFF_USERNAME = "e2e_finance_off";
const FINANCE_OFF_PASSWORD = "FinanceOff1!";
// PHASE 1a (web driver mode) precondition, item 7 — a throwaway DRIVER-role
// fixture so the driver-mode Playwright proof can sign in as a real driver.
// The localhost-seed exception: agents never create accounts, but seeding a
// fixture user on the approved e2e-routeflow tenant is the standing carve-out
// (assertTestTenant guards it below, same as every other user this script
// creates). Linked to its own Driver row (userId) — routes.service.ts's
// findMyRuns resolves the authenticated driver by that link, not by role alone.
const DRIVER_USERNAME = "e2e_driver";
// Never hardcoded (this repo goes public for CI and the seed can target the prod e2e tenant):
// read from E2E_DRIVER_PASSWORD. Unset -> the driver fixture is skipped, the rest still seeds.
const DRIVER_PASSWORD = process.env.E2E_DRIVER_PASSWORD || "";
const DRIVER_SKIP_NOTE =
  "  ! E2E_DRIVER_PASSWORD is not set - skipping the e2e_driver fixture (set it to seed the driver)";
// Approved-buyer fixture (buyer-facing compliance proofs need a BUYER that can reach the order
// call, and a fresh self-registered buyer has no seller link). Linked to a DEDICATED customer:
// CustomerLink.customerId is @unique, so one customer holds one buyer - never harbor_cafe or the
// picker fixtures, which other specs/setup steps depend on. Deliberately NO billing address and
// NO selling-restriction rule: proofs set and undo those per-run, so the resting state stays true.
const BUYER_EMAIL = "e2e_buyer@e2e-routeflow.test";
const BUYER_PASSWORD = "BuyerPortal1!";
const BUYER_CUSTOMER = { username: "e2e_buyer_cust", businessName: "E2E Buyer Portal Cafe" };
// Feature addons the web e2e suite depends on. developer_mode no longer
// unlocks the GA delivery features in client UI (owner decision 2026-08-28) —
// the web e2e suite exercises /routes and /deliveries, which now need the
// real feature addons (recurring_routes, order_delivery). developer_mode
// itself stays active for the mobile driver-app surface, and the dispatch API
// still accepts it as an any-of key.
const DEVELOPER_MODE_ADDON = "developer_mode";
const RECURRING_ROUTES_ADDON = "recurring_routes";
const ORDER_DELIVERY_ADDON = "order_delivery";
// W-2413: granted on e2e-routeflow against a provably-local DB only (see ensureLandedCostAddonIfLocal).
const LANDED_COST_ADDON = "landed_cost";
// REG-B91 (34-calendar-dates.spec.ts) needs one active TrackedCategory with
// requiresLicense: true to build its customer-authorization fixture; without one the
// spec self-skips ("No tracked category requires a license on this tenant") rather than
// failing on an unrelated seed gap. Every other field is left at its schema default.
const LICENSED_TRACKED_CATEGORY_NAME = "E2E Regulated License Category";

// Idempotent upsert of an ACTIVE TenantAddon row for the given addon key. Row
// shape matches what AddonService.hasAddon/getActiveAddons match on (see
// apps/api/src/billing/addon.service.ts): stripePriceId/stripeItemId stay
// null — these are free, non-Stripe addons. `update: { active: true }` (not
// `{}`) because the e2e canary must be deterministic, unlike the demo tenant.
// W-2348: idempotent. The deny list is written the way the operator-permissions API writes it
// (operator-permissions-write.ts): `deniedPermissionGroups` plus a `permissionsVersion` bump, only when it changes.
// Only ever called with the e2e-routeflow tenant id (TENANT_SLUG's assertTestTenant approved it).
async function ensurePricingOffOperator(tenantId) {
  const denied = ["BAD_DEBT", "PRICING"];
  const row = await prisma.user.findFirst({
    where: { tenantId, username: PRICING_OFF_USERNAME },
  });
  if (!row) {
    await prisma.user.create({
      data: {
        email: "e2e_pricing_off@e2e-routeflow.test",
        username: PRICING_OFF_USERNAME,
        password: await bcrypt.hash(PRICING_OFF_PASSWORD, 10),
        role: "OPERATOR",
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        deniedPermissionGroups: denied,
        permissionsVersion: 1,
      },
    });
    console.log(`  ✓ Created pricing-off operator: ${PRICING_OFF_USERNAME}`);
    return;
  }
  const same =
    row.role === "OPERATOR" &&
    row.deniedPermissionGroups.length === denied.length &&
    denied.every((g) => row.deniedPermissionGroups.includes(g));
  if (!same) {
    await prisma.user.update({
      where: { id: row.id },
      data: {
        role: "OPERATOR",
        deniedPermissionGroups: denied,
        permissionsVersion: { increment: 1 },
      },
    });
  }
  console.log(`  ✓ Pricing-off operator "${PRICING_OFF_USERNAME}" exists`);
}

async function ensureFinanceOffOperator(tenantId) {
  const denied = ["BAD_DEBT", "FINANCE"];
  const row = await prisma.user.findFirst({
    where: { tenantId, username: FINANCE_OFF_USERNAME },
  });
  if (!row) {
    await prisma.user.create({
      data: {
        email: "e2e_finance_off@e2e-routeflow.test",
        username: FINANCE_OFF_USERNAME,
        password: await bcrypt.hash(FINANCE_OFF_PASSWORD, 10),
        role: "OPERATOR",
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        deniedPermissionGroups: denied,
        permissionsVersion: 1,
      },
    });
    console.log(`  ✓ Created finance-off operator: ${FINANCE_OFF_USERNAME}`);
    return;
  }
  const same =
    row.role === "OPERATOR" &&
    row.deniedPermissionGroups.length === denied.length &&
    denied.every((g) => row.deniedPermissionGroups.includes(g));
  if (!same) {
    await prisma.user.update({
      where: { id: row.id },
      data: {
        role: "OPERATOR",
        deniedPermissionGroups: denied,
        permissionsVersion: { increment: 1 },
      },
    });
  }
  console.log(`  ✓ Finance-off operator "${FINANCE_OFF_USERNAME}" exists`);
}

async function ensureAddon(tenantId, addonKey) {
  await prisma.tenantAddon.upsert({
    where: { tenantId_addonKey: { tenantId, addonKey } },
    create: {
      tenantId,
      addonKey,
      stripePriceId: null,
      stripeItemId: null,
      active: true,
    },
    update: { active: true },
  });
}

// Idempotent upsert of the one tracked category REG-B91 needs (TrackedCategory has a
// @@unique([tenantId, name]) constraint). `update: { requiresLicense: true, active: true }`
// (not `{}`) for the same determinism reason ensureAddon's update clause gives.
async function ensureLicensedTrackedCategory(tenantId) {
  await prisma.trackedCategory.upsert({
    where: { tenantId_name: { tenantId, name: LICENSED_TRACKED_CATEGORY_NAME } },
    create: {
      tenantId,
      name: LICENSED_TRACKED_CATEGORY_NAME,
      requiresLicense: true,
      active: true,
    },
    update: { requiresLicense: true, active: true },
  });
}

// B566 — the commerce rows the web e2e specs read off a FRESH database. Before this the tenant
// had users and addons but no customers or products, so on a clean `local:reset` + seed the
// customer picker, the product table and the boxed-line discovery were all empty and six specs
// (06 CP-09, 08 ESC-01/ESC-02, 13 BOXED-01, 21 REG-B130/REG-B154) failed — passing only later
// as a side effect of earlier specs creating rows. Idempotent (find-or-create on a stable key;
// nothing is overwritten), fixture-prefixed so it never collides with a spec's own throwaways.
// Business names contain an "e": 08/13 open the builder and type "e" into the customer picker.
const FIXTURE_CUSTOMERS = [
  { username: "e2e_fixture_cust_1", businessName: "E2E Fixture Cafe One" },
  { username: "e2e_fixture_cust_2", businessName: "E2E Fixture Market Two" },
  { username: "e2e_fixture_cust_3", businessName: "E2E Fixture Deli Three" },
];
// One boxed product (13 BOXED-01 discovers it by probing the product search — its name carries
// "case" — and reads box price / pack size off the row) plus two plain ones, so the products
// table has >= 3 selectable rows (21 REG-B154 selects up to 3, then 2) and CP-09 has price cells.
// Money as integer cents -> "d.cc" strings: the product prices AND the invoice/order figures are
// all derived from these, never re-typed as independent literals that could drift apart.
const cents = (n) => (n / 100).toFixed(2);
const BOX_PRICE_CENTS = 2400;
const WIDGET_A_CENTS = 450;
const WIDGET_B_CENTS = 725;
const ORDER_QTY = 2;

const FIXTURE_PRODUCTS = [
  {
    sku: "E2E-FIX-001",
    name: "E2E Fixture Widget A",
    unit: "each",
    pricePerUnit: cents(WIDGET_A_CENTS),
  },
  {
    sku: "E2E-FIX-002",
    name: "E2E Fixture Widget B",
    unit: "each",
    pricePerUnit: cents(WIDGET_B_CENTS),
  },
  {
    sku: "E2E-FIX-BOX",
    name: "E2E Fixture Boxed Case",
    unit: "box",
    pricePerUnit: cents(BOX_PRICE_CENTS),
    unitsPerBox: 12,
  },
  // W-2719: flavors with no parent, for "Find product lines"; the last has no dash
  ...["- Mint", "- Mango", "Lime"].map((flavor) => ({
    sku: `E2E-FIX-NAMED-${flavor.replace("- ", "").toUpperCase()}`,
    name: `Acme Pod 30K 5-CT ${flavor}`,
    unit: "each",
    pricePerUnit: cents(1000),
  })),
];

// W-1526: the tier-editor product for 02-operator OP-09c/OP-11b. Name is fixed (the spec finds it by
// name); no "case"/"box" in it so 13-boxed-order-entry's product search never matches it.
const TIER_EDITOR_PRODUCT = {
  sku: "E2E-FIX-ESPRESSO",
  name: "E2E Espresso Beans 1kg",
  unit: "bag",
  pricePerUnit: cents(2400),
};

// #2195: units_v1 fixture. The ladder is pack + ProductUnit rows + an implicit Piece, and
// ProductUnitsService refuses a row that repeats the pack's factor. So the product itself is the
// Piece (no pack, factor 1) and Case x12 is a real ProductUnit row: an order line in "Case"
// resolves through the ProductUnit ladder, the path units_v1 adds, not the legacy boxed pack
// (E2E-FIX-BOX already covers that). The name avoids "case"/"box" so 13-boxed-order-entry's
// product search never matches it.
const UNITS_FEATURE_KEY = "flag.units_v1";
const UNITS_GRANT_REASON = "e2e-seed: units_v1 fixture on the approved test tenant (#2195)";
const UNITS_PRODUCT = {
  sku: "E2E-FIX-UNITS",
  name: "E2E Fixture Units Widget",
  unit: "Piece",
  pricePerUnit: cents(200),
};
// Row 601: what a reseed writes back over a price a spec moved. Product tiers are NOT NULL default 0, msrp is unset (null); a unit's tiers are nullable.
const ZERO_TIERS = { msrp: null, priceTier2: 0, priceTier3: 0, priceTier4: 0, priceTier5: 0 };
const NULL_UNIT_TIERS = { priceTier2: null, priceTier3: null, priceTier4: null, priceTier5: null };
const UNITS_CASE = { label: "Case", factorToBase: 12, price: cents(2100) };
// VU-4 (B1218): a boxed product whose Case is the DEFAULT selling unit, shared by the invoice-picker lane
// (web) and the mobile Expo-web proof. Box of 24 @ 48.00; Case = 12 pcs @ 24.00; Piece is implicit.
const CASE_DEFAULT_PRODUCT = {
  sku: "E2E-FIX-CASEDEFAULT",
  name: "E2E Fixture Case Default",
  unit: "Box",
  unitsPerBox: 24,
  pricePerUnit: cents(4800),
};
const CASE_DEFAULT_LEVEL = {
  label: "Case",
  factorToBase: 12,
  price: cents(2400),
  isDefaultSelling: true,
};

// W-1859: the product a BETA capture row reaches "Sell anyway" on. The seed only creates it (no rule): the BETA
// harness (scripts/beta/harness-state.mjs, seed key product.restricted) puts a selling restriction on it for one
// run and lifts it after, so it is sellable the rest of the time.
const RESTRICTED_FIXTURE_PRODUCT = {
  sku: "E2E-FIX-RESTRICTED",
  name: "E2E Fixture Restricted Item",
  unit: "each",
  pricePerUnit: cents(500),
};

// W-2473: the product a BETA row reaches the inventory Forecasting tab's "Create PO" on. Stock 10 is under its
// reorder point 48, so the row shows "Reorder now"; boxed x12, so the pre-filled PO line shows the case split
// (36 pieces = 3 cases). The name has no "case"/"box" (13-boxed-order-entry's product search must not match it).
const REORDER_FIXTURE_PRODUCT = {
  sku: "E2E-FIX-REORDER",
  name: "E2E Fixture Reorder Item",
  unit: "each",
  pricePerUnit: cents(WIDGET_A_CENTS),
  unitsPerBox: 12,
  reorderPoint: 48,
  reorderQty: 36,
};

// W-2502: the BETA "repeat tap on a 12-per-case line" product. Its own row, so the beta never writes orders against the
// shared E2E-FIX-BOX (specs 56 and 81 use that). Legacy boxed pack (12 per box), no ProductUnit rows. No "case"/"box" in the
// name: 13-boxed-order-entry's product search probes for "case".
const REPEAT_CASE_PRODUCT = {
  sku: "E2E-FIX-REPEATCASE",
  name: "E2E Fixture Repeat Pack",
  unit: "box",
  unitsPerBox: 12,
  pricePerUnit: cents(1800),
};

// W-3581: the BETA supplier-bill scan of a PIECE code on a product whose stored cost is a whole pack's (47.00, 12 in a pack
// sold at 48.00). No stock. No "case"/"box" in the name, as above.
const PACK_COST_PRODUCT = {
  sku: "E2E-FIX-PACKCOST",
  unitSku: "E2E-FIX-PACKCOST-PC",
  name: "E2E Fixture Pack Cost Item",
  unit: "piece",
  unitsPerBox: 12,
  pricePerUnit: cents(4800),
  standardCost: "47.0000",
};

// W-2249: one SCHEDULED dispatch run for the 390 px BETA row /routes/{seed.routeRun.dispatch}/dispatch
// (scripts/beta/seed-map.json key routeRun.dispatch; RouteRun has no name, so the run carries this marker in
// `notes` and the key matches that field). Route + two template stops are found by name / stopNumber.
const DISPATCH_RUN_MARKER = "E2E-FIX-RUN-DISPATCH";
const DISPATCH_ROUTE_NAME = "E2E Fixture Dispatch Route";
// W-2374: the run's stops carry their OWN CONFIRMED orders (the API never puts a DELIVERED order on an open run's stop), so
// the DELIVERED / SHIPPED beta fixtures stay unlinked. Not ORD-<digits> (see FIXTURE_ORDER_KEY).
const DISPATCH_ORDER_NUMBERS = ["E2E-FIX-ORD-DISPATCH-1", "E2E-FIX-ORD-DISPATCH-2"];

// W-2424: one product family with one variant, so a BETA row can show "Family - Variant" (scripts/beta rows: invoice-from-order,
// a return, the dispatch stop card at 390). The variant stores the bare label only, as the app does (product-variant-name.ts);
// the family has no parent. No "case"/"box" in any name (13-boxed-order-entry's product search must not match them).
const VARIANT_FAMILY_PRODUCT = {
  sku: "E2E-FIX-FAMILY",
  name: "E2E Fixture Pods",
  unit: "each",
  pricePerUnit: cents(WIDGET_A_CENTS),
};
const VARIANT_PRODUCT = {
  sku: "E2E-FIX-FAMILY-MANGO",
  name: "Mango",
  variantName: "Mango",
  unit: "each",
  pricePerUnit: cents(WIDGET_A_CENTS),
};

const FIXTURE_INVOICE_NUMBER = "E2E-FIX-INV-001";
// W-1482: one receivable purchase order (SENT, two lines, nothing received) so a BETA capture row can
// open /purchase-orders/{seed.purchaseOrder.receivable}/receive. scripts/beta/seed-map.json finds it by
// this poNumber (the list API has no search param); the supplier is found by name (Supplier has no
// natural unique). Whole-unit quantities and cent costs, so every total is exact integer cents.
const FIXTURE_PO_NUMBER = "E2E-FIX-PO-001";
const FIXTURE_SUPPLIER_NAME = "E2E Fixture Supplier";
const FIXTURE_PO_LINES = [
  { sku: "E2E-FIX-001", qty: 10, unitCents: 300 },
  { sku: "E2E-FIX-002", qty: 6, unitCents: 450 },
];
// One PENDING order with one line on the first plain fixture product: 06 CP-02/CP-06 read real
// order rows off a fresh DB, and 21 REG-B24 needs an ACTIVE order item against a catalog product
// to prove the bulk-delete skip-guard. Found by a stable idempotencyKey — NOT by number: the app
// generates the next order number as (numeric max over conforming "ORD-<digits>") + 1
// (orders.service.ts / order-number.ts, B587), so a fixed high literal like ORD-900001 would skew that tenant's sequence
// forever. The fixture takes the NEXT number in sequence exactly as a real order would, and
// "ORD-<digits>" is also the shape 06 CP-06 finds the row by.
const FIXTURE_ORDER_KEY = "e2e-fixture-order";

// The API's customer soft-delete (customers.service.ts, REG-B159) RELEASES the User's identity:
// username -> "<username>~removed~<id8>", email -> "removed+<id>@placeholder.local", deletedAt set.
// So a fixture user that was soft-deleted no longer matches its exact username — match the
// tombstone prefix too, and put the identity back.
const TOMBSTONE = "~removed~";

async function ensureFixtureUser(tenantId, c) {
  const email = `${c.username}@e2e-routeflow.test`;
  let user = await prisma.user.findFirst({ where: { tenantId, username: c.username } });
  if (!user) {
    const tomb = await prisma.user.findFirst({
      where: { tenantId, username: { startsWith: `${c.username}${TOMBSTONE}` } },
      orderBy: { createdAt: "asc" },
    });
    if (tomb) {
      user = await prisma.user.update({
        where: { id: tomb.id },
        data: { username: c.username, email, deletedAt: null },
      });
    }
  }
  if (!user) {
    // Composite-unique upsert (not find-then-create): the DB lane runs specs in parallel.
    user = await prisma.user.upsert({
      where: { tenantId_username: { tenantId, username: c.username } },
      create: {
        email,
        username: c.username,
        // Never a login identity — a random hash nobody holds.
        password: await bcrypt.hash(require("crypto").randomBytes(16).toString("hex"), 10),
        role: "CUSTOMER",
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
      },
      update: {},
    });
  } else if (user.deletedAt) {
    user = await prisma.user.update({ where: { id: user.id }, data: { deletedAt: null } });
  }
  return user;
}

// B917: the e2e customer LOGIN (harbor_cafe) must be linked to a Customer row, or GET /orders answers it
// 403 CUSTOMER_NOT_LINKED and the customer dashboard cannot load. userId is @unique -> a safe upsert;
// `update` un-deletes a soft-deleted row so a re-seed repairs it. Never overwrites the business name.
async function ensureCustomerRecordFor(tenantId, userId) {
  return prisma.customer.upsert({
    where: { userId },
    create: {
      userId,
      businessName: "E2E Harbor Cafe",
      contactName: "E2E Customer",
      tenantId,
    },
    update: { deletedAt: null },
  });
}

async function ensureCommerceFixtures(tenantId) {
  const customers = [];
  for (const c of FIXTURE_CUSTOMERS) {
    const user = await ensureFixtureUser(tenantId, c);
    // userId is @unique -> a safe upsert; `update` un-deletes a soft-deleted customer (a spec's
    // bulk delete soft-deletes one that holds records) so a re-seed repairs it.
    const customer = await prisma.customer.upsert({
      where: { userId: user.id },
      create: {
        userId: user.id,
        businessName: c.businessName,
        contactName: "E2E Fixture",
        tenantId,
      },
      update: { deletedAt: null },
    });
    customers.push(customer);
  }

  const products = new Map();
  for (const p of FIXTURE_PRODUCTS) {
    const product = await prisma.product.upsert({
      where: { tenantId_sku: { tenantId, sku: p.sku } },
      // B562 (SA-136 §1): the opening stock is a PURCHASE movement, so the ledger explains the counter
      // (stock-ledger-gap.mjs reports a product whose counter its movements don't add up to).
      create: {
        tenantId,
        currentStock: 500,
        isActive: true,
        ...p,
        stockMovements: {
          create: [
            {
              tenantId,
              type: "PURCHASE",
              quantity: 500,
              stockAfter: 500,
              notes: "Opening stock (e2e seed)",
            },
          ],
        },
      },
      update: { isActive: true },
    });
    products.set(p.sku, product);
  }

  // W-1526: the stable product 02-operator OP-09c/OP-11b edit the tier prices on (see
  // gotoTierEditorProduct: never "the first row"). The spec looks it up by this exact name, so the
  // name is fixed. Standalone (no parent), list 24.00 so OP-09c's Tier 2 = 9.75 stays below list and
  // the monotonicity warning never touches the label. A reseed puts the prices back (row 601), so
  // a run that aborted after its save cannot leave drift. Find-or-create on the sku; nothing else
  // on the tenant is touched.
  await prisma.product.upsert({
    where: { tenantId_sku: { tenantId, sku: TIER_EDITOR_PRODUCT.sku } },
    create: {
      tenantId,
      currentStock: 500,
      isActive: true,
      ...TIER_EDITOR_PRODUCT,
      stockMovements: {
        create: [
          {
            tenantId,
            type: "PURCHASE",
            quantity: 500,
            stockAfter: 500,
            notes: "Opening stock (e2e seed)",
          },
        ],
      },
    },
    update: { isActive: true, pricePerUnit: TIER_EDITOR_PRODUCT.pricePerUnit, ...ZERO_TIERS },
  });

  // W-1859: find-or-create only; the restriction itself is the BETA harness's, per run.
  await prisma.product.upsert({
    where: { tenantId_sku: { tenantId, sku: RESTRICTED_FIXTURE_PRODUCT.sku } },
    create: {
      tenantId,
      currentStock: 500,
      isActive: true,
      ...RESTRICTED_FIXTURE_PRODUCT,
      stockMovements: {
        create: [
          {
            tenantId,
            type: "PURCHASE",
            quantity: 500,
            stockAfter: 500,
            notes: "Opening stock (e2e seed)",
          },
        ],
      },
    },
    update: { isActive: true },
  });

  // W-2473: create-only. A reseed changes nothing on an existing row, so a spec's own stock or reorder edit stays.
  await prisma.product.upsert({
    where: { tenantId_sku: { tenantId, sku: REORDER_FIXTURE_PRODUCT.sku } },
    create: {
      tenantId,
      currentStock: 10,
      isActive: true,
      ...REORDER_FIXTURE_PRODUCT,
      stockMovements: {
        create: [
          {
            tenantId,
            type: "PURCHASE",
            quantity: 10,
            stockAfter: 10,
            notes: "Opening stock (e2e seed)",
          },
        ],
      },
    },
    update: {},
  });

  // W-2502: find-or-create on the sku; a reseed puts the price back (row 601).
  await prisma.product.upsert({
    where: { tenantId_sku: { tenantId, sku: REPEAT_CASE_PRODUCT.sku } },
    create: {
      tenantId,
      currentStock: 500,
      isActive: true,
      ...REPEAT_CASE_PRODUCT,
      stockMovements: {
        create: [
          {
            tenantId,
            type: "PURCHASE",
            quantity: 500,
            stockAfter: 500,
            notes: "Opening stock (e2e seed)",
          },
        ],
      },
    },
    update: { isActive: true, pricePerUnit: REPEAT_CASE_PRODUCT.pricePerUnit, ...ZERO_TIERS },
  });

  // W-3581: a reseed puts the fixture's own figures back.
  await prisma.product.upsert({
    where: { tenantId_sku: { tenantId, sku: PACK_COST_PRODUCT.sku } },
    create: { tenantId, isActive: true, ...PACK_COST_PRODUCT },
    update: { isActive: true, averageCost: null, ...PACK_COST_PRODUCT },
  });

  // One SENT invoice so 06 CP-01 scans real amount cells on a fresh DB (its "$" scan otherwise
  // reads the empty-state block as a malformatted amount).
  await prisma.invoice.upsert({
    where: { tenantId_invoiceNumber: { tenantId, invoiceNumber: FIXTURE_INVOICE_NUMBER } },
    create: {
      tenantId,
      customerId: customers[0].id,
      invoiceNumber: FIXTURE_INVOICE_NUMBER,
      status: "SENT",
      sentAt: new Date(),
      subtotal: cents(BOX_PRICE_CENTS),
      total: cents(BOX_PRICE_CENTS),
      items: {
        create: [
          {
            tenantId, // a nested create is not tenant-scoped for us — set it explicitly (B571 class)
            description: "E2E Fixture Boxed Case",
            qty: 1,
            unitPrice: cents(BOX_PRICE_CENTS),
            subtotal: cents(BOX_PRICE_CENTS),
          },
        ],
      },
    },
    update: {},
  });

  // W-1485: three category-grouped invoices (grouped, credit-only, single-category) for BETA captures and the email / PDF /
  // category-summary work. Built by lib/grouped-invoice-fixtures.cjs from @routeflow/pricing; found by number, so a re-run
  // creates nothing (`update: {}`). Same tenant as every write above (TENANT_SLUG's assertTestTenant).
  for (const f of groupedInvoiceFixtures()) {
    await prisma.invoice.upsert({
      where: { tenantId_invoiceNumber: { tenantId, invoiceNumber: f.invoiceNumber } },
      create: {
        tenantId,
        customerId: customers[0].id,
        invoiceNumber: f.invoiceNumber,
        status: "SENT",
        sentAt: new Date(),
        lineGrouping: f.lineGrouping,
        subtotal: f.subtotal,
        total: f.total,
        items: {
          create: f.items.map((i) => ({
            tenantId,
            position: i.position,
            description: i.description,
            qty: i.qty,
            unitPrice: i.unitPrice,
            subtotal: i.subtotal,
            productCategoryLabel: i.productCategoryLabel,
          })),
        },
      },
      update: {},
    });
  }

  // One PENDING order + one line (see FIXTURE_ORDER_KEY). Same numbering rule as the app.
  const widget = products.get("E2E-FIX-001");
  // B587: NUMERIC max over conforming `ORD-<1..9 digits>` numbers only (ORD-SEED-1 and friends
  // sort above every numeric number as text) — the same rule as apps/api/src/orders/order-number.ts.
  const existingOrderNumbers = await prisma.order.findMany({
    where: { tenantId, orderNumber: { startsWith: "ORD-" } },
    select: { orderNumber: true },
  });
  const maxSeq = existingOrderNumbers.reduce((max, o) => {
    const m = /^ORD-([0-9]{1,9})$/.exec(o.orderNumber ?? "");
    return m ? Math.max(max, Number(m[1])) : max;
  }, 0);
  const orderNumber = `ORD-${String(maxSeq + 1).padStart(5, "0")}`;
  await prisma.order.upsert({
    where: { tenantId_idempotencyKey: { tenantId, idempotencyKey: FIXTURE_ORDER_KEY } },
    create: {
      tenantId,
      customerId: customers[1].id,
      orderNumber,
      idempotencyKey: FIXTURE_ORDER_KEY,
      // A staff create for this customer must never hit MERGE_CHOICE_REQUIRED (409) because of
      // the fixture order: specs 08/13 create orders for the first picker customer.
      skipAutoMerge: true,
      status: "PENDING",
      subtotal: cents(ORDER_QTY * WIDGET_A_CENTS),
      total: cents(ORDER_QTY * WIDGET_A_CENTS),
      lineItems: {
        create: [
          {
            tenantId,
            productId: widget.id,
            status: "PENDING",
            qty: ORDER_QTY,
            unitPrice: cents(WIDGET_A_CENTS),
            subtotal: cents(ORDER_QTY * WIDGET_A_CENTS),
          },
        ],
      },
    },
    // Self-healing like the customer/product upserts: a spec or operator that cancelled/moved the
    // fixture order would otherwise leave REG-B24 (needs an ACTIVE line) red forever.
    update: {
      status: "PENDING",
      skipAutoMerge: true,
      lineItems: { updateMany: { where: {}, data: { status: "PENDING" } } },
    },
  });

  // W-1482: the receivable PO. Create-only, found by poNumber, so a re-seed (or a spec that received
  // it) never duplicates or rewrites it.
  let supplier = await prisma.supplier.findFirst({
    where: { tenantId, name: FIXTURE_SUPPLIER_NAME },
  });
  if (!supplier) {
    supplier = await prisma.supplier.create({
      data: { tenantId, name: FIXTURE_SUPPLIER_NAME, contactName: "E2E Fixture" },
    });
  }
  const poLines = FIXTURE_PO_LINES.map((l) => ({ ...l, productId: products.get(l.sku).id }));
  const poTotalCents = poLines.reduce((sum, l) => sum + l.qty * l.unitCents, 0);
  await prisma.purchaseOrder.upsert({
    where: { tenantId_poNumber: { tenantId, poNumber: FIXTURE_PO_NUMBER } },
    create: {
      tenantId,
      poNumber: FIXTURE_PO_NUMBER,
      supplierId: supplier.id,
      status: "SENT",
      sentAt: new Date(),
      notes: "E2E fixture purchase order (nothing received)",
      totalAmount: cents(poTotalCents),
      items: {
        create: poLines.map((l) => ({
          tenantId, // nested create is not tenant-scoped for us (B571 class)
          productId: l.productId,
          qtyOrdered: l.qty,
          unitCost: cents(l.unitCents),
          totalCost: cents(l.qty * l.unitCents),
        })),
      },
    },
    update: {},
  });

  const variant = await ensureVariantFixture(tenantId);
  products.set(variant.sku, variant);
  await ensureBetaStateFixtures(tenantId, customers, products, supplier);
  await ensureDispatchRunFixture(tenantId, customers, products);
  await ensureFlavorInvoiceFixture(tenantId, customers[0].id);
  await ensureFlavorInvoiceFixture(tenantId, customers[0].id, UNCLEAR_INVOICE_NUMBER);
  await ensureVehicleRunFixtureIfLocal(tenantId);

  console.log(
    `  ✓ Commerce fixtures present: ${FIXTURE_CUSTOMERS.length} customers, ${FIXTURE_PRODUCTS.length + 1} products (1 boxed, 1 tier-editor), 1 invoice, 1 order, 1 receivable PO`,
  );
}

// W-2424: the family and its one variant (see VARIANT_PRODUCT). Both upsert on tenantId_sku, so a re-seed adds nothing; the update
// branch repairs the family's name and the variant's parent, name and label. The family row carries no stock, as the app's
// createFamilyContainer writes it (kind FAMILY, unit each, no parent); the variant gets the same opening PURCHASE movement as the
// other fixture products. Prices are left alone on update, like the other fixtures. Returns the variant.
async function ensureVariantFixture(
  tenantId,
  familyFixture = VARIANT_FAMILY_PRODUCT,
  variantFixture = VARIANT_PRODUCT,
) {
  const family = await prisma.product.upsert({
    where: { tenantId_sku: { tenantId, sku: familyFixture.sku } },
    create: { tenantId, kind: "FAMILY", isActive: true, ...familyFixture },
    update: { isActive: true, kind: "FAMILY", name: familyFixture.name },
  });
  return prisma.product.upsert({
    where: { tenantId_sku: { tenantId, sku: variantFixture.sku } },
    create: {
      tenantId,
      kind: "VARIANT",
      parentProductId: family.id,
      currentStock: 500,
      isActive: true,
      ...variantFixture,
      stockMovements: {
        create: [
          {
            tenantId,
            type: "PURCHASE",
            quantity: 500,
            stockAfter: 500,
            notes: "Opening stock (e2e seed)",
          },
        ],
      },
    },
    update: {
      isActive: true,
      kind: "VARIANT",
      parentProductId: family.id,
      name: variantFixture.name,
      variantName: variantFixture.variantName,
    },
  });
}

// W-2719: a dedicated family with two flavors on one sent invoice, for "Total by product". Its own records, so no other
// fixture moves. Pack of 10: 12 + 8 = 20 pcs ("1 box · 10 pcs"). Found by number, so a re-run creates nothing.
const FLAVOR_INVOICE_NUMBER = "E2E-FIX-INV-FLAVORS";
// The same two lines, the second saved with no box/piece split, as old invoices have it: "2 lines", no total.
const UNCLEAR_INVOICE_NUMBER = "E2E-FIX-INV-UNCLEAR";
const FLAVOR_FAMILY = {
  sku: "E2E-FIX-FLAVOR",
  name: "Acme Pod",
  unit: "each",
  pricePerUnit: cents(1000),
};
async function ensureFlavorInvoiceFixture(
  tenantId,
  customerId,
  invoiceNumber = FLAVOR_INVOICE_NUMBER,
) {
  const lines = [];
  for (const [position, [name, qty]] of [
    ["Lime", 12],
    ["Plum", 8],
  ].entries()) {
    const product = await ensureVariantFixture(tenantId, FLAVOR_FAMILY, {
      sku: `${FLAVOR_FAMILY.sku}-${name.toUpperCase()}`,
      name,
      variantName: name,
      unit: "each",
      unitsPerBox: 10,
      pricePerUnit: cents(1000),
    });
    const split = { qty, boxes: Math.floor(qty / 10), pieces: qty % 10, unitsPerBox: 10 };
    lines.push({
      tenantId,
      position,
      productId: product.id,
      description: `${FLAVOR_FAMILY.name} - ${name}`,
      ...split,
      ...(position && invoiceNumber === UNCLEAR_INVOICE_NUMBER && { boxes: null, pieces: null }),
      unitPrice: cents(1000),
      subtotal: computeLineSubtotal({ unitPrice: 10, ...split }).toFixed(2),
    });
  }
  const total = roundMoney(lines.reduce((sum, l) => sum + Number(l.subtotal), 0)).toFixed(2);
  await prisma.invoice.upsert({
    where: { tenantId_invoiceNumber: { tenantId, invoiceNumber } },
    create: {
      tenantId,
      customerId,
      invoiceNumber,
      status: "SENT",
      sentAt: new Date(),
      subtotal: total,
      total,
      items: { create: lines },
    },
    update: {},
  });
}

// W-2480: a dedicated fixture for the /routes active-run vehicle badge (never the shared e2e_driver). A login-less DRIVER user
// (password null, so no sign-in is possible, same as the nullable User.password), its Driver with a vehicle, and its own SCHEDULED
// run on the dispatch route. Local DB only (ensureVehicleRunFixtureIfLocal). Independent of E2E_DRIVER_PASSWORD. Find-by-unique-key then create: no update, no delete. Same
// tenant as every write above (TENANT_SLUG's assertTestTenant). Run after ensureDispatchRunFixture (it creates the route).
const VEHICLE_FIXTURE_USERNAME = "E2E-FIX-VEHICLE-DRIVER";
const VEHICLE_RUN_MARKER = "E2E-FIX-RUN-VEHICLE";
async function ensureVehicleRunFixture(tenantId) {
  let user = await prisma.user.findFirst({
    where: { tenantId, username: VEHICLE_FIXTURE_USERNAME },
  });
  if (!user) {
    user = await prisma.user.create({
      data: {
        email: "e2e-fix-vehicle-driver@e2e-routeflow.test",
        username: VEHICLE_FIXTURE_USERNAME,
        password: null,
        role: "DRIVER",
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
      },
    });
  }
  let driver = await prisma.driver.findFirst({ where: { tenantId, userId: user.id } });
  if (!driver) {
    driver = await prisma.driver.create({
      data: {
        tenantId,
        userId: user.id,
        contactName: "E2E-FIX Vehicle Driver",
        status: "ACTIVE",
        vehicleMake: "Ford",
        vehicleModel: "Transit",
        vehiclePlate: "E2E-VAN-1",
      },
    });
  }
  const route = await prisma.route.findFirstOrThrow({
    where: { tenantId, name: DISPATCH_ROUTE_NAME },
  });
  const run = await prisma.routeRun.findFirst({
    where: { tenantId, routeId: route.id, notes: VEHICLE_RUN_MARKER },
  });
  if (!run) {
    const config = await prisma.tenantConfig.findFirst({
      where: { tenantId },
      select: { timezone: true },
    });
    await prisma.routeRun.create({
      data: {
        tenantId,
        routeId: route.id,
        notes: VEHICLE_RUN_MARKER,
        status: "SCHEDULED",
        scheduledDate: tenantTodayUtcMidnight(config?.timezone),
        driverId: driver.id,
      },
    });
  }
}

// W-2249: today as YYYY-MM-DD in the tenant's own zone (TenantConfig.timezone, America/New_York when unset), stored the way
// createRun stores a date-only input (UTC midnight). Same tenant as every write above (TENANT_SLUG's assertTestTenant).
function tenantTodayUtcMidnight(timezone) {
  const ymd = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone || "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  return new Date(`${ymd}T00:00:00.000Z`);
}

// W-2249: find-or-create the route, its two template stops and the run, then RESET the run on every seed: SCHEDULED, today,
// the e2e driver (null when E2E_DRIVER_PASSWORD was unset), stops PENDING, its own two CONFIRMED orders re-attached, any other order unlinked. Stops are
// upserted on the (routeRunId, stopNumber) / (routeId, stopNumber) uniques and the run is found by route + marker, so a
// re-seed never adds a row. Stop 1 = customers[1], stop 2 = customers[0].
async function ensureDispatchRunFixture(tenantId, customers, products) {
  const widget = products.get("E2E-FIX-001");
  const variant = products.get(VARIANT_PRODUCT.sku);
  const [config, driverUser] = await Promise.all([
    prisma.tenantConfig.findFirst({ where: { tenantId }, select: { timezone: true } }),
    prisma.user.findFirst({ where: { tenantId, username: DRIVER_USERNAME }, select: { id: true } }),
  ]);
  const driver = driverUser
    ? await prisma.driver.findFirst({ where: { tenantId, userId: driverUser.id } })
    : null;
  const scheduledDate = tenantTodayUtcMidnight(config?.timezone);
  const stopSpecs = [
    // W-2424: stop 2's one line is the family variant (same price as Widget A, so no total moves); stop 1 keeps Widget A. Stop 2's
    // customer has one order with something left to bill, so the invoice-from-order row has one "Choose items…" to click.
    {
      stopNumber: 1,
      customerId: customers[1].id,
      orderNumber: DISPATCH_ORDER_NUMBERS[0],
      product: widget,
    },
    {
      stopNumber: 2,
      customerId: customers[0].id,
      orderNumber: DISPATCH_ORDER_NUMBERS[1],
      product: variant,
    },
  ];

  let route = await prisma.route.findFirst({ where: { tenantId, name: DISPATCH_ROUTE_NAME } });
  if (!route) {
    route = await prisma.route.create({
      data: { tenantId, name: DISPATCH_ROUTE_NAME, driverId: driver?.id ?? null },
    });
  }
  let run = await prisma.routeRun.findFirst({
    where: { tenantId, routeId: route.id, notes: DISPATCH_RUN_MARKER },
  });
  const runData = {
    status: "SCHEDULED",
    scheduledDate,
    driverId: driver?.id ?? null,
    startedAt: null,
    completedAt: null,
  };
  run = run
    ? await prisma.routeRun.update({ where: { id: run.id }, data: runData })
    : await prisma.routeRun.create({
        data: { tenantId, routeId: route.id, notes: DISPATCH_RUN_MARKER, ...runData },
      });

  for (const spec of stopSpecs) {
    const routeStop = await prisma.routeStop.upsert({
      where: { routeId_stopNumber: { routeId: route.id, stopNumber: spec.stopNumber } },
      create: {
        tenantId,
        routeId: route.id,
        stopNumber: spec.stopNumber,
        customerId: spec.customerId,
      },
      update: { customerId: spec.customerId },
    });
    const stopReset = {
      status: "PENDING",
      customerId: spec.customerId,
      routeStopId: routeStop.id,
      arrivedAt: null,
      completedAt: null,
      driverNote: null,
      skipReason: null,
    };
    const runStop = await prisma.routeRunStop.upsert({
      where: { routeRunId_stopNumber: { routeRunId: run.id, stopNumber: spec.stopNumber } },
      create: {
        tenantId,
        routeRunId: run.id,
        stopNumber: spec.stopNumber,
        podPhotoUrls: [],
        ...stopReset,
      },
      update: stopReset,
    });
    const orderLinks = { routeRunId: run.id, routeRunStopId: runStop.id };
    const lineCents = WIDGET_A_CENTS;
    await prisma.order.upsert({
      where: {
        tenantId_idempotencyKey: { tenantId, idempotencyKey: `e2e-fixture-${spec.orderNumber}` },
      },
      create: {
        tenantId,
        customerId: spec.customerId,
        orderNumber: spec.orderNumber,
        idempotencyKey: `e2e-fixture-${spec.orderNumber}`,
        skipAutoMerge: true,
        source: "PHONE",
        sourceRecorded: true,
        status: "CONFIRMED",
        subtotal: cents(lineCents),
        total: cents(lineCents),
        ...orderLinks,
        lineItems: {
          create: [
            {
              tenantId,
              productId: spec.product.id,
              status: "CONFIRMED",
              authorChannel: "STAFF",
              qty: 1,
              unitPrice: cents(lineCents),
              subtotal: cents(lineCents),
            },
          ],
        },
      },
      update: {
        status: "CONFIRMED",
        skipAutoMerge: true,
        ...orderLinks,
        // W-2424: the volume persists, so an order made by an older seed with the other product gets the stop's product on its one line.
        lineItems: {
          updateMany: { where: {}, data: { status: "CONFIRMED", productId: spec.product.id } },
        },
      },
    });
  }

  // W-2374: an older seed (W-2249) linked the DELIVERED / SHIPPED beta orders to this run's stops. Unlink anything on this run
  // that is not one of its own orders. The ids are asserted first: Prisma drops an undefined where key and a many-write would widen.
  const stopIds = (
    await prisma.routeRunStop.findMany({
      where: { tenantId, routeRunId: run.id },
      select: { id: true },
    })
  ).map((r) => r.id);
  if (!tenantId || !run.id) throw new Error("dispatch run fixture ids missing");
  await prisma.order.updateMany({
    where: {
      tenantId,
      orderNumber: { notIn: DISPATCH_ORDER_NUMBERS },
      OR: [{ routeRunId: run.id }, { routeRunStopId: { in: stopIds } }],
    },
    data: { routeRunId: null, routeRunStopId: null },
  });
}

// W-1816: fixtures in the states the BETA captures need (scripts/beta/seed-map.json keys order.deliveredLine, invoice.paid,
// invoice.shippedLine, purchaseOrder.billed). Create-only upserts found by a fixed E2E-FIX-* number (`update: {}`), so a re-seed
// duplicates nothing; ensureDeliveredOrder then restores the two fixture orders and their invoices to the seeded
// values. Same e2e-routeflow tenant as every write above. Whole units and integer cents, written through the same cents() helper as the fixtures above. Order numbers are deliberately not ORD-<digits>
// (see FIXTURE_ORDER_KEY: a conforming number would skew the tenant's sequence).
const BETA_DELIVERED_ORDER = { number: "E2E-FIX-ORD-DELIVERED", qty: 3, unitCents: WIDGET_A_CENTS };
const BETA_SHIPPED_ORDER = { number: "E2E-FIX-ORD-SHIPPED", qty: 2, unitCents: WIDGET_A_CENTS };
// W-2479: its own order for the fixture return, so the shipped-order betas keep their order untouched.
const BETA_RETURNED_ORDER = { number: "E2E-FIX-ORD-RETURNED", qty: 2, unitCents: WIDGET_A_CENTS };
const BETA_RETURNED_INVOICE_NUMBER = "E2E-FIX-INV-RETURNED";
const BETA_VARIANT_ORDER = { number: "E2E-FIX-ORD-VARIANT", qty: 2, unitCents: WIDGET_A_CENTS };
const BETA_VARIANT_INVOICE_NUMBER = "E2E-FIX-INV-VARIANT";
const BETA_PAID_INVOICE_NUMBER = "E2E-FIX-INV-PAID";
const BETA_SHIPPED_INVOICE_NUMBER = "E2E-FIX-INV-SHIPPED";
const BETA_DELIVERED_INVOICE_NUMBER = "E2E-FIX-INV-DELIVERED";
const BETA_BILLED_PO_NUMBER = "E2E-FIX-PO-BILLED";
const BETA_BILL_NUMBER = "E2E-FIX-BILL-001";
const BETA_PAYMENT_NUMBER = "E2E-FIX-PAY-001";
const BETA_PARTIAL_INVOICE_NUMBER = "E2E-FIX-INV-PARTIAL";
const BETA_PARTIAL_PAYMENT_NUMBER = "E2E-FIX-PAY-002";
const BETA_OVERDUE_INVOICE_NUMBER = "E2E-FIX-INV-OVERDUE";
// W-2413: an overdue invoice that belongs to an order (the order card's overdue state).
const BETA_OVERDUE_ORDER = {
  number: "E2E-FIX-ORD-OVERDUE",
  qty: 2,
  unitCents: WIDGET_A_CENTS,
  dueDaysAgo: 30,
};
const BETA_OVERDUE_ORDER_INVOICE_NUMBER = "E2E-FIX-INV-ORD-OVERDUE";
// W-2479: the one fixture return (hangs off BETA_RETURNED_ORDER); seeded by ensureBetaStateFixtures2. Its customer is its own,
// outside the e2e_fixture_cust_ prefix: the order, unpaid invoice and return must not move a shared customer's balance.
const RETURNS_CUSTOMER = {
  username: "e2e_fixture_returns",
  businessName: "E2E Fixture Returns Customer",
};
const FIXTURE_RETURN_NUMBER = "E2E-FIX-RET-001";

// Midnight UTC, n days before today: the shape of every overdue due date the fixtures write.
function utcDaysAgo(n) {
  return new Date(
    Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`) - n * 86_400_000,
  );
}

// The app invoices every order at DELIVERED, so each fixture order gets its invoice (same shape as the fixtures above).
// W-2423: a spec that carries `priceType` + `originalCents` is a price-level line (the SPECIAL shape the app writes: the level's price
// as unitPrice, the list price as originalPrice). Its subtotal comes from the pricing package, never from qty * price here; the
// older specs keep their integer-cents total. `issueDaysAgo` moves the sale date back to now each run so it stays inside the
// sales card's default window.
async function ensureDeliveredOrder(tenantId, customerId, product, spec, invoiceNumber) {
  const priceFields = spec.priceType
    ? { priceType: spec.priceType, originalPrice: cents(spec.originalCents) }
    : {};
  const total = spec.priceType
    ? roundMoney(
        computeLineSubtotal({ unitPrice: Number(cents(spec.unitCents)), qty: spec.qty }),
      ).toFixed(2)
    : cents(spec.qty * spec.unitCents);
  const saleDate = spec.issueDaysAgo != null ? utcDaysAgo(spec.issueDaysAgo) : null;
  await prisma.order.upsert({
    where: { tenantId_idempotencyKey: { tenantId, idempotencyKey: `e2e-fixture-${spec.number}` } },
    create: {
      tenantId,
      customerId,
      orderNumber: spec.number,
      idempotencyKey: `e2e-fixture-${spec.number}`,
      skipAutoMerge: true,
      source: "PHONE",
      sourceRecorded: true,
      status: "DELIVERED",
      deliveredAt: saleDate ?? new Date(),
      subtotal: total,
      total,
      lineItems: {
        create: [
          {
            tenantId,
            productId: product.id,
            status: "DELIVERED",
            authorChannel: "STAFF",
            qty: spec.qty,
            deliveredQty: spec.qty,
            invoicedQty: spec.qty,
            unitPrice: cents(spec.unitCents),
            ...priceFields,
            subtotal: total,
          },
        ],
      },
    },
    update: {},
  });
  const order = await prisma.order.findFirst({
    where: { tenantId, orderNumber: spec.number },
    include: { lineItems: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
  });
  await prisma.invoice.upsert({
    where: { tenantId_invoiceNumber: { tenantId, invoiceNumber } },
    create: {
      tenantId,
      customerId,
      orderId: order.id,
      invoiceNumber,
      status: "SENT",
      sentAt: new Date(),
      ...(saleDate ? { issueDate: saleDate } : {}),
      ...(spec.dueDaysAgo ? { dueDate: utcDaysAgo(spec.dueDaysAgo) } : {}),
      subtotal: total,
      total,
      items: {
        create: [
          {
            tenantId,
            position: 0,
            productId: product.id,
            orderItemId: order.lineItems[0].id,
            description: `E2E Fixture ${spec.number} line`,
            qty: spec.qty,
            unitPrice: cents(spec.unitCents),
            ...priceFields,
            subtotal: total,
          },
        ],
      },
    },
    update: {},
  });
  // W-1816b: the volume persists across BETA ticks, so write the seeded values back onto the fixture (a capture that saved an
  // edit must not drift it for the next PR) and drop lines a capture added. Found by the E2E-FIX-* number + tenant id; the ids
  // are asserted first because Prisma drops an undefined where key and a many-write would widen.
  const invoice = await prisma.invoice.findFirst({
    where: { tenantId, invoiceNumber },
    include: { items: { orderBy: [{ position: "asc" }, { id: "asc" }] } },
  });
  if ([tenantId, order.id, invoice.id].some((v) => !v)) throw new Error("beta fixture ids missing");
  const extraLineIds = order.lineItems.slice(1).map((l) => l.id);
  const extraItemIds = invoice.items.slice(1).map((i) => i.id);
  const money = { subtotal: total, total };
  await prisma.$transaction([
    prisma.invoiceItem.deleteMany({
      where: { tenantId, invoiceId: invoice.id, id: { in: extraItemIds } },
    }),
    prisma.orderItem.deleteMany({
      where: { tenantId, orderId: order.id, id: { in: extraLineIds } },
    }),
    prisma.orderItem.update({
      where: { id: order.lineItems[0].id },
      data: {
        status: "DELIVERED",
        qty: spec.qty,
        deliveredQty: spec.qty,
        invoicedQty: spec.qty,
        unitPrice: cents(spec.unitCents),
        ...priceFields,
        subtotal: total,
      },
    }),
    prisma.invoiceItem.update({
      where: { id: invoice.items[0].id },
      data: {
        qty: spec.qty,
        unitPrice: cents(spec.unitCents),
        ...priceFields,
        ...(spec.priceType ? { discount: cents(0) } : {}),
        subtotal: total,
      },
    }),
    prisma.order.update({
      where: { id: order.id },
      data: { status: "DELIVERED", ...money, ...(saleDate ? { deliveredAt: saleDate } : {}) },
    }),
    prisma.invoice.update({
      where: { id: invoice.id },
      data: {
        status: "SENT",
        ...money,
        ...(saleDate ? { issueDate: saleDate } : {}),
        // W-2413: only a fixture that declares dueDaysAgo carries a due date; the older two stay null.
        ...(spec.dueDaysAgo ? { dueDate: utcDaysAgo(spec.dueDaysAgo) } : {}),
      },
    }),
  ]);
  return order;
}

// W-1503 / W-2423: the ONE create site for a paid fixture invoice (the payment-row pins allow exactly one nested payment create).
// One line for the whole total; each payment row is a seed row, so it is stamped SYSTEM. A real buyer's card payment is
// BUYER_ONLINE; the fixture stays SYSTEM on purpose (payment-recorder-scripts.spec.ts pins every script create to SYSTEM) and the
// online label never reads recordedVia: it reads a SETTLED CARD BuyerPaymentRequest with the same paymentGroupId.
// Create-only (`update: {}`): found by number, so a re-run adds nothing. Returns the invoice.
function ensurePaidFixture(tenantId, customerId, f) {
  const totalCents = f.totalCents ?? BOX_PRICE_CENTS;
  return prisma.invoice.upsert({
    where: { tenantId_invoiceNumber: { tenantId, invoiceNumber: f.invoiceNumber } },
    create: {
      tenantId,
      customerId,
      invoiceNumber: f.invoiceNumber,
      status: f.status,
      sentAt: new Date(),
      paidAt: f.status === "PAID" ? new Date() : null,
      subtotal: cents(totalCents),
      total: cents(totalCents),
      items: {
        create: [
          {
            tenantId,
            position: 0,
            description: f.description,
            qty: 1,
            unitPrice: cents(totalCents),
            subtotal: cents(totalCents),
          },
        ],
      },
      payments: {
        create: f.payments.map((p) => ({
          tenantId,
          amount: cents(p.cents),
          method: p.method,
          status: "PAID",
          paymentNumber: p.number,
          paymentGroupId: p.paymentGroupId ?? null,
          advancePaymentId: p.advancePaymentId ?? null,
          creditNoteId: p.creditNoteId ?? null,
          recordedById: null, // W-1503 K2a: a seed is SYSTEM
          recordedVia: "SYSTEM",
        })),
      },
    },
    update: {},
  });
}

async function ensureBetaStateFixtures(tenantId, customers, products, supplier) {
  const widget = products.get("E2E-FIX-001");
  // 1. order.deliveredLine: a DELIVERED order whose one line is DELIVERED (the refusal with "Reopen order").
  await ensureDeliveredOrder(
    tenantId,
    customers[1].id,
    widget,
    BETA_DELIVERED_ORDER,
    BETA_DELIVERED_INVOICE_NUMBER,
  );

  // 2. invoice.paid: SENT-then-fully-paid, one line, one PAID payment for the whole total (Void disabled with its reason).
  // 2b. invoice.partPaid (W-1503): the same fixture, PARTIAL with one CASH payment of half the total, so the row's Void
  //     payment button shows (isPaymentEditable hides it on PAID). One create site serves both; the upsert keeps a re-run at one payment.
  await ensurePaidFixture(tenantId, customers[0].id, {
    invoiceNumber: BETA_PAID_INVOICE_NUMBER,
    status: "PAID",
    description: "E2E Fixture Paid Line",
    payments: [{ number: BETA_PAYMENT_NUMBER, cents: BOX_PRICE_CENTS, method: "CASH" }],
  });
  await ensurePaidFixture(tenantId, customers[0].id, {
    invoiceNumber: BETA_PARTIAL_INVOICE_NUMBER,
    status: "PARTIAL",
    description: "E2E Fixture Partly Paid Line",
    payments: [{ number: BETA_PARTIAL_PAYMENT_NUMBER, cents: BOX_PRICE_CENTS / 2, method: "CASH" }],
  });

  // 2c. W-2126: one invoice 30 days past due with one logged call (sent in a support session, so no user), so the Follow up
  //     beta row has a "Last contact" line to open History from. Create-only (found by number / entry kind), so a re-run adds nothing.
  const overdue = await prisma.invoice.upsert({
    where: { tenantId_invoiceNumber: { tenantId, invoiceNumber: BETA_OVERDUE_INVOICE_NUMBER } },
    create: {
      tenantId,
      customerId: customers[0].id,
      invoiceNumber: BETA_OVERDUE_INVOICE_NUMBER,
      status: "SENT",
      sentAt: new Date(Date.now() - 31 * 86_400_000),
      dueDate: utcDaysAgo(30),
      subtotal: cents(BOX_PRICE_CENTS),
      total: cents(BOX_PRICE_CENTS),
      items: {
        create: [
          {
            tenantId,
            position: 0,
            description: "E2E Fixture Overdue Line",
            qty: 1,
            unitPrice: cents(BOX_PRICE_CENTS),
            subtotal: cents(BOX_PRICE_CENTS),
          },
        ],
      },
    },
    update: {},
  });
  if (
    !(await prisma.collectionEntry.findFirst({
      where: { tenantId, invoiceId: overdue.id, kind: "CONTACT" },
    }))
  )
    await prisma.collectionEntry.create({
      data: {
        tenantId,
        customerId: customers[0].id,
        invoiceId: overdue.id,
        kind: "CONTACT",
        channel: "CALL",
        outcome: "NO_ANSWER",
        note: "",
        userId: null,
      },
    });

  // W-2413: the invoice is create-only above, so it ages a day per day and a beta that snoozed it would hide it for every
  //     later PR. Write the due date and sent date back and clear only the hold; payments, status and contacts are untouched.
  //     The ids are asserted first because Prisma drops an undefined where key and a many-write would widen.
  if ([tenantId, overdue.id].some((v) => !v)) throw new Error("beta overdue fixture ids missing");
  await prisma.$transaction([
    prisma.invoice.update({
      where: { id: overdue.id },
      data: { dueDate: utcDaysAgo(30), sentAt: new Date(Date.now() - 31 * 86_400_000) },
    }),
    prisma.invoiceFollowUpState.updateMany({
      where: { tenantId, invoiceId: overdue.id },
      data: { snoozedThrough: null },
    }),
  ]);

  // 2d. W-2413: one overdue invoice that belongs to an order (customers[1]), 30 days past due.
  await ensureDeliveredOrder(
    tenantId,
    customers[1].id,
    widget,
    BETA_OVERDUE_ORDER,
    BETA_OVERDUE_ORDER_INVOICE_NUMBER,
  );

  // 3. invoice.shippedLine: an issued invoice billed from a DELIVERED order line (the correction sheet asks "What happened to them?").
  await ensureDeliveredOrder(
    tenantId,
    customers[0].id,
    widget,
    BETA_SHIPPED_ORDER,
    BETA_SHIPPED_INVOICE_NUMBER,
  );

  // 3b. W-2424: a DELIVERED order whose one line is the family variant, with its invoice (the BETA return row finds it by number).
  await ensureDeliveredOrder(
    tenantId,
    customers[1].id,
    products.get(VARIANT_PRODUCT.sku),
    BETA_VARIANT_ORDER,
    BETA_VARIANT_INVOICE_NUMBER,
  );

  // 4. invoice.categorySummary: no fixture. There is no showCategorySummary setting in the schema or code at this sha
  //    (E2E-FIX-INV-GROUPED already carries lineGrouping "category").
  // 6. past-due subscription: its own approved test tenant, seedPastDueTenant() below (e2e-pastdue).

  // 5. purchaseOrder.billed: a RECEIVED PO (every line fully received) with its one linked vendor bill (VendorBill.purchaseOrderId).
  const billedLines = FIXTURE_PO_LINES.map((l) => ({ ...l, productId: products.get(l.sku).id }));
  const billedCents = billedLines.reduce((sum, l) => sum + l.qty * l.unitCents, 0);
  const po = await prisma.purchaseOrder.upsert({
    where: { tenantId_poNumber: { tenantId, poNumber: BETA_BILLED_PO_NUMBER } },
    create: {
      tenantId,
      poNumber: BETA_BILLED_PO_NUMBER,
      supplierId: supplier.id,
      status: "RECEIVED",
      sentAt: new Date(),
      notes: "E2E fixture purchase order (received and billed)",
      totalAmount: cents(billedCents),
      items: {
        create: billedLines.map((l) => ({
          tenantId,
          productId: l.productId,
          qtyOrdered: l.qty,
          qtyReceived: l.qty,
          unitCost: cents(l.unitCents),
          totalCost: cents(l.qty * l.unitCents),
        })),
      },
    },
    update: {},
  });
  await prisma.vendorBill.upsert({
    where: { tenantId_billNumber: { tenantId, billNumber: BETA_BILL_NUMBER } },
    create: {
      tenantId,
      billNumber: BETA_BILL_NUMBER,
      supplierId: supplier.id,
      purchaseOrderId: po.id,
      status: "RECEIVED",
      billDate: new Date(),
      receivedDate: new Date(),
      subtotal: cents(billedCents),
      totalOwed: cents(billedCents),
      notes: "E2E fixture vendor bill linked to E2E-FIX-PO-BILLED",
      items: {
        create: billedLines.map((l) => ({
          tenantId,
          productId: l.productId,
          description: `E2E Fixture ${l.sku}`,
          qty: l.qty,
          unitCost: cents(l.unitCents),
          lineTotal: cents(l.qty * l.unitCents),
        })),
      },
    },
    update: {},
  });
}

// The buyer is a GLOBAL account (not tenant-scoped) with a committed throwaway password, and this
// script is also run against production (`railway run ... e2e-seed.js`). So the fixture is created
// ONLY when the resolved target is provably local (allowlist in lib/local-db-target.cjs) — never on
// Railway or any host we cannot classify — and no flag overrides that.
// #2195: grant flag.units_v1 through the same TenantFeatureOverride row the Backoffice writes
// (FeatureOverrideService.grant), then seed the Piece/Case x12 product. Idempotent: an active
// GRANT is left alone; an expired or DENY row (a spec's leftover) is revoked first, because the
// partial unique index allows one un-revoked row per (tenant, key). Only ever called with the
// e2e-routeflow tenant id, which TENANT_SLUG's assertTestTenant already approved.
// Owner rule: agents never flip a production flag; the owner grants flag.units_v1 on a real
// environment. So the grant AND the fixture product run only against a provably-local DB — the
// same isLocalDbTarget gate the buyer fixture uses. `--print-target` prints this same plan, which
// is how e2e-seed-script.spec.ts proves a non-local target skips it without touching a database.
function unitsFixturePlan(url) {
  return isLocalDbTarget(url) ? "run (local target)" : "skipped (non-local target)";
}

async function ensureUnitsFixtureIfLocal(tenantId) {
  if (!isLocalDbTarget(dbUrl)) {
    console.log(`  - units_v1 fixture ${unitsFixturePlan(dbUrl)}`);
    return;
  }
  await ensureUnitsFixture(tenantId);
  console.log(`  ✓ flag.units_v1 granted; ${UNITS_PRODUCT.sku} has Piece + Case x12`);
}

// W-2413: landed_cost on e2e-routeflow, local DB only (the seed also runs against production, and an agent never grants an
// add-on there). The gate stays dark; this only makes the data reachable for a beta on the local stack.
async function ensureLandedCostAddonIfLocal(tenantId) {
  if (!isLocalDbTarget(dbUrl)) {
    console.log(`  - landed_cost add-on ${unitsFixturePlan(dbUrl)}`);
    return;
  }
  await ensureAddon(tenantId, LANDED_COST_ADDON);
  console.log(`  ✓ ${LANDED_COST_ADDON} add-on active`);
}

// W-2480: the vehicle run fixture, local database only (same isLocalDbTarget(dbUrl) gate as the fixtures above; dbUrl comes from
// resolveTargetDbUrl() in main). The seed also runs against production, and this row is needed only by betas on the local stack.
async function ensureVehicleRunFixtureIfLocal(tenantId) {
  if (!isLocalDbTarget(dbUrl)) {
    console.log(`  - W-2480 vehicle run fixture ${unitsFixturePlan(dbUrl)}`);
    return;
  }
  await ensureVehicleRunFixture(tenantId);
  console.log("  ✓ W-2480 vehicle run fixture: E2E-FIX driver with a vehicle + SCHEDULED run");
}

// W-2593: the draft invoice of an order not yet delivered, with editing before delivery switched on (seed key
// invoice.pendingOrder). A re-run writes the one line back to qty 3, so a capture that saved 4 does not drift the next one.
const PENDING_MIRROR_ORDER_NUMBER = "E2E-FIX-ORD-PENDINV";
const PENDING_MIRROR_INVOICE_NUMBER = "E2E-FIX-INV-PENDMIRROR";

async function ensurePendingMirrorFixture(tenantId) {
  const featureKey = "invoice_edit_before_delivery";
  const reason = "e2e-seed: W-2593 beta fixture on the approved test tenant";
  await prisma.tenantFeatureConfig.upsert({
    where: { tenantId_featureKey: { tenantId, featureKey } },
    create: { tenantId, featureKey, mode: "on", reason },
    update: { mode: "on", reason },
  });
  const customer = await prisma.customer.findFirstOrThrow({
    where: { tenantId, businessName: FIXTURE_CUSTOMERS[0].businessName, deletedAt: null },
  });
  const product = await prisma.product.findFirstOrThrow({
    where: { tenantId, sku: "E2E-FIX-001" },
  });
  const unitPrice = cents(WIDGET_A_CENTS);
  const total = cents(3 * WIDGET_A_CENTS);
  const line = { qty: 3, unitPrice, subtotal: total };
  const money = { subtotal: total, total };
  const idempotencyKey = `e2e-fixture-${PENDING_MIRROR_ORDER_NUMBER}`;
  const order = await prisma.order.upsert({
    where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    create: {
      tenantId,
      customerId: customer.id,
      orderNumber: PENDING_MIRROR_ORDER_NUMBER,
      idempotencyKey,
      skipAutoMerge: true,
      source: "PHONE",
      sourceRecorded: true,
      status: "PENDING",
      ...money,
      lineItems: {
        create: [
          {
            tenantId,
            productId: product.id,
            authorChannel: "STAFF",
            invoicedQty: 3,
            ...line,
          },
        ],
      },
    },
    update: { status: "PENDING", ...money },
    include: { lineItems: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
  });
  const invoice = await prisma.invoice.upsert({
    where: {
      tenantId_invoiceNumber: { tenantId, invoiceNumber: PENDING_MIRROR_INVOICE_NUMBER },
    },
    create: {
      tenantId,
      customerId: customer.id,
      orderId: order.id,
      invoiceNumber: PENDING_MIRROR_INVOICE_NUMBER,
      status: "DRAFT",
      ...money,
      items: {
        create: [
          {
            tenantId,
            position: 0,
            productId: product.id,
            orderItemId: order.lineItems[0].id,
            description: "E2E Fixture pending order line",
            ...line,
          },
        ],
      },
    },
    update: { status: "DRAFT", ...money },
    include: { items: { orderBy: [{ position: "asc" }, { id: "asc" }] } },
  });
  if (!order.lineItems[0] || !invoice.items[0])
    throw new Error("pending mirror fixture has no line");
  await prisma.$transaction([
    prisma.orderItem.update({
      where: { id: order.lineItems[0].id },
      data: { invoicedQty: 3, ...line },
    }),
    prisma.invoiceItem.update({ where: { id: invoice.items[0].id }, data: line }),
  ]);
}

// W-3138: a pending order with two boxed flavors of one family at one price, for the order page's family price question
// (seed key order.flavors). The capture never saves, so a re-run finds it as it was made.
const FLAVOR_ORDER_NUMBER = "E2E-FIX-ORD-FLAVORS";

async function ensureFlavorOrderFixture(tenantId) {
  // not customer 0: that one keeps a single order with something left to bill (W-2424)
  const customer = await prisma.customer.findFirstOrThrow({
    where: { tenantId, businessName: FIXTURE_CUSTOMERS[1].businessName, deletedAt: null },
  });
  const skus = ["LIME", "PLUM"].map((name) => `${FLAVOR_FAMILY.sku}-${name}`);
  const flavors = await prisma.product.findMany({
    where: { tenantId, sku: { in: skus } },
    orderBy: { sku: "asc" },
  });
  const split = { qty: 10, boxes: 1, pieces: 0, unitsPerBox: 10 };
  const price = FLAVOR_FAMILY.pricePerUnit;
  const total = cents(2000);
  const idempotencyKey = `e2e-fixture-${FLAVOR_ORDER_NUMBER}`;
  await prisma.order.upsert({
    where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    create: {
      tenantId,
      customerId: customer.id,
      orderNumber: FLAVOR_ORDER_NUMBER,
      idempotencyKey,
      skipAutoMerge: true,
      source: "PHONE",
      sourceRecorded: true,
      status: "PENDING",
      subtotal: total,
      total,
      lineItems: {
        create: flavors.map(({ id: productId }) => ({
          tenantId,
          productId,
          authorChannel: "STAFF",
          ...split,
          unitPrice: price,
          subtotal: price,
        })),
      },
    },
    update: {},
  });
}

// W-3828: a parcel shipped three weeks ago and still with the carrier (seed key order.parcel). Every run puts it back there.
const PARCEL_ORDER = { number: "E2E-FIX-ORD-PARCEL", qty: 2, unitCents: WIDGET_A_CENTS };

async function ensureParcelFixture(tenantId) {
  const customer = await prisma.customer.findFirstOrThrow({
    where: { tenantId, businessName: FIXTURE_CUSTOMERS[1].businessName, deletedAt: null },
  });
  const product = await prisma.product.findFirstOrThrow({
    where: { tenantId, sku: "E2E-FIX-001" },
  });
  await ensureDeliveredOrder(tenantId, customer.id, product, PARCEL_ORDER, "E2E-FIX-INV-PARCEL");
  await prisma.order.update({
    where: {
      tenantId_idempotencyKey: { tenantId, idempotencyKey: `e2e-fixture-${PARCEL_ORDER.number}` },
    },
    data: {
      status: "OUT_FOR_DELIVERY",
      fulfillPath: "SHIP",
      shippedAt: utcDaysAgo(21),
      deliveredAt: null,
      lineItems: { updateMany: { where: {}, data: { status: "PENDING", deliveredQty: 0 } } },
    },
  });
}

// W-3665: one draft no order holds, dated 30 days before the run, for the invoice list's "older than a week" line. A re-run
// writes the date back, so it is always old. Its one line names no product, so no stock, price or rule fixture sees it.
const OLD_DRAFT_INVOICE_NUMBER = "E2E-FIX-INV-OLDDRAFT";

async function ensureOldDraftFixture(tenantId) {
  const customer = await prisma.customer.findFirstOrThrow({
    where: { tenantId, businessName: FIXTURE_CUSTOMERS[1].businessName, deletedAt: null },
  });
  const total = cents(WIDGET_A_CENTS);
  const keep = { status: "DRAFT", issueDate: utcDaysAgo(30) };
  await prisma.invoice.upsert({
    where: { tenantId_invoiceNumber: { tenantId, invoiceNumber: OLD_DRAFT_INVOICE_NUMBER } },
    create: {
      tenantId,
      customerId: customer.id,
      invoiceNumber: OLD_DRAFT_INVOICE_NUMBER,
      ...keep,
      subtotal: total,
      total,
      items: {
        create: [
          {
            tenantId,
            position: 0,
            description: "E2E Fixture old draft line",
            qty: 1,
            unitPrice: total,
            subtotal: total,
          },
        ],
      },
    },
    update: keep,
  });
}

// W-2423: the second set of beta fixtures, local database only. The seed also runs against production, and these money and stock
// rows are needed only by betas, which run on the local stack. Both gates print the same plan as `--print-target`.
async function ensureBetaStateFixtures2IfLocal(tenantId) {
  if (!isLocalDbTarget(dbUrl)) {
    console.log(`  - W-2423 beta fixtures ${unitsFixturePlan(dbUrl)}`);
    return;
  }
  await ensureBetaStateFixtures2(tenantId);
  await ensurePendingMirrorFixture(tenantId);
  await ensureFlavorOrderFixture(tenantId);
  await ensureParcelFixture(tenantId);
  await ensureOldDraftFixture(tenantId);
  console.log(
    "  ✓ W-2423 fixtures: used credit, online card payment, posted freight, discounted sale",
  );
}

// W-2525: one DRAFT estimate for the estimate email dialog's beta (seed key estimate.draft). Create-only (find, then create; a
// re-run and a capture's edits are left alone). Its customer is its own (username outside the e2e_fixture_cust_ prefix, so the
// 3-customer count and the pickers are unchanged) and carries the @example.com email and address the dialog needs.
const ESTIMATE_FIXTURE = {
  number: "E2E-FIX-EST-DRAFT",
  username: "e2e_fixture_estcust",
  businessName: "E2E Estimate Customer",
  email: "estimate.customer@example.com",
  lines: [
    { sku: "E2E-FIX-001", qty: 2, unitCents: WIDGET_A_CENTS },
    { sku: "E2E-FIX-002", qty: 1, unitCents: WIDGET_B_CENTS },
  ],
};

async function ensureEstimateFixture(tenantId) {
  const f = ESTIMATE_FIXTURE;
  if (await prisma.estimate.findFirst({ where: { tenantId, estimateNumber: f.number } })) return;
  const user = await ensureFixtureUser(tenantId, f);
  let customer = await prisma.customer.findFirst({ where: { userId: user.id } });
  if (!customer) {
    customer = await prisma.customer.create({
      data: {
        userId: user.id,
        tenantId,
        businessName: f.businessName,
        contactName: "E2E Estimate",
        email: f.email,
      },
    });
    // Not a nested create: the address row needs its own tenantId (CustomerAddress_tenantId_nn).
    await prisma.customerAddress.create({
      data: {
        tenantId,
        customerId: customer.id,
        line1: "1 Example Way",
        city: "Austin",
        state: "TX",
        zip: "78701",
        isDefault: true,
      },
    });
  }
  const items = [];
  for (const l of f.lines) {
    const product = await prisma.product.findFirstOrThrow({ where: { tenantId, sku: l.sku } });
    items.push({
      tenantId,
      productId: product.id,
      description: product.name,
      qty: l.qty,
      unitPrice: cents(l.unitCents),
      subtotal: roundMoney(
        computeLineSubtotal({ unitPrice: l.unitCents / 100, qty: l.qty }),
      ).toFixed(2),
    });
  }
  const total = roundMoney(items.reduce((sum, i) => sum + Number(i.subtotal), 0)).toFixed(2);
  await prisma.estimate.create({
    data: {
      tenantId,
      customerId: customer.id,
      estimateNumber: f.number,
      status: "DRAFT",
      subtotal: total,
      total,
      issueDate: new Date(),
      items: { create: items },
    },
  });
}

// W-2476: one backordered BOXED line, for the Backorder report's beta. Create-only (find, then create; a re-run and a
// capture's edits are left alone). The product and the order carry their own E2E-FIX-BACKORDER names, so no other
// fixture or spec counts them. 3 boxes + 5 pieces of a 24-piece case, 12 pieces sold past stock.
const BACKORDER_FIXTURE = {
  sku: "E2E-FIX-BACKORDER",
  productName: "E2E Backorder Rice Carton",
  orderNumber: "E2E-FIX-ORD-BACKORDER",
  unitsPerBox: 24,
  boxPriceCents: 2400,
  boxes: 3,
  pieces: 5,
  backorderedPieces: 12,
};

async function ensureBackorderFixture(tenantId) {
  const f = BACKORDER_FIXTURE;
  const customer = await prisma.customer.findFirstOrThrow({
    where: { tenantId, businessName: FIXTURE_CUSTOMERS[1].businessName, deletedAt: null },
  });
  const product =
    (await prisma.product.findFirst({ where: { tenantId, sku: f.sku } })) ??
    (await prisma.product.create({
      data: {
        tenantId,
        sku: f.sku,
        name: f.productName,
        unit: "box",
        pricePerUnit: cents(f.boxPriceCents),
        unitsPerBox: f.unitsPerBox,
        currentStock: 0,
        isActive: true,
      },
    }));
  if (await prisma.order.findFirst({ where: { tenantId, orderNumber: f.orderNumber } })) return;
  const subtotal = roundMoney(
    computeLineSubtotal({
      unitPrice: f.boxPriceCents / 100,
      qty: f.boxes * f.unitsPerBox + f.pieces,
      boxes: f.boxes,
      pieces: f.pieces,
      unitsPerBox: f.unitsPerBox,
    }),
  ).toFixed(2);
  await prisma.order.create({
    data: {
      tenantId,
      customerId: customer.id,
      orderNumber: f.orderNumber,
      idempotencyKey: `e2e-fixture-${f.orderNumber}`,
      skipAutoMerge: true,
      source: "PHONE",
      sourceRecorded: true,
      status: "CONFIRMED",
      subtotal,
      total: subtotal,
      lineItems: {
        create: [
          {
            tenantId,
            productId: product.id,
            status: "PENDING",
            authorChannel: "STAFF",
            qty: f.boxes * f.unitsPerBox + f.pieces,
            boxes: f.boxes,
            pieces: f.pieces,
            unitPrice: cents(f.boxPriceCents),
            subtotal,
            backorderedPieces: f.backorderedPieces,
          },
        ],
      },
    },
  });
}

async function ensureEstimateFixtureIfLocal(tenantId) {
  if (!isLocalDbTarget(dbUrl)) {
    console.log(`  - W-2525 estimate fixture ${unitsFixturePlan(dbUrl)}`);
    return;
  }
  await ensureEstimateFixture(tenantId);
  console.log(`  ✓ W-2525 fixture: ${ESTIMATE_FIXTURE.number} (one DRAFT estimate, two lines)`);
}

async function ensureBackorderFixtureIfLocal(tenantId) {
  if (!isLocalDbTarget(dbUrl)) {
    console.log(`  - W-2476 backorder fixture ${unitsFixturePlan(dbUrl)}`);
    return;
  }
  await ensureBackorderFixture(tenantId);
  console.log(`  ✓ W-2476 fixture: ${BACKORDER_FIXTURE.orderNumber} (one backordered boxed line)`);
}

// W-1483 B2: two received purchase orders, each with ONE bill-backed ACTUAL freight charge that is NOT posted, so a BETA row can
// Post one and Void the other from the PO page. Two orders (not two charges on one) because a row clicks Post or Void by name
// and each order then shows exactly one. Create-only and found by poNumber, so a re-seed adds nothing; a charge a BETA run
// posted stays posted until the next reset (undoing a post is a reversal, not a seed write). Amounts are cents(), like the
// posted freight fixture; the bill carries no purchaseOrderId (the app refuses a goods bill there). Local DB only.
// Own product (20 pieces on hand, average cost 2.00) with one PURCHASE movement per order for its received 10, referenced by
// the PO number as the freight fixture does, so a post splits stock and cost of goods sold like a real received order and moves
// no other fixture's average cost. A charge a run voided is re-created (the find ignores voided rows).
const POST_CHARGE_PRODUCT = {
  sku: "E2E-FIX-POSTCHG",
  name: "E2E Fixture Post Charge Widget",
  unit: "each",
  pricePerUnit: cents(500),
};
const POST_CHARGE_FIXTURES = [
  { poNumber: "E2E-FIX-PO-POSTCHG", billNumber: "E2E-FIX-BILL-POSTCHG", amountCents: 1000 },
  { poNumber: "E2E-FIX-PO-VOIDCHG", billNumber: "E2E-FIX-BILL-VOIDCHG", amountCents: 500 },
];

async function ensureLandedPostFixtures(tenantId, fixtureProduct) {
  const supplier = await prisma.supplier.findFirstOrThrow({
    where: { tenantId, name: FIXTURE_SUPPLIER_NAME },
  });
  const product = await fixtureProduct(POST_CHARGE_PRODUCT, {
    currentStock: "20.000",
    averageCost: "2.0000",
  });
  let stockAfter = 0;
  for (const f of POST_CHARGE_FIXTURES) {
    const po = await prisma.purchaseOrder.upsert({
      where: { tenantId_poNumber: { tenantId, poNumber: f.poNumber } },
      create: {
        tenantId,
        poNumber: f.poNumber,
        supplierId: supplier.id,
        status: "RECEIVED",
        sentAt: new Date(),
        notes: "E2E fixture purchase order (received, freight charge not posted)",
        totalAmount: cents(2000),
        items: {
          create: [
            {
              tenantId,
              productId: product.id,
              qtyOrdered: 10,
              qtyReceived: 10,
              unitCost: cents(200),
              totalCost: cents(2000),
            },
          ],
        },
      },
      update: {},
      include: { items: true },
    });
    const bill = await prisma.vendorBill.upsert({
      where: { tenantId_billNumber: { tenantId, billNumber: f.billNumber } },
      create: {
        tenantId,
        billNumber: f.billNumber,
        supplierId: supplier.id,
        status: "RECEIVED",
        billDate: new Date(),
        receivedDate: new Date(),
        subtotal: cents(f.amountCents),
        totalOwed: cents(f.amountCents),
        notes: `E2E fixture freight bill for ${f.poNumber}`,
        items: {
          create: [
            {
              tenantId,
              description: "E2E Fixture Freight",
              qty: 1,
              unitCost: cents(f.amountCents),
              lineTotal: cents(f.amountCents),
            },
          ],
        },
      },
      update: {},
    });
    stockAfter += 10;
    if (
      !(await prisma.stockMovement.findFirst({
        where: { tenantId, productId: product.id, type: "PURCHASE", reference: f.poNumber },
      }))
    ) {
      await prisma.stockMovement.create({
        data: {
          tenantId,
          productId: product.id,
          type: "PURCHASE",
          quantity: 10,
          unitCost: "2.0000",
          avgCostAfter: "2.0000",
          stockAfter: `${stockAfter}.000`,
          supplierId: supplier.id,
          reference: f.poNumber,
          notes: "E2E fixture purchase (post charge)",
          effectiveAt: utcDaysAgo(3),
        },
      });
    }
    if (
      !(await prisma.purchaseOrderCharge.findFirst({
        where: { tenantId, poId: po.id, voidedAt: null },
      }))
    ) {
      await prisma.purchaseOrderCharge.create({
        data: {
          tenantId,
          poId: po.id,
          vendorBillId: bill.id,
          kind: "ACTUAL",
          label: "Freight",
          amount: cents(f.amountCents),
          effectiveAt: new Date(),
          allocations: {
            create: [
              { tenantId, purchaseOrderItemId: po.items[0].id, amount: cents(f.amountCents) },
            ],
          },
        },
      });
    }
  }
}

async function ensureCarrierTenantIfLocal() {
  if (!isLocalDbTarget(dbUrl)) {
    console.log(`  - ${CARRIER_TENANT_SLUG} ${unitsFixturePlan(dbUrl)}`);
    return;
  }
  await ensureCarrierTenant();
}

// A small standing test business: tenant, config, the two operator logins and a manual subscription. Returns its id.
// Called only with slugs assertTestTenant approved above.
async function ensureSmallTenant(slug, name, plan = "LITE") {
  const version = await prisma.planVersion.findFirst({
    where: { status: "PUBLISHED" },
    orderBy: { version: "desc" },
  });
  let tenant = await prisma.tenant.findUnique({ where: { slug } });
  const want = { status: "ACTIVE", plan, class: "TEST" };
  if (!tenant) {
    console.log(`Creating tenant "${slug}"...`);
    tenant = await prisma.tenant.create({ data: { slug, name, ...want } });
  } else if (Object.entries(want).some(([k, v]) => tenant[k] !== v)) {
    tenant = await prisma.tenant.update({ where: { id: tenant.id }, data: want });
  }
  const tenantId = tenant.id;
  await prisma.tenantConfig.upsert({
    where: { tenantId },
    create: { tenantId, businessName: name, timezone: "America/New_York" },
    update: {},
  });
  for (const u of [
    {
      username: TENANT_ADMIN_USERNAME,
      email: `e2e_admin@${slug}.test`,
      password: TENANT_ADMIN_PASSWORD,
      role: "TENANT_ADMIN",
    },
    {
      username: OPERATOR_USERNAME,
      email: `admin@${slug}.test`,
      password: OPERATOR_PASSWORD,
      role: "OPERATOR",
    },
  ]) {
    const found = await prisma.user.findFirst({ where: { tenantId, username: u.username } });
    if (found) continue;
    await prisma.user.create({
      data: {
        email: u.email,
        username: u.username,
        password: await bcrypt.hash(u.password, 10),
        role: u.role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
      },
    });
  }
  const sub = {
    currentPlan: plan,
    // Above LITE: no key of its own, so the plan resolves from the tenant's, as e2e-routeflow's does.
    planKey: plan === "LITE" ? "LITE" : null,
    planVersionId: version?.id ?? null,
    cycle: "MONTHLY",
    externalPayment: true,
    externalPaymentMethod: "OTHER",
    stripeCustomerId: null,
    stripeSubId: null,
    pastDueSince: null,
    pastDueInvoiceId: null,
    pausedAt: null,
  };
  await prisma.tenantSubscription.upsert({
    where: { tenantId },
    create: { tenantId, ...sub },
    update: sub,
  });
  return tenantId;
}

// #5716: the business that ships by carrier and holds neither fleet add-on, so the order screen hides the delivery/shipping switch.
// An explicit fulfilment mode is what hides it (mode unset still shows it). Nothing is granted: no add-on row, no override.
// Same shape as seedPastDueTenant without its past-due parts. The mode is written back every run.
async function ensureCarrierTenant() {
  const tenantId = await ensureSmallTenant(CARRIER_TENANT_SLUG, "E2E Carrier");
  const mode = {
    mode: "ship",
    reason: "e2e-seed: a carrier-only fixture business on the approved test tenant (W-2423)",
  };
  await prisma.tenantFeatureConfig.upsert({
    where: { tenantId_featureKey: { tenantId, featureKey: "fulfilment_model" } },
    create: { tenantId, featureKey: "fulfilment_model", ...mode },
    update: mode,
  });
  console.log(`  ✓ ${CARRIER_TENANT_SLUG}: fulfilment_model ship, no fleet add-on`);
}

async function ensureInvoiceLedTenantIfLocal() {
  if (!isLocalDbTarget(dbUrl)) {
    console.log(`  - ${LED_TENANT_SLUG} ${unitsFixturePlan(dbUrl)}`);
    return;
  }
  await ensureInvoiceLedTenant();
}

// W-2602: one delivered, order-linked, SENT and unpaid invoice (seed key invoice.led) with "invoice edits move stock" on.
// ensureDeliveredOrder writes the order and invoice back to the seeded line every run.
async function ensureInvoiceLedTenant() {
  // The edit page reads customer prices (flag.pricing_tiers), so this one needs e2e-routeflow's plan.
  const tenantId = await ensureSmallTenant(LED_TENANT_SLUG, "E2E Invoice Led", "PROFESSIONAL");
  const featureKey = "invoice_edit_moves_stock";
  const mode = { mode: "on", reason: "e2e-seed: W-2602 beta fixture on the approved test tenant" };
  await prisma.tenantFeatureConfig.upsert({
    where: { tenantId_featureKey: { tenantId, featureKey } },
    create: { tenantId, featureKey, ...mode },
    update: mode,
  });
  const user = await ensureFixtureUser(tenantId, { username: "e2e_led_cust" });
  const customer = await prisma.customer.upsert({
    where: { userId: user.id },
    create: {
      userId: user.id,
      businessName: "E2E Led Customer",
      contactName: "E2E Fixture",
      tenantId,
    },
    update: { deletedAt: null },
  });
  const product = await prisma.product.upsert({
    where: { tenantId_sku: { tenantId, sku: "E2E-FIX-LED" } },
    create: {
      tenantId,
      sku: "E2E-FIX-LED",
      name: "E2E Led Widget",
      unit: "each",
      pricePerUnit: cents(WIDGET_A_CENTS),
      currentStock: 500,
      isActive: true,
      stockMovements: {
        create: [
          {
            tenantId,
            type: "PURCHASE",
            quantity: 500,
            stockAfter: 500,
            notes: "Opening stock (e2e seed)",
          },
        ],
      },
    },
    update: { isActive: true },
  });
  await ensureDeliveredOrder(
    tenantId,
    customer.id,
    product,
    { number: "E2E-FIX-ORD-LED", qty: 3, unitCents: WIDGET_A_CENTS },
    "E2E-FIX-INV-LED",
  );
  console.log(`  ✓ ${LED_TENANT_SLUG}: invoice_edit_moves_stock on, E2E-FIX-INV-LED`);
}

const USED_ADVANCE_REFERENCE = "E2E-FIX-ADV-USED";
const USED_CREDIT_NOTE_NUMBER = "E2E-FIX-CN-USED";
const CREDIT_USED_INVOICE_NUMBER = "E2E-FIX-INV-CREDITUSED";
const ONLINE_CARD_INVOICE_NUMBER = "E2E-FIX-INV-ONLINECARD";
const MOVED_TO_CREDIT_INVOICE_NUMBER = "E2E-FIX-INV-MOVED";
const ONLINE_CARD_GROUP_ID = "e2e-fix-group-onlinecard";
const FREIGHT_PRODUCT = {
  sku: "E2E-FIX-FREIGHT",
  name: "E2E Fixture Freight Widget",
  unit: "each",
  pricePerUnit: cents(500),
};
const FREIGHT_PO_NUMBER = "E2E-FIX-PO-FREIGHT";
const FREIGHT_BILL_NUMBER = "E2E-FIX-BILL-FREIGHT";
const FREIGHT_ORDER = { number: "E2E-FIX-ORD-FREIGHT", qty: 4, unitCents: 500 };
const FREIGHT_INVOICE_NUMBER = "E2E-FIX-INV-FREIGHT";
// A sale at a customer price level below list: list 10.00, price level 2 at 8.00, 2 sold at 8.00 (SPECIAL, list kept as the
// original price). Its own product, so the product sales card holds exactly this sale and shows a 4.00 discount. The invoice is
// dated yesterday, written back each run, so it stays inside the card's default window (11 months back through today).
const DISCOUNT_PRODUCT = {
  sku: "E2E-FIX-DISCOUNT",
  name: "E2E Fixture Price Level Widget",
  unit: "each",
  pricePerUnit: cents(1000),
  priceTier2: cents(800),
};
const DISCOUNT_ORDER = {
  number: "E2E-FIX-ORD-DISCOUNT",
  qty: 2,
  unitCents: 800,
  priceType: "SPECIAL",
  originalCents: 1000,
  issueDaysAgo: 1,
};
const DISCOUNT_INVOICE_NUMBER = "E2E-FIX-INV-DISCOUNT";

// #5721 (used credit), #5732 (online card payment) and #5741 (freight already posted). Every row is found by its fixed number and
// created once; only the freight dates are written back each run (see the end). Same e2e-routeflow tenant as every write above.
async function ensureBetaStateFixtures2(tenantId) {
  const customer = await prisma.customer.findFirstOrThrow({
    where: { tenantId, businessName: FIXTURE_CUSTOMERS[0].businessName, deletedAt: null },
  });
  const saleCustomer = await prisma.customer.findFirstOrThrow({
    where: { tenantId, businessName: FIXTURE_CUSTOMERS[1].businessName, deletedAt: null },
  });
  const supplier = await prisma.supplier.findFirstOrThrow({
    where: { tenantId, name: FIXTURE_SUPPLIER_NAME },
  });

  // S2. A $14.00 advance and a $10.00 credit note, both fully used by one $24.00 paid invoice. Fully used on purpose: a credit
  // with money left would be applied to the other fixture invoices and change other betas. AdvancePayment has no unique key.
  const advance =
    (await prisma.advancePayment.findFirst({
      where: { tenantId, reference: USED_ADVANCE_REFERENCE },
    })) ??
    (await prisma.advancePayment.create({
      data: {
        tenantId,
        customerId: customer.id,
        amount: cents(1400),
        balance: cents(0),
        method: "CHECK",
        reference: USED_ADVANCE_REFERENCE,
        recordedById: null,
        recordedVia: "SYSTEM",
      },
    }));
  const creditNote = await prisma.creditNote.upsert({
    where: {
      tenantId_creditNoteNumber: { tenantId, creditNoteNumber: USED_CREDIT_NOTE_NUMBER },
    },
    create: {
      tenantId,
      creditNoteNumber: USED_CREDIT_NOTE_NUMBER,
      customerId: customer.id,
      amount: cents(1000),
      amountUsed: cents(1000),
      status: "APPLIED",
      reason: "E2E fixture credit note (fully used)",
      appliedAt: new Date(),
    },
    update: {},
  });
  const usedInvoice = await ensurePaidFixture(tenantId, customer.id, {
    invoiceNumber: CREDIT_USED_INVOICE_NUMBER,
    status: "PAID",
    description: "E2E Fixture Credit Used Line",
    totalCents: 2400,
    payments: [
      { number: "E2E-FIX-PAY-003", cents: 1400, method: "ADVANCE", advancePaymentId: advance.id },
      {
        number: "E2E-FIX-PAY-004",
        cents: 1000,
        method: "CREDIT_NOTE",
        creditNoteId: creditNote.id,
      },
    ],
  });
  if (!usedInvoice.id) throw new Error("beta credit-used invoice id missing");
  if (creditNote.appliedToInvoiceId !== usedInvoice.id) {
    await prisma.creditNote.update({
      where: { id: creditNote.id },
      data: { appliedToInvoiceId: usedInvoice.id },
    });
  }

  // W-2591: an invoice cut to 30.00 after two payments: the check was moved whole to credit, so its row reads 0.00. Rows only:
  // no credit is made here, so the customer's balance and every other fixture stay as they are.
  await ensurePaidFixture(tenantId, customer.id, {
    invoiceNumber: MOVED_TO_CREDIT_INVOICE_NUMBER,
    status: "PAID",
    description: "E2E Fixture Cut Line",
    totalCents: 3000,
    payments: [
      { number: "E2E-FIX-PAY-006", cents: 3000, method: "CASH" },
      { number: "E2E-FIX-PAY-007", cents: 0, method: "CHECK" },
    ],
  });

  // S3. A $24.00 invoice paid by one card payment; a SETTLED CARD request with the same payment group is what labels it online.
  // Rows only: no gateway is called or loaded. providerPaymentId is made up; stripeSessionId stays null.
  const cardInvoice = await ensurePaidFixture(tenantId, customer.id, {
    invoiceNumber: ONLINE_CARD_INVOICE_NUMBER,
    status: "PAID",
    description: "E2E Fixture Online Card Line",
    totalCents: 2400,
    payments: [
      {
        number: "E2E-FIX-PAY-005",
        cents: 2400,
        method: "CREDIT_CARD",
        paymentGroupId: ONLINE_CARD_GROUP_ID,
      },
    ],
  });
  if (
    !(await prisma.buyerPaymentRequest.findFirst({
      where: { tenantId, paymentGroupId: ONLINE_CARD_GROUP_ID },
    }))
  ) {
    await prisma.buyerPaymentRequest.create({
      data: {
        tenantId,
        customerId: customer.id,
        invoiceId: cardInvoice.id,
        kind: "CARD",
        status: "SETTLED",
        amount: cents(2400),
        paymentGroupId: ONLINE_CARD_GROUP_ID,
        providerPaymentId: "pi_e2e_fixture_onlinecard",
        decidedAt: new Date(),
      },
    });
  }

  // S4. Freight already posted: 10 pieces bought at 2.00, 4 sold, so 6 in stock; a 10.00 freight bill capitalised (6.00 into
  // stock, 4.00 to cost of goods sold), average 2.00 -> 3.00. Its own product, PO, order and bills, so no other fixture's cost
  // moves. The freight bill carries NO purchaseOrderId (the app refuses a goods bill there); the charge links it to the PO.
  // One writer for this function's fixture products (the freight product and the price-level product below).
  const fixtureProduct = (spec, create, update) =>
    prisma.product.upsert({
      where: { tenantId_sku: { tenantId, sku: spec.sku } },
      create: { tenantId, isActive: true, ...spec, ...create },
      update: { isActive: true, ...update },
    });
  const product = await fixtureProduct(FREIGHT_PRODUCT, {
    currentStock: "6.000",
    averageCost: "3.0000",
  });
  const po = await prisma.purchaseOrder.upsert({
    where: { tenantId_poNumber: { tenantId, poNumber: FREIGHT_PO_NUMBER } },
    create: {
      tenantId,
      poNumber: FREIGHT_PO_NUMBER,
      supplierId: supplier.id,
      status: "RECEIVED",
      sentAt: new Date(),
      notes: "E2E fixture purchase order (received, freight posted)",
      totalAmount: cents(2000),
      items: {
        create: [
          {
            tenantId,
            productId: product.id,
            qtyOrdered: 10,
            qtyReceived: 10,
            unitCost: cents(200),
            totalCost: cents(2000),
          },
        ],
      },
    },
    update: {},
    include: { items: true },
  });
  const bill = await prisma.vendorBill.upsert({
    where: { tenantId_billNumber: { tenantId, billNumber: FREIGHT_BILL_NUMBER } },
    create: {
      tenantId,
      billNumber: FREIGHT_BILL_NUMBER,
      supplierId: supplier.id,
      status: "RECEIVED",
      billDate: new Date(),
      receivedDate: new Date(),
      subtotal: cents(1000),
      totalOwed: cents(1000),
      notes: `E2E fixture freight bill for ${FREIGHT_PO_NUMBER}`,
      items: {
        create: [
          {
            tenantId,
            description: "E2E Fixture Freight",
            qty: 1,
            unitCost: cents(1000),
            lineTotal: cents(1000),
          },
        ],
      },
    },
    update: {},
  });

  // W-3665: a draft bill dated 30 days before each run, for the bills list's "older than a week" line. No product on it.
  const oldDraft = { tenantId, billNumber: "E2E-FIX-BILL-OLDDRAFT" };
  const keepOld = { status: "DRAFT", billDate: utcDaysAgo(30) };
  const oldLine = { description: "E2E Fixture old draft line", qty: 1, unitCost: cents(1000) };
  await prisma.vendorBill.upsert({
    where: { tenantId_billNumber: oldDraft },
    create: {
      ...oldDraft,
      ...keepOld,
      supplierId: supplier.id,
      subtotal: cents(1000),
      totalOwed: cents(1000),
      items: { create: [{ tenantId, lineTotal: cents(1000), ...oldLine }] },
    },
    update: keepOld,
  });
  const order = await ensureDeliveredOrder(
    tenantId,
    saleCustomer.id,
    product,
    FREIGHT_ORDER,
    FREIGHT_INVOICE_NUMBER,
  );

  // Movements, oldest first. Each type appears once per product, so (product, type) finds it.
  const purchaseAt = utcDaysAgo(3);
  const saleAt = utcDaysAgo(2);
  const today = utcDaysAgo(0);
  const movement = async (type, data) =>
    (await prisma.stockMovement.findFirst({ where: { tenantId, productId: product.id, type } })) ??
    (await prisma.stockMovement.create({
      data: { tenantId, productId: product.id, type, ...data },
    }));
  const purchase = await movement("PURCHASE", {
    quantity: 10,
    unitCost: "2.0000",
    avgCostAfter: "2.0000",
    stockAfter: "10.000",
    supplierId: supplier.id,
    reference: FREIGHT_PO_NUMBER,
    notes: "E2E fixture purchase (freight)",
    effectiveAt: purchaseAt,
  });
  const sale = await movement("SALE", {
    quantity: -FREIGHT_ORDER.qty,
    avgCostAfter: "2.0000",
    stockAfter: "6.000",
    reference: `ORDER:${order.id}`,
    effectiveAt: saleAt,
  });
  const landed = await movement("LANDED_COST", {
    quantity: 0,
    costValue: cents(600),
    avgCostAfter: "3.0000",
    stockAfter: "6.000",
    reference: FREIGHT_PO_NUMBER,
    effectiveAt: today,
  });
  const charge =
    (await prisma.purchaseOrderCharge.findFirst({ where: { tenantId, poId: po.id } })) ??
    (await prisma.purchaseOrderCharge.create({
      data: {
        tenantId,
        poId: po.id,
        vendorBillId: bill.id,
        kind: "ACTUAL",
        label: "Freight",
        amount: cents(1000),
        effectiveAt: today,
        postRequestedAt: today,
        postedAt: today,
        allocations: {
          create: [{ tenantId, purchaseOrderItemId: po.items[0].id, amount: cents(1000) }],
        },
      },
    }));
  const allocation = await prisma.purchaseOrderChargeAllocation.findFirstOrThrow({
    where: { tenantId, chargeId: charge.id },
  });
  const posting =
    (await prisma.purchaseOrderChargePosting.findFirst({
      where: { tenantId, chargeAllocationId: allocation.id, reversesPostingId: null },
    })) ??
    (await prisma.purchaseOrderChargePosting.create({
      data: {
        tenantId,
        chargeAllocationId: allocation.id,
        productId: product.id,
        mode: "CAPITALISED",
        allocated: cents(1000),
        toStock: cents(600),
        toOpenOrders: cents(0),
        toCogs: cents(400),
        received: 10,
        inStock: 6,
        openOrderPieces: 0,
        alreadyInvoiced: 4,
        stockMovementId: landed.id,
        effectiveAt: today,
      },
    }));

  // The reports open on this year to date, so a create-only date would fall out of range on 1 January. Move the dates back to
  // now each run and keep the order (purchase 3 days ago, sale 2 days ago, the rest today). Nothing else is rewritten. The ids
  // are asserted first because Prisma drops an undefined where key and a many-write would widen.
  if (
    [tenantId, product.id, purchase.id, sale.id, landed.id, charge.id, posting.id].some((v) => !v)
  )
    throw new Error("beta freight fixture ids missing");
  await prisma.$transaction([
    prisma.stockMovement.update({ where: { id: purchase.id }, data: { effectiveAt: purchaseAt } }),
    prisma.stockMovement.update({ where: { id: sale.id }, data: { effectiveAt: saleAt } }),
    prisma.stockMovement.update({ where: { id: landed.id }, data: { effectiveAt: today } }),
    prisma.purchaseOrderCharge.update({
      where: { id: charge.id },
      data: { effectiveAt: today, postRequestedAt: today, postedAt: today },
    }),
    prisma.purchaseOrderChargePosting.update({
      where: { id: posting.id },
      data: { effectiveAt: today },
    }),
  ]);

  // S5. One discounted sale (the product sales card's Discounts column). The price ladder is written back with the line, so a
  // changed ladder cannot leave the sale looking undiscounted. ensureDeliveredOrder restores the line, totals and sale date.
  const discounted = await fixtureProduct(
    DISCOUNT_PRODUCT,
    { currentStock: "0.000" },
    { pricePerUnit: DISCOUNT_PRODUCT.pricePerUnit, priceTier2: DISCOUNT_PRODUCT.priceTier2 },
  );
  await ensureDeliveredOrder(
    tenantId,
    saleCustomer.id,
    discounted,
    DISCOUNT_ORDER,
    DISCOUNT_INVOICE_NUMBER,
  );

  // S6. W-2479: one return on the dedicated returns customer's returned-order fixture (the customer page's Returns tab). The
  // order is made by ensureDeliveredOrder like the shipped fixture (the helper always writes its invoice). The return is created
  // once, found by its E2E-FIX-* number; a re-seed finds it and writes nothing. APPROVED, so it carries no refund figure (the
  // app writes refundAmount only at refund or inline capture) and no finance report moves.
  const returnsUser = await ensureFixtureUser(tenantId, RETURNS_CUSTOMER);
  const returnsCustomer = await prisma.customer.upsert({
    where: { userId: returnsUser.id },
    create: {
      userId: returnsUser.id,
      businessName: RETURNS_CUSTOMER.businessName,
      contactName: "E2E Fixture",
      tenantId,
    },
    update: { deletedAt: null },
  });
  const returnOrder = await ensureDeliveredOrder(
    tenantId,
    returnsCustomer.id,
    await prisma.product.findFirstOrThrow({ where: { tenantId, sku: "E2E-FIX-001" } }),
    BETA_RETURNED_ORDER,
    BETA_RETURNED_INVOICE_NUMBER,
  );
  const existingReturn = await prisma.return.findFirst({
    where: { tenantId, returnNumber: FIXTURE_RETURN_NUMBER },
  });
  if (!existingReturn) {
    await prisma.return.create({
      data: {
        tenantId,
        returnNumber: FIXTURE_RETURN_NUMBER,
        orderId: returnOrder.id,
        customerId: returnsCustomer.id,
        reason: "DAMAGED",
        status: "APPROVED",
        notes: "E2E fixture return (customer Returns tab)",
        items: {
          create: [
            {
              tenantId,
              productId: returnOrder.lineItems[0].productId,
              qty: BETA_RETURNED_ORDER.qty,
              reason: "DAMAGED",
              restock: false,
            },
          ],
        },
      },
    });
  }

  // W-1483 B2: the unposted freight charges, on the same product writer as the fixtures above.
  await ensureLandedPostFixtures(tenantId, fixtureProduct);
}

async function ensureUnitsFixture(tenantId) {
  const now = new Date();
  await prisma.tenantFeatureOverride.updateMany({
    where: { tenantId, featureKey: UNITS_FEATURE_KEY, revokedAt: null, expiresAt: { lte: now } },
    data: { revokedAt: now },
  });
  const active = await prisma.tenantFeatureOverride.findFirst({
    where: { tenantId, featureKey: UNITS_FEATURE_KEY, revokedAt: null },
  });
  if (active && active.effect !== "GRANT") {
    await prisma.tenantFeatureOverride.update({
      where: { id: active.id },
      data: { revokedAt: now },
    });
  }
  if (!active || active.effect !== "GRANT") {
    await prisma.tenantFeatureOverride.create({
      data: {
        tenantId,
        featureKey: UNITS_FEATURE_KEY,
        effect: "GRANT",
        kind: "SUPPORT",
        reason: UNITS_GRANT_REASON,
      },
    });
  }

  const product = await prisma.product.upsert({
    where: { tenantId_sku: { tenantId, sku: UNITS_PRODUCT.sku } },
    create: { tenantId, currentStock: 500, isActive: true, ...UNITS_PRODUCT },
    // Row 601: a reseed puts the prices back, so an aborted price spec cannot leave drift for the next run.
    update: { isActive: true, pricePerUnit: UNITS_PRODUCT.pricePerUnit, ...ZERO_TIERS },
  });
  await prisma.productUnit.upsert({
    where: { productId_label: { productId: product.id, label: UNITS_CASE.label } },
    create: { tenantId, productId: product.id, ...UNITS_CASE },
    update: { price: UNITS_CASE.price, ...NULL_UNIT_TIERS },
  });
  const caseDefault = await prisma.product.upsert({
    where: { tenantId_sku: { tenantId, sku: CASE_DEFAULT_PRODUCT.sku } },
    create: { tenantId, currentStock: 500, isActive: true, ...CASE_DEFAULT_PRODUCT },
    update: { isActive: true, pricePerUnit: CASE_DEFAULT_PRODUCT.pricePerUnit, ...ZERO_TIERS },
  });
  await prisma.productUnit.upsert({
    where: { productId_label: { productId: caseDefault.id, label: CASE_DEFAULT_LEVEL.label } },
    create: { tenantId, productId: caseDefault.id, ...CASE_DEFAULT_LEVEL },
    update: { price: CASE_DEFAULT_LEVEL.price, ...NULL_UNIT_TIERS, isDefaultSelling: true },
  });
}

async function ensureBuyerFixtureIfLocal(tenantId) {
  if (!isLocalDbTarget(dbUrl)) {
    console.log("  - buyer fixture skipped (non-local target)");
    return;
  }
  await ensureBuyerFixture(tenantId);
}

// A BuyerAccount whose CustomerLink to a dedicated customer on this tenant is ACTIVE (the
// "approved" state - the enum default is INVITED). Idempotent: each piece is found first and
// reported "exists", or created/repaired (re-approving a link a spec disconnected, un-deleting or
// unlocking the account, restoring a changed password).
async function ensureBuyerFixture(tenantId) {
  const user = await ensureFixtureUser(tenantId, BUYER_CUSTOMER);
  const customer = await prisma.customer.upsert({
    where: { userId: user.id },
    create: {
      userId: user.id,
      businessName: BUYER_CUSTOMER.businessName,
      contactName: "E2E Buyer",
      tenantId,
    },
    update: { deletedAt: null },
  });

  let account = await prisma.buyerAccount.findUnique({ where: { email: BUYER_EMAIL } });
  if (!account) {
    account = await prisma.buyerAccount.create({
      data: {
        email: BUYER_EMAIL,
        passwordHash: await bcrypt.hash(BUYER_PASSWORD, 10),
        name: "E2E Buyer",
        emailVerified: true,
      },
    });
    console.log(`  ✓ Created buyer: ${BUYER_EMAIL} (password: see e2e/helpers/constants.ts)`);
  } else {
    const passwordOk = await bcrypt.compare(BUYER_PASSWORD, account.passwordHash);
    const healthy =
      passwordOk &&
      account.status === "ACTIVE" &&
      !account.deletedAt &&
      !account.lockedUntil &&
      account.failedLoginAttempts === 0;
    if (!healthy) {
      account = await prisma.buyerAccount.update({
        where: { id: account.id },
        data: {
          status: "ACTIVE",
          deletedAt: null,
          lockedUntil: null,
          failedLoginAttempts: 0,
          ...(passwordOk ? {} : { passwordHash: await bcrypt.hash(BUYER_PASSWORD, 10) }),
        },
      });
      console.log(`  ✓ Repaired buyer: ${BUYER_EMAIL}`);
    } else {
      console.log(`  ✓ Buyer "${BUYER_EMAIL}" exists`);
    }
  }

  const link = await prisma.customerLink.findUnique({ where: { customerId: customer.id } });
  if (!link || link.buyerAccountId !== account.id || link.status !== "ACTIVE") {
    await prisma.customerLink.upsert({
      where: { customerId: customer.id },
      create: {
        buyerAccountId: account.id,
        customerId: customer.id,
        tenantId,
        status: "ACTIVE",
        linkedAt: new Date(),
      },
      update: {
        buyerAccountId: account.id,
        status: "ACTIVE",
        linkedAt: new Date(),
        disconnectedAt: null,
        disconnectedBy: null,
        inviteToken: null,
        inviteExpiresAt: null,
      },
    });
    console.log(`  ✓ Buyer approved-linked to "${BUYER_CUSTOMER.businessName}"`);
  } else {
    console.log(`  ✓ Buyer link to "${BUYER_CUSTOMER.businessName}" exists (ACTIVE)`);
  }
}

async function main() {
  const isRailway = dbUrl.includes("railway") || dbUrl.includes("rlwy");
  console.log(`\n🌱 E2E Seed — ${isRailway ? "⚠  RAILWAY" : "Local dev"}`);
  console.log(`   DB: ${dbUrl.replace(/:\/\/[^@]+@/, "://***@")}\n`);

  // ── Check if tenant already exists ──────────────────────────────────────────
  const existing = await prisma.tenant.findUnique({ where: { slug: TENANT_SLUG } });
  if (existing) {
    console.log(`✓ Tenant "${TENANT_SLUG}" already exists (id: ${existing.id})`);
    console.log("  Verifying users...");

    const op = await prisma.user.findFirst({
      where: { tenantId: existing.id, username: OPERATOR_USERNAME },
    });
    const cu = await prisma.user.findFirst({
      where: { tenantId: existing.id, username: CUSTOMER_USERNAME },
    });

    if (!op) {
      const hash = await bcrypt.hash(OPERATOR_PASSWORD, 10);
      await prisma.user.create({
        data: {
          email: "admin@e2e-routeflow.test",
          username: OPERATOR_USERNAME,
          password: hash,
          role: "OPERATOR",
          status: "ACTIVE",
          forcePasswordChange: false,
          tenantId: existing.id,
        },
      });
      console.log(`  ✓ Created missing operator: ${OPERATOR_USERNAME}`);
    } else {
      console.log(`  ✓ Operator "${OPERATOR_USERNAME}" exists`);
    }

    if (!cu) {
      const hash = await bcrypt.hash(CUSTOMER_PASSWORD, 10);
      await prisma.user.create({
        data: {
          email: "harbor_cafe@e2e-routeflow.test",
          username: CUSTOMER_USERNAME,
          password: hash,
          role: "CUSTOMER",
          status: "ACTIVE",
          forcePasswordChange: false,
          tenantId: existing.id,
        },
      });
      console.log(`  ✓ Created missing customer: ${CUSTOMER_USERNAME}`);
    } else {
      console.log(`  ✓ Customer "${CUSTOMER_USERNAME}" exists`);
    }
    // B917: link the customer login to a Customer record (idempotent).
    {
      const loginUser = await prisma.user.findFirst({
        where: { tenantId: existing.id, username: CUSTOMER_USERNAME },
      });
      if (loginUser) await ensureCustomerRecordFor(existing.id, loginUser.id);
    }

    // ── TENANT_ADMIN (B138 e2e precondition) ────────────────────────────────────
    // platform-admin impersonate() requires an ACTIVE TENANT_ADMIN; without one the
    // e2e tenant cannot be impersonated and spec 31 skips.
    const ta = await prisma.user.findFirst({
      where: { tenantId: existing.id, username: TENANT_ADMIN_USERNAME },
    });
    if (!ta) {
      const hash = await bcrypt.hash(TENANT_ADMIN_PASSWORD, 10);
      await prisma.user.create({
        data: {
          email: "e2e_admin@e2e-routeflow.test",
          username: TENANT_ADMIN_USERNAME,
          password: hash,
          role: "TENANT_ADMIN",
          status: "ACTIVE",
          forcePasswordChange: false,
          tenantId: existing.id,
        },
      });
      console.log(`  ✓ Created missing tenant admin: ${TENANT_ADMIN_USERNAME}`);
    } else {
      console.log(`  ✓ Tenant admin "${TENANT_ADMIN_USERNAME}" exists`);
    }

    // ── SESSIONS_OP (F14 spec 32 precondition, L-050) ───────────────────────────
    // Spec 32 (active-sessions) must never consume the shared admin/operator.json
    // refresh token — it logs in fresh as its own OPERATOR and only ever revokes
    // ITS OWN sessions.
    const so = await prisma.user.findFirst({
      where: { tenantId: existing.id, username: SESSIONS_OP_USERNAME },
    });
    if (!so) {
      const hash = await bcrypt.hash(SESSIONS_OP_PASSWORD, 10);
      await prisma.user.create({
        data: {
          email: "e2e_sessions_op@e2e-routeflow.test",
          username: SESSIONS_OP_USERNAME,
          password: hash,
          role: "OPERATOR",
          status: "ACTIVE",
          forcePasswordChange: false,
          tenantId: existing.id,
        },
      });
      console.log(`  ✓ Created missing sessions-op operator: ${SESSIONS_OP_USERNAME}`);
    } else {
      console.log(`  ✓ Sessions-op operator "${SESSIONS_OP_USERNAME}" exists`);
    }

    await ensurePricingOffOperator(existing.id);
    await ensureFinanceOffOperator(existing.id);

    // ── DRIVER fixture (PHASE 1a Playwright proof precondition) ────────────────
    if (!DRIVER_PASSWORD) {
      console.log(DRIVER_SKIP_NOTE);
    } else {
      const { user: dr, created } = await ensureDriverUser({
        prisma,
        hash: (pw) => bcrypt.hash(pw, 10),
        tenantId: existing.id,
        username: DRIVER_USERNAME,
        email: "e2e_driver@e2e-routeflow.test",
        password: DRIVER_PASSWORD,
      });
      console.log(
        created
          ? `  ✓ Created missing driver: ${DRIVER_USERNAME}`
          : `  ✓ Driver "${DRIVER_USERNAME}" exists (password re-synced from E2E_DRIVER_PASSWORD)`,
      );
      const drRecord = await prisma.driver.findFirst({ where: { userId: dr.id } });
      if (!drRecord) {
        await prisma.driver.create({
          data: {
            tenantId: existing.id,
            userId: dr.id,
            contactName: "E2E Driver",
            phone: "(512) 555-0199",
            status: "ACTIVE",
          },
        });
        console.log("  ✓ Created missing Driver record for e2e_driver");
      } else {
        console.log("  ✓ Driver record for e2e_driver exists");
      }
    }

    // ── Feature addons (developer_mode + recurring_routes + order_delivery) ─────
    await ensureAddon(existing.id, DEVELOPER_MODE_ADDON);
    await ensureAddon(existing.id, RECURRING_ROUTES_ADDON);
    await ensureAddon(existing.id, ORDER_DELIVERY_ADDON);
    console.log(`  ✓ Developer mode, recurring routes, and order delivery addons active`);

    // ── Licensed tracked category (REG-B91 precondition) ───────────────────────
    await ensureLicensedTrackedCategory(existing.id);
    console.log(`  ✓ Licensed tracked category "${LICENSED_TRACKED_CATEGORY_NAME}" active`);

    // ── Commerce fixtures (B566) ─────────────────────────────────────────────────
    await ensureCommerceFixtures(existing.id);
    await ensureBuyerFixtureIfLocal(existing.id);

    // ── units_v1 grant + Piece/Case fixture (#2195) ──────────────────────────────
    await ensureUnitsFixtureIfLocal(existing.id);
    await ensureLandedCostAddonIfLocal(existing.id);
    await ensureBetaStateFixtures2IfLocal(existing.id);
    await ensureEstimateFixtureIfLocal(existing.id);
    await ensureBackorderFixtureIfLocal(existing.id);
    await ensureCarrierTenantIfLocal();
    await ensureInvoiceLedTenantIfLocal();

    // ── Sweep stale parked drafts left by the web e2e suite ─────────────────────
    // 08-create-order-escape's ESC tests auto-park REAL drafts ("Order, <name>",
    // device "Desktop web") on this tenant; the spec now deletes its own, but runs
    // before that fix accumulated two rows per run. No seed creates SaleDrafts
    // (the draft-resume specs mock the endpoints), so every Desktop-web ORDER
    // draft owned by the e2e operator is residue — safe to delete.
    const operator =
      op ??
      (await prisma.user.findFirst({
        where: { tenantId: existing.id, username: OPERATOR_USERNAME },
      }));
    if (operator) {
      const sweep = await prisma.saleDraft.deleteMany({
        where: {
          tenantId: existing.id,
          userId: operator.id,
          kind: "ORDER",
          device: "Desktop web",
          title: { startsWith: "Order" },
        },
      });
      console.log(
        sweep.count > 0
          ? `  ✓ Swept ${sweep.count} stale parked draft(s) from the operator's dock`
          : "  ✓ No stale parked drafts to sweep",
      );
    }

    console.log("\n✅ E2E tenant ready.\n");
    return;
  }

  // ── Create tenant ────────────────────────────────────────────────────────────
  console.log(`Creating tenant "${TENANT_SLUG}"...`);

  const opHash = await bcrypt.hash(OPERATOR_PASSWORD, 10);
  const cuHash = await bcrypt.hash(CUSTOMER_PASSWORD, 10);

  const tenant = await prisma.tenant.create({
    data: {
      slug: TENANT_SLUG,
      name: "E2E Test RouteFlow",
      status: "ACTIVE",
      plan: "PROFESSIONAL",
    },
  });
  console.log(`  ✓ Tenant created (id: ${tenant.id})`);

  // Tenant config is required by some middleware
  await prisma.tenantConfig.create({
    data: {
      tenantId: tenant.id,
      businessName: "E2E Test RouteFlow",
      timezone: "America/New_York",
    },
  });

  // ── Operator user ────────────────────────────────────────────────────────────
  await prisma.user.create({
    data: {
      email: "admin@e2e-routeflow.test",
      username: OPERATOR_USERNAME,
      password: opHash,
      role: "OPERATOR",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId: tenant.id,
    },
  });
  console.log(`  ✓ Operator created: ${OPERATOR_USERNAME} / ${OPERATOR_PASSWORD}`);

  // ── Customer user ────────────────────────────────────────────────────────────
  const customerLogin = await prisma.user.create({
    data: {
      email: "harbor_cafe@e2e-routeflow.test",
      username: CUSTOMER_USERNAME,
      password: cuHash,
      role: "CUSTOMER",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId: tenant.id,
    },
  });
  // B917: link the customer login to a Customer record (idempotent).
  await ensureCustomerRecordFor(tenant.id, customerLogin.id);
  console.log(`  ✓ Customer created: ${CUSTOMER_USERNAME} / ${CUSTOMER_PASSWORD}`);

  // ── Tenant admin user (B138 e2e precondition) ────────────────────────────────
  await prisma.user.create({
    data: {
      email: "e2e_admin@e2e-routeflow.test",
      username: TENANT_ADMIN_USERNAME,
      password: await bcrypt.hash(TENANT_ADMIN_PASSWORD, 10),
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId: tenant.id,
    },
  });
  console.log(`  ✓ Tenant admin created: ${TENANT_ADMIN_USERNAME} / ${TENANT_ADMIN_PASSWORD}`);

  // ── Sessions operator (F14 spec 32 precondition, L-050) ─────────────────────
  await prisma.user.create({
    data: {
      email: "e2e_sessions_op@e2e-routeflow.test",
      username: SESSIONS_OP_USERNAME,
      password: await bcrypt.hash(SESSIONS_OP_PASSWORD, 10),
      role: "OPERATOR",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId: tenant.id,
    },
  });
  console.log(
    `  ✓ Sessions-op operator created: ${SESSIONS_OP_USERNAME} / ${SESSIONS_OP_PASSWORD}`,
  );

  await ensurePricingOffOperator(tenant.id);
  await ensureFinanceOffOperator(tenant.id);

  // ── DRIVER fixture (PHASE 1a Playwright proof precondition) ─────────────────
  if (!DRIVER_PASSWORD) {
    console.log(DRIVER_SKIP_NOTE);
  } else {
    const driverUser = await prisma.user.create({
      data: {
        email: "e2e_driver@e2e-routeflow.test",
        username: DRIVER_USERNAME,
        password: await bcrypt.hash(DRIVER_PASSWORD, 10),
        role: "DRIVER",
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId: tenant.id,
      },
    });
    await prisma.driver.create({
      data: {
        tenantId: tenant.id,
        userId: driverUser.id,
        contactName: "E2E Driver",
        phone: "(512) 555-0199",
        status: "ACTIVE",
      },
    });
    console.log(`  ✓ Driver created: ${DRIVER_USERNAME}`);
  }

  // ── Feature addons (developer_mode + recurring_routes + order_delivery) ───────
  await ensureAddon(tenant.id, DEVELOPER_MODE_ADDON);
  await ensureAddon(tenant.id, RECURRING_ROUTES_ADDON);
  await ensureAddon(tenant.id, ORDER_DELIVERY_ADDON);
  console.log(`  ✓ Developer mode, recurring routes, and order delivery addons active`);

  // ── Licensed tracked category (REG-B91 precondition) ──────────────────────────
  await ensureLicensedTrackedCategory(tenant.id);
  console.log(`  ✓ Licensed tracked category "${LICENSED_TRACKED_CATEGORY_NAME}" created`);

  // ── Commerce fixtures (B566) ─────────────────────────────────────────────────
  await ensureCommerceFixtures(tenant.id);
  await ensureBuyerFixtureIfLocal(tenant.id);

  // ── units_v1 grant + Piece/Case fixture (#2195) ────────────────────────────────
  await ensureUnitsFixtureIfLocal(tenant.id);
  await ensureLandedCostAddonIfLocal(tenant.id);
  await ensureBetaStateFixtures2IfLocal(tenant.id);
  await ensureEstimateFixtureIfLocal(tenant.id);
  await ensureBackorderFixtureIfLocal(tenant.id);
  await ensureCarrierTenantIfLocal();
  await ensureInvoiceLedTenantIfLocal();

  console.log("\n✅ E2E seed complete.\n");
}

/**
 * Idempotent seed for `qa-lite` — a standing LITE-plan tenant (B449 fix-round
 * finding 3). Writes `TenantSubscription.planKey = "LITE"` pinned to the
 * currently PUBLISHED plan catalog version, the same shape
 * `PlatformAdminService.updatePlan`/`activateManualSubscription` produce for a
 * real invite+activate, so `EntitlementsService.resolve()` sees exactly what a
 * real LITE tenant would — no flags granted, `flag.recurring_invoices` /
 * `flag.estimates` / etc. all 403.
 */
async function seedQaLiteTenant() {
  const version = await prisma.planVersion.findFirst({
    where: { status: "PUBLISHED" },
    orderBy: { version: "desc" },
  });
  if (!version) {
    // Fix-round finding 3: no published catalog is a real, non-fatal state on a
    // fresh/partially-seeded DB (e.g. a compose stack before local:seed's genesis
    // catalog-publish step has run) — e2e-routeflow above already seeded fine
    // without needing one. Skip ONLY this tenant, log why, and let the run
    // otherwise succeed; 48-lite-locked-route-ux.spec.ts fails loudly on its own
    // if qa-lite genuinely doesn't exist when it runs.
    console.log(
      "⚠ qa-lite seed skipped — no PUBLISHED plan catalog version exists yet. Run " +
        "`npm run db:publish:catalog:v12` (or whichever is current) and re-seed to provision it.\n",
    );
    return;
  }

  const existing = await prisma.tenant.findUnique({ where: { slug: LITE_TENANT_SLUG } });
  if (existing) {
    console.log(`✓ Tenant "${LITE_TENANT_SLUG}" already exists (id: ${existing.id})`);
    const op = await prisma.user.findFirst({
      where: { tenantId: existing.id, username: OPERATOR_USERNAME },
    });
    if (!op) {
      await prisma.user.create({
        data: {
          email: "admin@qa-lite.test",
          username: OPERATOR_USERNAME,
          password: await bcrypt.hash(OPERATOR_PASSWORD, 10),
          role: "OPERATOR",
          status: "ACTIVE",
          forcePasswordChange: false,
          tenantId: existing.id,
        },
      });
      console.log(`  ✓ Created missing operator: ${OPERATOR_USERNAME}`);
    }
    await prisma.tenantSubscription.upsert({
      where: { tenantId: existing.id },
      create: {
        tenantId: existing.id,
        currentPlan: "LITE",
        planKey: "LITE",
        planVersionId: version.id,
        cycle: "MONTHLY",
      },
      update: { currentPlan: "LITE", planKey: "LITE", planVersionId: version.id },
    });
    console.log(`  ✓ TenantSubscription pinned to LITE @ catalog v${version.version}`);
    console.log("✅ qa-lite tenant ready.\n");
    return;
  }

  console.log(`Creating tenant "${LITE_TENANT_SLUG}"...`);
  const tenant = await prisma.tenant.create({
    data: {
      slug: LITE_TENANT_SLUG,
      name: "QA Lite Plan",
      status: "ACTIVE",
      plan: "LITE",
    },
  });
  await prisma.tenantConfig.create({
    data: { tenantId: tenant.id, businessName: "QA Lite Plan", timezone: "America/New_York" },
  });
  await prisma.user.create({
    data: {
      email: "admin@qa-lite.test",
      username: OPERATOR_USERNAME,
      password: await bcrypt.hash(OPERATOR_PASSWORD, 10),
      role: "OPERATOR",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId: tenant.id,
    },
  });
  await prisma.tenantSubscription.create({
    data: {
      tenantId: tenant.id,
      currentPlan: "LITE",
      planKey: "LITE",
      planVersionId: version.id,
      cycle: "MONTHLY",
    },
  });
  console.log(
    `  ✓ Tenant created (id: ${tenant.id}), pinned to LITE @ catalog v${version.version}`,
  );
  console.log("✅ qa-lite seed complete.\n");
}

/**
 * W-1816: idempotent seed for `e2e-pastdue`, a manual-invoice business that is past due, so a beta row can capture
 * the W-1812 payment-due banner. The banner reads (apps/web/lib/subscription-banner-state.ts):
 *   ownsBillingBanner: view.pastDueInvoiceId set (:258); subscriptionBannerState: owedNow (:365-366) -> kind "overdue"
 *   (:396-410, pause not enforced) -> paymentDueSlot "failed-renewal" (:53-63) -> PaymentDueBanner.
 * The view's pastDueSince / pastDueInvoiceId come straight off TenantSubscription (subscription.service.ts:271-272).
 * No Stripe ids and externalPayment true: every dunning / auto-lock query needs stripeSubId (auto-lock-candidates.ts),
 * so no job ever acts on this row. Sign-in: the same tenant-admin login as e2e-routeflow (e2e_admin), an admin so the
 * pay control renders. Re-running moves pastDueSince back to "3 days ago" again.
 */
async function seedPastDueTenant() {
  const version = await prisma.planVersion.findFirst({
    where: { status: "PUBLISHED" },
    orderBy: { version: "desc" },
  });
  // no published catalog (a bare DB): the subscription row is still seeded, just unpinned (local:seed publishes one)
  const DAY = 86_400_000;
  const now = Date.now();
  const since = new Date(now - PASTDUE_DAYS_BACK * DAY);
  let tenant = await prisma.tenant.findUnique({ where: { slug: PASTDUE_TENANT_SLUG } });
  if (!tenant) {
    console.log(`Creating tenant "${PASTDUE_TENANT_SLUG}"...`);
    tenant = await prisma.tenant.create({
      data: {
        slug: PASTDUE_TENANT_SLUG,
        name: "E2E Past Due",
        status: "ACTIVE",
        plan: "LITE",
        class: PASTDUE_TENANT_CLASS,
      },
    });
  } else {
    console.log(`✓ Tenant "${PASTDUE_TENANT_SLUG}" already exists (id: ${tenant.id})`);
    // a row made before the class was set defaults to PRODUCTION: correct it, so no production-class
    // reminder / notice cron ever picks this tenant up (and the catch-up payment-due read stays off: it needs PRODUCTION)
    if (tenant.class !== PASTDUE_TENANT_CLASS) {
      tenant = await prisma.tenant.update({
        where: { id: tenant.id },
        data: { class: PASTDUE_TENANT_CLASS },
      });
    }
  }
  const tenantId = tenant.id;
  await prisma.tenantConfig.upsert({
    where: { tenantId },
    create: { tenantId, businessName: "E2E Past Due", timezone: "America/New_York" },
    update: {},
  });
  const admin = await prisma.user.findFirst({
    where: { tenantId, username: TENANT_ADMIN_USERNAME },
  });
  if (!admin) {
    await prisma.user.create({
      data: {
        email: "e2e_admin@e2e-pastdue.test",
        username: TENANT_ADMIN_USERNAME,
        password: await bcrypt.hash(TENANT_ADMIN_PASSWORD, 10),
        role: "TENANT_ADMIN",
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
      },
    });
  }
  // the open manual (RouteFlow) invoice the banner's Pay control is about; found by its fixed number
  const owner = await prisma.rfInvoice.findUnique({
    where: { number: PASTDUE_INVOICE_NUMBER },
    select: { tenantId: true },
  });
  if (owner && owner.tenantId !== tenantId) {
    throw new Error(`${PASTDUE_INVOICE_NUMBER} belongs to another tenant; refusing to touch it`);
  }
  const pastDueAmount = roundMoney(PASTDUE_AMOUNT_CENTS / 100);
  const pastDueLines = [
    {
      kind: "PLAN",
      code: "LITE",
      label: "E2E Past Due plan",
      quantity: 1,
      unitAmount: pastDueAmount,
      amount: pastDueAmount,
    },
  ];
  const invoice = await prisma.rfInvoice.upsert({
    where: { number: PASTDUE_INVOICE_NUMBER, tenantId },
    create: {
      tenantId,
      number: PASTDUE_INVOICE_NUMBER,
      amount: pastDueAmount,
      status: "OPEN",
      cycle: "MONTHLY",
      issuedAt: since,
      dueDate: since,
      periodStart: since,
      periodEnd: new Date(since.getTime() + 30 * DAY),
      periodKey: since.toISOString(),
      lines: pastDueLines,
    },
    // a reseed also puts the figures back (a row seeded before the numbers were rounded held strings)
    update: {
      status: "OPEN",
      paidAt: null,
      voidedAt: null,
      amount: pastDueAmount,
      lines: pastDueLines,
    },
  });
  const sub = {
    currentPlan: "LITE",
    planKey: "LITE",
    planVersionId: version?.id ?? null,
    cycle: "MONTHLY",
    externalPayment: true,
    externalPaymentMethod: "OTHER",
    stripeCustomerId: null,
    stripeSubId: null,
    pastDueSince: since,
    pastDueInvoiceId: invoice.id,
    pausedAt: null,
  };
  await prisma.tenantSubscription.upsert({
    where: { tenantId },
    create: { tenantId, ...sub },
    update: sub,
  });
  console.log(
    `  ✓ ${PASTDUE_TENANT_SLUG}: manual subscription past due ${PASTDUE_DAYS_BACK} days, open ${PASTDUE_INVOICE_NUMBER}`,
  );
  console.log("✅ e2e-pastdue seed complete.\n");
}

bootstrap()
  .then(main)
  .then(seedQaLiteTenant)
  .then(seedPastDueTenant)
  .catch((e) => {
    // Print the WHOLE error: Prisma wraps connection failures in an
    // "Invalid invocation" whose .message can be empty, hiding the cause.
    console.error("\n❌ E2E seed failed:", e);
    process.exit(1);
  })
  .finally(async () => {
    if (prisma) await prisma.$disconnect();
    if (pool) await pool.end();
  });
