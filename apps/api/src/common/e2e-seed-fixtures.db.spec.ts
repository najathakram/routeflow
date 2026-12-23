/**
 * DB-lane spec for the commerce fixtures in `apps/api/scripts/e2e-seed.js` (B566).
 *
 * The web e2e suite reads customers and products off a FRESH database: 06 CP-09 (priced product
 * rows), 08 ESC-01/ESC-02 (first customer in the builder's picker), 13 BOXED-01 (a boxed product
 * discovered by the product search), 06 CP-01 (an invoice row), 21 REG-B130 (customers list) and REG-B154 (>= 3 selectable
 * products). Before B566 the seed created users and addons but no customers/products, so those
 * six specs failed on a clean reset and only passed later as a side effect of other specs.
 *
 * This runs the REAL seed script (twice) against the local compose Postgres and asserts the
 * rows those specs need exist and that a re-run is idempotent (no duplicates). The tenant is the
 * standing approved test tenant `e2e-routeflow` — `assertTestTenant` inside the script guards it.
 *
 * The seed is `apps/api/scripts/e2e-seed.js`; to seed a local compose stack by hand run
 * `node scripts/local-env.mjs --db -- "node apps/api/scripts/e2e-seed.js"` (NOT `npm run local:seed`,
 * which runs prisma/seed.ts and never touches these fixtures).
 *
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`), run via `npm run local:test:db`.
 * `requireLocalDatabaseUrl()` refuses any non-local host.
 */
import { spawnSync } from "child_process";
import * as bcrypt from "bcrypt";
import path from "path";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const API_DIR = path.resolve(__dirname, "../..");
const SEED = path.resolve(API_DIR, "scripts/e2e-seed.js");
const TENANT_SLUG = "e2e-routeflow";

function runSeed(dbUrl: string): void {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("RAILWAY_") || key.startsWith("POSTGRES_")) delete env[key];
  }
  env.DATABASE_URL = dbUrl;
  const res = spawnSync(process.execPath, [SEED], {
    cwd: API_DIR,
    env,
    encoding: "utf8",
    timeout: 120_000,
  });
  // The script's own exit status is the contract: 0 = seeded, 1 = "❌ E2E seed failed".
  // (Jest's expect() takes ONE argument — no custom-message form — so throw with the output.)
  if (res.status !== 0) {
    throw new Error(`e2e-seed.js exited ${res.status}\n${res.stdout}\n${res.stderr}`);
  }
}

describeDb("e2e-seed.js commerce fixtures (B566) — real Postgres", () => {
  let prisma: PrismaClient;
  let pool: Pool;
  let dbUrl: string;

  const counts = async () => {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    const [customers, products, boxed, invoices, orders] = await Promise.all([
      prisma.customer.count({
        where: {
          tenantId: tenant.id,
          deletedAt: null,
          user: { username: { startsWith: "e2e_fixture_cust_" } },
        },
      }),
      prisma.product.count({
        where: { tenantId: tenant.id, isActive: true, sku: { startsWith: "E2E-FIX-" } },
      }),
      prisma.product.findFirst({ where: { tenantId: tenant.id, sku: "E2E-FIX-BOX" } }),
      prisma.invoice.count({
        where: { tenantId: tenant.id, invoiceNumber: "E2E-FIX-INV-001", status: "SENT" },
      }),
      // 06 CP-02/CP-06 + 21 REG-B24 need an ORDER with an active line on a catalog product.
      prisma.order.count({
        where: {
          tenantId: tenant.id,
          idempotencyKey: "e2e-fixture-order",
          status: "PENDING",
          lineItems: { some: { status: "PENDING", productId: { not: null } } },
        },
      }),
    ]);
    return { customers, products, boxed, invoices, orders };
  };

  beforeAll(() => {
    dbUrl = requireLocalDatabaseUrl();
    pool = new Pool({ connectionString: dbUrl });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pool.end();
  });

  it("seeds >= 3 customers, >= 3 products and one boxed product, and a re-run adds nothing", async () => {
    runSeed(dbUrl);
    const first = await counts();

    expect(first.customers).toBeGreaterThanOrEqual(3);
    expect(first.products).toBeGreaterThanOrEqual(3);
    // 13 BOXED-01 discovers the boxed line by search ("case") and reads pack size off the row.
    expect(first.boxed).not.toBeNull();
    expect(first.boxed?.unitsPerBox).toBe(12);
    expect(first.boxed?.name.toLowerCase()).toContain("case");
    expect(Number(first.boxed?.pricePerUnit)).toBeGreaterThan(0);

    // 06 CP-01 scans real invoice amount cells only when the tenant has an invoice.
    expect(first.invoices).toBe(1);
    expect(first.orders).toBe(1);

    runSeed(dbUrl);
    const second = await counts();
    expect(second.invoices).toBe(1);
    expect(second.orders).toBe(1);
    expect(second.customers).toBe(first.customers);
    expect(second.products).toBe(first.products);
  }, 300_000);

  // W-1816: the beta state fixtures, each found by a fixed number and created exactly once.
  it("W-1816: seeds each beta state fixture once, linked as the app would, and a re-run adds nothing", async () => {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    const snapshot = async () => {
      const where = { tenantId: tenant.id };
      const [orders, invoices, pos, bills, payments, returns] = await Promise.all([
        prisma.order.count({
          where: {
            ...where,
            orderNumber: {
              in: ["E2E-FIX-ORD-DELIVERED", "E2E-FIX-ORD-SHIPPED", "E2E-FIX-ORD-RETURNED"],
            },
          },
        }),
        prisma.invoice.count({
          where: {
            ...where,
            invoiceNumber: {
              in: [
                "E2E-FIX-INV-PAID",
                "E2E-FIX-INV-SHIPPED",
                "E2E-FIX-INV-DELIVERED",
                "E2E-FIX-INV-RETURNED",
              ],
            },
          },
        }),
        prisma.purchaseOrder.count({ where: { ...where, poNumber: "E2E-FIX-PO-BILLED" } }),
        prisma.vendorBill.count({
          where: {
            ...where,
            billNumber: "E2E-FIX-BILL-001",
            purchaseOrder: { poNumber: "E2E-FIX-PO-BILLED" },
          },
        }),
        prisma.invoicePayment.count({ where: { paymentNumber: "E2E-FIX-PAY-001" } }),
        prisma.return.count({ where: { ...where, returnNumber: "E2E-FIX-RET-001" } }),
      ]);
      const returnsCustomers = await prisma.customer.count({
        where: { ...where, user: { username: "e2e_fixture_returns" } },
      });
      return { orders, invoices, pos, bills, payments, returns, returnsCustomers };
    };
    runSeed(dbUrl);
    expect(await snapshot()).toEqual({
      orders: 3,
      invoices: 4,
      pos: 1,
      bills: 1,
      payments: 1,
      returns: 1,
      returnsCustomers: 1,
    });
    runSeed(dbUrl);
    expect(await snapshot()).toEqual({
      orders: 3,
      invoices: 4,
      pos: 1,
      bills: 1,
      payments: 1,
      returns: 1,
      returnsCustomers: 1,
    });

    // The return, its order and its invoice sit on the returns customer, so no shared fixture customer moves.
    const owner = await prisma.customer.findFirstOrThrow({
      where: { tenantId: tenant.id, user: { username: "e2e_fixture_returns" } },
    });
    const owned = await Promise.all([
      prisma.return.findFirstOrThrow({
        where: { tenantId: tenant.id, returnNumber: "E2E-FIX-RET-001" },
      }),
      prisma.order.findFirstOrThrow({
        where: { tenantId: tenant.id, orderNumber: "E2E-FIX-ORD-RETURNED" },
      }),
      prisma.invoice.findFirstOrThrow({
        where: { tenantId: tenant.id, invoiceNumber: "E2E-FIX-INV-RETURNED" },
      }),
    ]);
    expect(owned.map((r) => r.customerId)).toEqual([owner.id, owner.id, owner.id]);
    const shared = await prisma.customer.findMany({
      where: { tenantId: tenant.id, user: { username: { startsWith: "e2e_fixture_cust_" } } },
      select: { id: true },
    });
    expect(shared.length).toBeGreaterThan(0);
    for (const c of shared) expect(owned.map((r) => r.customerId)).not.toContain(c.id);
  }, 300_000);

  // W-2525: the estimate email dialog's beta row. Create-only: one DRAFT estimate with two lines, on its own customer.
  it("W-2525: seeds E2E-FIX-EST-DRAFT once (DRAFT, two lines), and a re-run adds or changes nothing", async () => {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    const snapshot = async () => {
      const where = { tenantId: tenant.id };
      const [estimates, customers, all] = await Promise.all([
        prisma.estimate.findMany({
          where: { ...where, estimateNumber: "E2E-FIX-EST-DRAFT" },
          include: { items: { orderBy: { createdAt: "asc" } }, customer: true },
        }),
        prisma.customer.count({ where: { ...where, businessName: "E2E Estimate Customer" } }),
        prisma.estimate.count({ where }),
      ]);
      return { estimates, customers, all };
    };
    runSeed(dbUrl);
    const first = await snapshot();
    expect([first.estimates.length, first.customers]).toEqual([1, 1]);
    expect(first.estimates[0].status).toBe("DRAFT");
    expect(first.estimates[0].items).toHaveLength(2);
    expect(first.estimates[0].customer.email).toBe("estimate.customer@example.com");
    expect(Number(first.estimates[0].total)).toBe(16.25);
    runSeed(dbUrl);
    const second = await snapshot();
    expect([second.estimates.length, second.customers, second.all]).toEqual([1, 1, first.all]);
    expect(second.estimates[0].id).toBe(first.estimates[0].id);
    expect(second.estimates[0].items.map((i) => i.id)).toEqual(
      first.estimates[0].items.map((i) => i.id),
    );
  }, 300_000);

  // W-2476: the Backorder report's beta row. Create-only: one product, one order, one backordered boxed line.
  it("W-2476: seeds E2E-FIX-BACKORDER once (one boxed backordered line), and a re-run adds nothing", async () => {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    const snapshot = async () => {
      const where = { tenantId: tenant.id };
      const [products, orders, lines] = await Promise.all([
        prisma.product.count({ where: { ...where, sku: "E2E-FIX-BACKORDER" } }),
        prisma.order.count({ where: { ...where, orderNumber: "E2E-FIX-ORD-BACKORDER" } }),
        prisma.orderItem.findMany({
          where: { ...where, order: { orderNumber: "E2E-FIX-ORD-BACKORDER" } },
        }),
      ]);
      return { products, orders, lines };
    };
    runSeed(dbUrl);
    const first = await snapshot();
    expect([first.products, first.orders, first.lines.length]).toEqual([1, 1, 1]);
    expect(first.lines[0]).toMatchObject({ boxes: 3, pieces: 5 });
    expect(Number(first.lines[0].qty)).toBe(77);
    expect(Number(first.lines[0].backorderedPieces)).toBe(12);
    runSeed(dbUrl);
    const second = await snapshot();
    expect([second.products, second.orders, second.lines.length]).toEqual([1, 1, 1]);
    expect(second.lines[0].id).toBe(first.lines[0].id);
  }, 300_000);

  // W-2473: the reorder-point product for the Forecasting tab's Create PO, created once and left alone by a reseed.
  it("W-2473: seeds E2E-FIX-REORDER once, boxed x12 and under its reorder point, and a re-run adds or changes nothing", async () => {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    const read = () =>
      prisma.product.findMany({
        where: { tenantId: tenant.id, sku: "E2E-FIX-REORDER" },
        include: { stockMovements: true },
      });
    runSeed(dbUrl);
    const first = await read();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      isActive: true,
      unitsPerBox: 12,
      reorderPoint: 48,
      reorderQty: 36,
    });
    expect(Number(first[0].currentStock)).toBe(10);
    expect(Number(first[0].currentStock)).toBeLessThan(first[0].reorderPoint!);
    expect(first[0].stockMovements).toHaveLength(1);
    runSeed(dbUrl);
    const second = await read();
    expect(second).toHaveLength(1);
    expect(second[0].id).toBe(first[0].id);
    expect(second[0].updatedAt).toEqual(first[0].updatedAt);
    expect(second[0].stockMovements).toHaveLength(1);
  }, 300_000);

  // W-1503: a partly-paid invoice, so a beta can reach "Void payment" (the PAID fixture hides it).
  it("W-1503: seeds E2E-FIX-INV-PARTIAL as PARTIAL with one cash payment below the total, and a re-run adds none", async () => {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    const load = () =>
      prisma.invoice.findMany({
        where: { tenantId: tenant.id, invoiceNumber: "E2E-FIX-INV-PARTIAL" },
        include: { payments: true },
      });
    runSeed(dbUrl);
    runSeed(dbUrl);
    const rows = await load();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("PARTIAL");
    expect(rows[0].payments).toHaveLength(1);
    expect(rows[0].payments[0].method).toBe("CASH");
    expect(Number(rows[0].payments[0].amount)).toBeGreaterThan(0);
    expect(Number(rows[0].payments[0].amount)).toBeLessThan(Number(rows[0].total));
  }, 300_000);

  // W-1816: the past-due manual-invoice business the beta runner signs in to (the W-1812 banner needs a past-due
  // tenant). Found by fixed keys; a reseed adds nothing and moves pastDueSince back to "3 days ago".
  it("W-1816: seeds e2e-pastdue once: manual subscription past due, one open invoice it points at, one admin login", async () => {
    runSeed(dbUrl);
    const load = async () => {
      const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: "e2e-pastdue" } });
      const sub = await prisma.tenantSubscription.findUniqueOrThrow({
        where: { tenantId: tenant.id },
      });
      const invoices = await prisma.rfInvoice.findMany({ where: { tenantId: tenant.id } });
      const admins = await prisma.user.findMany({
        where: { tenantId: tenant.id, username: "e2e_admin", role: "TENANT_ADMIN" },
      });
      return { tenant, sub, invoices, admins };
    };
    const first = await load();
    expect(first.tenant.status).toBe("ACTIVE");
    // TEST class: a PRODUCTION default would let the production reminder / notice crons pick it up, and would turn
    // the failed-renewal banner into the catch-up payment-due one (payment-due.service.ts:204 needs PRODUCTION)
    expect(first.tenant.class).toBe("TEST");
    expect(first.sub).toMatchObject({
      externalPayment: true,
      stripeCustomerId: null,
      stripeSubId: null,
      pausedAt: null,
    });
    expect(first.invoices).toHaveLength(1);
    expect(first.invoices[0]).toMatchObject({ number: "RF-E2E-PASTDUE-001", status: "OPEN" });
    // the banner's trigger: the dunning marker points at the open invoice, clocked days (not weeks) back
    expect(first.sub.pastDueInvoiceId).toBe(first.invoices[0].id);
    const days = (Date.now() - (first.sub.pastDueSince as Date).getTime()) / 86_400_000;
    expect(days).toBeGreaterThan(2.9);
    expect(days).toBeLessThan(3.1);
    expect(first.admins).toHaveLength(1);

    // a row left at the old default is corrected by the next seed
    await prisma.tenant.update({ where: { id: first.tenant.id }, data: { class: "PRODUCTION" } });
    runSeed(dbUrl);
    const again = await load();
    expect(again.tenant.id).toBe(first.tenant.id);
    expect(again.tenant.class).toBe("TEST");
    // the invoice lines carry numbers, not strings
    expect(again.invoices[0].lines).toEqual([
      expect.objectContaining({ unitAmount: 149, amount: 149 }),
    ]);
    expect(again.invoices.map((i) => i.id)).toEqual(first.invoices.map((i) => i.id));
    expect(again.admins).toHaveLength(1);
    // approved test-tenant pattern only; no other tenant got the invoice
    expect(await prisma.rfInvoice.count({ where: { number: "RF-E2E-PASTDUE-001" } })).toBe(1);
  }, 300_000);

  // W-1526: 02-operator OP-09c/OP-11b look up "E2E Espresso Beans 1kg" by name on e2e-routeflow and
  // edit its tier prices; the seed never created it, so a fresh tenant failed both.
  it("W-1526: seeds the standalone 'E2E Espresso Beans 1kg' tier-editor product once, and a reseed restores its prices", async () => {
    runSeed(dbUrl);
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    const named = () =>
      prisma.product.findMany({
        where: { tenantId: tenant.id, name: "E2E Espresso Beans 1kg" },
        include: { stockMovements: true },
      });
    const first = await named();
    expect(first).toHaveLength(1);
    const [p] = first;
    expect(p).toMatchObject({ sku: "E2E-FIX-ESPRESSO", isActive: true, parentProductId: null });
    expect(Number(p.pricePerUnit)).toBe(24);
    // The opening stock is a ledger movement, like every other fixture (B562).
    expect(p.stockMovements).toHaveLength(1);
    // Never matched by 13-boxed-order-entry's "case" product search.
    expect(p.name.toLowerCase()).not.toContain("case");

    // OP-09c leaves Tier 2 at 9.75; a spec that died half way may leave anything. Reseed heals it.
    await prisma.product.update({
      where: { id: p.id },
      data: { pricePerUnit: 1, priceTier2: 9.75, isActive: false },
    });
    runSeed(dbUrl);
    const again = await named();
    expect(again).toHaveLength(1);
    expect(again[0].id).toBe(p.id);
    expect(again[0].isActive).toBe(true);
    expect(Number(again[0].pricePerUnit)).toBe(24);
    expect(Number(again[0].priceTier2)).toBe(0);
    expect(again[0].stockMovements).toHaveLength(1);

    // Additive: no other tenant gets the row.
    const elsewhere = await prisma.product.count({
      where: { sku: "E2E-FIX-ESPRESSO", tenantId: { not: tenant.id } },
    });
    expect(elsewhere).toBe(0);
  }, 300_000);

  it("B917: the harbor_cafe CUSTOMER login is linked to ONE live Customer, idempotently, and a soft-delete is repaired", async () => {
    runSeed(dbUrl);
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    const user = await prisma.user.findFirstOrThrow({
      where: { tenantId: tenant.id, username: "harbor_cafe", role: "CUSTOMER" },
    });
    const linked = await prisma.customer.findMany({ where: { userId: user.id } });
    // Without this row GET /orders answers the login 403 CUSTOMER_NOT_LINKED (the dashboard showed
    // "Could not load recent orders.").
    expect(linked).toHaveLength(1);
    expect(linked[0]).toMatchObject({ tenantId: tenant.id, deletedAt: null });

    // re-run: still exactly one, same row
    runSeed(dbUrl);
    const again = await prisma.customer.findMany({ where: { userId: user.id } });
    expect(again.map((c) => c.id)).toEqual(linked.map((c) => c.id));

    // a soft-deleted link is restored, not duplicated
    await prisma.customer.update({ where: { id: linked[0].id }, data: { deletedAt: new Date() } });
    runSeed(dbUrl);
    const repaired = await prisma.customer.findMany({ where: { userId: user.id } });
    expect(repaired).toHaveLength(1);
    expect(repaired[0].deletedAt).toBeNull();
  }, 300_000);

  it("a customer SOFT-DELETED through the API is restored on re-seed — no duplicate user/customer (B566 follow-up)", async () => {
    runSeed(dbUrl);
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    const username = "e2e_fixture_cust_1";
    const user = await prisma.user.findFirstOrThrow({
      where: { tenantId: tenant.id, username },
    });
    const customer = await prisma.customer.findFirstOrThrow({ where: { userId: user.id } });

    // Exactly what customers.service.ts's soft-delete does (REG-B159): the customer is marked
    // deleted and the User's identity is RELEASED — renamed to a tombstone.
    await prisma.customer.update({ where: { id: customer.id }, data: { deletedAt: new Date() } });
    await prisma.user.update({
      where: { id: user.id },
      data: {
        deletedAt: new Date(),
        username: `${username}~removed~${customer.id.slice(0, 8)}`,
        email: `removed+${customer.id}@placeholder.local`,
      },
    });

    runSeed(dbUrl);

    const users = await prisma.user.findMany({
      where: { tenantId: tenant.id, username: { startsWith: username } },
    });
    // The tombstone was restored, NOT duplicated. (Other leftover tombstones from an older
    // history are ignored — only NON-tombstone rows count.)
    const live = users.filter((u) => !u.username.includes("~removed~"));
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ id: user.id, username, deletedAt: null });
    expect(live[0].email).toBe(`${username}@e2e-routeflow.test`);
    const allCustomers = await prisma.customer.count({
      where: { tenantId: tenant.id, user: { username: { startsWith: "e2e_fixture_cust_" } } },
    });
    expect(allCustomers).toBe(3); // no fourth (duplicate) customer
    expect((await counts()).customers).toBe(3); // and all three are active again
  }, 300_000);

  it("seeds an approved buyer on a dedicated customer, idempotently, with no address or rule baked in", async () => {
    runSeed(dbUrl);
    runSeed(dbUrl);
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    const email = "e2e_buyer@e2e-routeflow.test";

    const accounts = await prisma.buyerAccount.findMany({ where: { email } });
    expect(accounts).toHaveLength(1); // a re-run never duplicates the buyer
    expect(accounts[0]).toMatchObject({ status: "ACTIVE", deletedAt: null });
    // A re-seed must not rotate a valid hash: a minted buyer.json depends on the password
    // still verifying after the second run.
    expect(await bcrypt.compare("BuyerPortal1!", accounts[0].passwordHash)).toBe(true);

    const links = await prisma.customerLink.findMany({
      where: { buyerAccountId: accounts[0].id },
      include: { customer: { include: { user: true } } },
    });
    expect(links).toHaveLength(1);
    // "Approved" is ACTIVE (the enum default is INVITED) on the approved test tenant.
    expect(links[0]).toMatchObject({ status: "ACTIVE", tenantId: tenant.id });
    // Dedicated customer: CustomerLink.customerId is @unique, so harbor_cafe stays free.
    expect(links[0].customer.user.username).toBe("e2e_buyer_cust");

    // Per-proof state (a billing address, a selling rule) is set and undone by the prover, so the
    // resting fixture carries no address on its customer.
    expect(await prisma.customerAddress.count({ where: { customerId: links[0].customerId } })).toBe(
      0,
    );
  }, 300_000);

  // #2195: the units e2e lane (#2233) and any unit-label screenshot need a tenant granted
  // flag.units_v1 and a product with a Piece/Case ladder. Before this, POST .../units was a 403
  // PLAN_GATE on e2e-routeflow, so those states were "not capturable".
  it("grants flag.units_v1 to e2e-routeflow ONLY, with one Piece/Case x12 product, idempotently (#2195)", async () => {
    // A stale DENY left by a spec must not survive a re-seed: the canary state is deterministic.
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    await prisma.tenantFeatureOverride.updateMany({
      where: { tenantId: tenant.id, featureKey: "flag.units_v1", revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await prisma.tenantFeatureOverride.create({
      data: {
        tenantId: tenant.id,
        featureKey: "flag.units_v1",
        effect: "DENY",
        kind: "SUPPORT",
        reason: "#2195 spec: a stale DENY the re-seed must replace",
      },
    });

    runSeed(dbUrl);
    runSeed(dbUrl);

    const active = await prisma.tenantFeatureOverride.findMany({
      where: { tenantId: tenant.id, featureKey: "flag.units_v1", revokedAt: null },
    });
    expect(active.map((r) => ({ effect: r.effect, expiresAt: r.expiresAt }))).toEqual([
      { effect: "GRANT", expiresAt: null },
    ]);

    // Never any other tenant: the seed writes units_v1 overrides for e2e-routeflow alone.
    const elsewhere = await prisma.tenantFeatureOverride.count({
      where: {
        featureKey: "flag.units_v1",
        tenantId: { not: tenant.id },
        reason: { contains: "e2e-seed" },
      },
    });
    expect(elsewhere).toBe(0);

    const products = await prisma.product.findMany({
      where: { tenantId: tenant.id, sku: "E2E-FIX-UNITS" },
      include: { units: true },
    });
    expect(products).toHaveLength(1);
    const [p] = products;
    expect(p.isActive).toBe(true);
    // Piece is the product itself (factor 1, no pack); Case is a real ProductUnit row at 12 —
    // ProductUnitsService refuses a factor-1 row when the pack is itself factor 1.
    expect(p.unitsPerBox ?? 1).toBeLessThanOrEqual(1);
    expect(p.trackedCategoryId).toBeNull();
    expect(p.units.map((u) => ({ label: u.label, factorToBase: u.factorToBase }))).toEqual([
      { label: "Case", factorToBase: 12 },
    ]);
    expect(p.units[0].tenantId).toBe(tenant.id);
    // Never matched by 13-boxed-order-entry's "case" product search.
    expect(p.name.toLowerCase()).not.toContain("case");
  }, 300_000);

  // Row 601: a price spec aborted mid-run must not leave drift for the next one. The reseed restores EVERY fixture price.
  it("a reseed puts the units fixtures' prices, msrp and tiers back after a spec moved them (601)", async () => {
    runSeed(dbUrl);
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    for (const sku of ["E2E-FIX-UNITS", "E2E-FIX-CASEDEFAULT"]) {
      const before = await prisma.product.findUniqueOrThrow({
        where: { tenantId_sku: { tenantId: tenant.id, sku } },
        include: { units: true },
      });
      await prisma.product.update({
        where: { id: before.id },
        data: { pricePerUnit: 9.99, msrp: 12.5, priceTier2: 8.88 },
      });
      await prisma.productUnit.updateMany({
        where: { productId: before.id },
        data: { price: 77.7, priceTier2: 66.6 },
      });
      runSeed(dbUrl);
      const after = await prisma.product.findUniqueOrThrow({
        where: { id: before.id },
        include: { units: true },
      });
      expect(Number(after.pricePerUnit)).toBe(Number(before.pricePerUnit));
      expect(after.msrp).toBeNull();
      expect(Number(after.priceTier2)).toBe(0);
      expect(after.units.map((u) => [u.label, Number(u.price), u.priceTier2])).toEqual(
        before.units.map((u) => [u.label, Number(u.price), null]),
      );
    }
  }, 300_000);

  it("W-2502: seeds E2E-FIX-REPEATCASE once as a 12-per-box pack with no units, and a re-run adds nothing", async () => {
    runSeed(dbUrl);
    runSeed(dbUrl);
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    const products = await prisma.product.findMany({
      where: { tenantId: tenant.id, sku: "E2E-FIX-REPEATCASE" },
      include: { units: true },
    });
    expect(products).toHaveLength(1);
    const [p] = products;
    expect(p.unitsPerBox).toBe(12);
    expect(p.units).toHaveLength(0);
    expect(p.isActive).toBe(true);
    // Never matched by 13-boxed-order-entry's "case" product search.
    expect(p.name.toLowerCase()).not.toContain("case");
    expect(p.name.toLowerCase()).not.toContain("box");
  }, 300_000);

  // W-2424: one family with one variant, so a BETA row can show "Family - Variant". The variant stores the bare label only.
  describe("W-2424 product family fixture", () => {
    const FAMILY_SKU = "E2E-FIX-FAMILY";
    const VARIANT_SKU = "E2E-FIX-FAMILY-MANGO";
    const loadFamily = async () => {
      const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
      const family = await prisma.product.findMany({
        where: { tenantId: tenant.id, sku: FAMILY_SKU },
      });
      const variant = await prisma.product.findMany({
        where: { tenantId: tenant.id, sku: VARIANT_SKU },
      });
      return { tenant, family, variant };
    };
    const lineProducts = async (tenantId: string, orderNumber: string) =>
      prisma.order.findFirstOrThrow({
        where: { tenantId, orderNumber },
        include: { lineItems: { include: { product: true } } },
      });

    it("seeds one family and one variant whose parent is the family and whose name and label are the bare Mango, and a re-run adds nothing", async () => {
      runSeed(dbUrl);
      runSeed(dbUrl);
      const { family, variant } = await loadFamily();
      expect(family).toHaveLength(1);
      expect(variant).toHaveLength(1);
      expect(family[0].name).toBe("E2E Fixture Pods");
      expect(family[0].kind).toBe("FAMILY");
      expect(family[0].parentProductId).toBeNull();
      expect(variant[0].kind).toBe("VARIANT");
      expect(variant[0].parentProductId).toBe(family[0].id);
      expect(variant[0].name).toBe("Mango");
      expect(variant[0].variantName).toBe("Mango");
      expect(Number(variant[0].pricePerUnit)).toBe(Number(family[0].pricePerUnit));
    }, 300_000);

    it("a reseed puts the variant's parent, name and label back after they drifted", async () => {
      runSeed(dbUrl);
      const before = await loadFamily();
      await prisma.product.update({
        where: { id: before.variant[0].id },
        data: { parentProductId: null, name: "E2E Fixture Pods - Mango", variantName: "Old" },
      });
      runSeed(dbUrl);
      const after = await loadFamily();
      expect(after.variant).toHaveLength(1);
      expect(after.variant[0].id).toBe(before.variant[0].id);
      expect(after.variant[0].parentProductId).toBe(before.family[0].id);
      expect(after.variant[0].name).toBe("Mango");
      expect(after.variant[0].variantName).toBe("Mango");
    }, 300_000);

    const moveLine = async (tenantId: string, orderNumber: string, sku: string) => {
      const product = await prisma.product.findUniqueOrThrow({
        where: { tenantId_sku: { tenantId, sku } },
      });
      const order = await lineProducts(tenantId, orderNumber);
      expect(order.lineItems).toHaveLength(1);
      await prisma.orderItem.update({
        where: { id: order.lineItems[0].id },
        data: { productId: product.id },
      });
      return order.lineItems[0].id;
    };

    it("DISPATCH-2 has exactly one line and it is the variant; DISPATCH-1's one line is Widget A", async () => {
      runSeed(dbUrl);
      const { tenant } = await loadFamily();
      const one = await lineProducts(tenant.id, "E2E-FIX-ORD-DISPATCH-1");
      const two = await lineProducts(tenant.id, "E2E-FIX-ORD-DISPATCH-2");
      expect(one.lineItems.map((l) => l.product?.sku)).toEqual(["E2E-FIX-001"]);
      expect(two.lineItems.map((l) => l.product?.sku)).toEqual([VARIANT_SKU]);
      expect(Number(one.total)).toBe(Number(two.total));
    }, 300_000);

    it("migration: a line left on the other product is put right on both dispatch orders, and each stays one line", async () => {
      runSeed(dbUrl);
      const { tenant } = await loadFamily();
      // a database seeded by the first W-2424 version: DISPATCH-1 = variant, DISPATCH-2 = Widget A
      const idOne = await moveLine(tenant.id, "E2E-FIX-ORD-DISPATCH-1", VARIANT_SKU);
      const idTwo = await moveLine(tenant.id, "E2E-FIX-ORD-DISPATCH-2", "E2E-FIX-001");
      runSeed(dbUrl);
      const one = await lineProducts(tenant.id, "E2E-FIX-ORD-DISPATCH-1");
      const two = await lineProducts(tenant.id, "E2E-FIX-ORD-DISPATCH-2");
      expect(one.lineItems.map((l) => [l.id, l.product?.sku])).toEqual([[idOne, "E2E-FIX-001"]]);
      expect(two.lineItems.map((l) => [l.id, l.product?.sku])).toEqual([[idTwo, VARIANT_SKU]]);
    }, 300_000);

    it("Cafe One has exactly one fixture order with quantity left to bill, and it is DISPATCH-2", async () => {
      runSeed(dbUrl);
      runSeed(dbUrl);
      const { tenant } = await loadFamily();
      const orders = await prisma.order.findMany({
        where: {
          tenantId: tenant.id,
          orderNumber: { startsWith: "E2E-FIX-ORD-" },
          customer: { businessName: "E2E Fixture Cafe One" },
        },
        include: { lineItems: true },
      });
      const unbilled = orders
        .filter((o) => o.lineItems.some((l) => Number(l.qty) > Number(l.invoicedQty)))
        .map((o) => o.orderNumber);
      expect(unbilled).toEqual(["E2E-FIX-ORD-DISPATCH-2"]);
    }, 300_000);

    it("E2E-FIX-ORD-VARIANT is DELIVERED with one variant line, and E2E-FIX-INV-VARIANT exists once", async () => {
      runSeed(dbUrl);
      runSeed(dbUrl);
      const { tenant } = await loadFamily();
      const order = await lineProducts(tenant.id, "E2E-FIX-ORD-VARIANT");
      expect(order.status).toBe("DELIVERED");
      expect(order.lineItems.map((l) => [l.product?.sku, l.status, Number(l.qty)])).toEqual([
        [VARIANT_SKU, "DELIVERED", 2],
      ]);
      const invoices = await prisma.invoice.findMany({
        where: { tenantId: tenant.id, invoiceNumber: "E2E-FIX-INV-VARIANT" },
        include: { items: true },
      });
      expect(invoices).toHaveLength(1);
      expect(invoices[0].orderId).toBe(order.id);
      expect(invoices[0].items.map((i) => i.productId)).toEqual([order.lineItems[0].productId]);
    }, 300_000);
  });

  // W-2413: the local-only landed_cost add-on on e2e-routeflow (no other tenant gets it). The bystander is made here, before
  // the first seed run, so "none" is proved on a tenant that exists; it is removed afterwards, so a second run passes too.
  it("W-2413: grants landed_cost to e2e-routeflow once on a local DB and to no other tenant", async () => {
    const bystanderSlug = assertTestTenant("qa-w2413-bystander", "e2e-seed-fixtures.db.spec.ts");
    const bystander = await prisma.tenant.upsert({
      where: { slug: bystanderSlug },
      create: { slug: bystanderSlug, name: "w2413 bystander" },
      update: {},
    });
    try {
      runSeed(dbUrl);
      runSeed(dbUrl);
      const rows = async (slug: string) => {
        const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug } });
        return prisma.tenantAddon.findMany({
          where: { tenantId: tenant.id, addonKey: "landed_cost" },
        });
      };
      const main = await rows(TENANT_SLUG);
      expect(main).toHaveLength(1);
      expect(main[0].active).toBe(true);
      expect(await rows(bystanderSlug)).toHaveLength(0);
      expect(await rows("e2e-pastdue")).toHaveLength(0);
    } finally {
      await prisma.tenantAddon.deleteMany({ where: { tenantId: bystander.id } });
      await prisma.tenant.delete({ where: { id: bystander.id } });
    }
  }, 300_000);

  // W-2413: the overdue fixture is kept at "30 days past due, no hold" on every run.
  it("W-2413: a reseed puts E2E-FIX-INV-OVERDUE back to 30 days past due and clears a snooze, touching nothing else", async () => {
    runSeed(dbUrl);
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    const find = () =>
      prisma.invoice.findMany({
        where: { tenantId: tenant.id, invoiceNumber: "E2E-FIX-INV-OVERDUE" },
        include: { payments: true },
      });
    const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
    const thirtyAgo = new Date(today.getTime() - 30 * 86_400_000);
    const [inv] = await find();
    await prisma.invoice.update({ where: { id: inv.id }, data: { dueDate: today } });
    await prisma.invoiceFollowUpState.upsert({
      where: { invoiceId: inv.id },
      create: {
        tenantId: tenant.id,
        invoiceId: inv.id,
        snoozedThrough: new Date(today.getTime() + 5 * 86_400_000),
      },
      update: { snoozedThrough: new Date(today.getTime() + 5 * 86_400_000) },
    });
    runSeed(dbUrl);
    const rows = await find();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(inv.id);
    expect(rows[0].dueDate?.getTime()).toBe(thirtyAgo.getTime());
    expect(rows[0].status).toBe("SENT");
    expect(rows[0].payments).toHaveLength(0);
    const state = await prisma.invoiceFollowUpState.findUnique({ where: { invoiceId: inv.id } });
    expect(state?.snoozedThrough ?? null).toBeNull();
    expect(
      await prisma.collectionEntry.count({
        where: { tenantId: tenant.id, invoiceId: inv.id, kind: "CONTACT" },
      }),
    ).toBe(1);
  }, 300_000);

  // W-2413: one overdue invoice that belongs to an order; the two existing fixture invoices keep a null due date.
  it("W-2413: seeds E2E-FIX-INV-ORD-OVERDUE once, SENT, on E2E-FIX-ORD-OVERDUE, 30 days past due; the older two keep no due date", async () => {
    runSeed(dbUrl);
    runSeed(dbUrl);
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: TENANT_SLUG } });
    const rows = await prisma.invoice.findMany({
      where: { tenantId: tenant.id, invoiceNumber: "E2E-FIX-INV-ORD-OVERDUE" },
      include: { order: true },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("SENT");
    expect(rows[0].order?.orderNumber).toBe("E2E-FIX-ORD-OVERDUE");
    const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
    expect(rows[0].dueDate?.getTime()).toBe(today.getTime() - 30 * 86_400_000);
    expect(
      await prisma.order.count({
        where: { tenantId: tenant.id, orderNumber: "E2E-FIX-ORD-OVERDUE" },
      }),
    ).toBe(1);
    const older = await prisma.invoice.findMany({
      where: {
        tenantId: tenant.id,
        invoiceNumber: { in: ["E2E-FIX-INV-DELIVERED", "E2E-FIX-INV-SHIPPED"] },
      },
    });
    expect(older).toHaveLength(2);
    for (const i of older) expect(i.dueDate).toBeNull();
  }, 300_000);
});
