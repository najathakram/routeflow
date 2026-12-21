/**
 * DB-lane spec (W-2423): the one discounted sale in `apps/api/scripts/e2e-seed.js`, local database only.
 * E2E-FIX-DISCOUNT is a product of its own; E2E-FIX-ORD-DISCOUNT is one DELIVERED order for it and E2E-FIX-INV-DISCOUNT its
 * issued invoice. The line is the shape the app writes for a customer price level below list (SPECIAL: the price-level price as
 * `unitPrice`, the list price as `originalPrice`), so the product sales card's Discounts column has something to show.
 * Runs the REAL seed script against the local compose Postgres. Collected only by jest.db.config.js (`.db.spec.ts$`); the Mac
 * lead runs it. Every lookup throws when the row is missing.
 */
import { spawnSync } from "child_process";
import path from "path";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { computeLineSubtotal, roundMoney, showOriginalPrice } from "@routeflow/pricing";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

const API_DIR = path.resolve(__dirname, "../..");
const SEED = path.resolve(API_DIR, "scripts/e2e-seed.js");
const DAY = 86_400_000;

function runSeed(dbUrl: string): void {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: dbUrl };
  for (const key of Object.keys(env)) {
    if (key.startsWith("RAILWAY_") || key.startsWith("POSTGRES_")) delete env[key];
  }
  const res = spawnSync(process.execPath, [SEED], {
    cwd: API_DIR,
    env,
    encoding: "utf8",
    timeout: 180_000,
  });
  if (res.status !== 0)
    throw new Error(`e2e-seed.js exited ${res.status}\n${res.stdout}\n${res.stderr}`);
}

// showOriginalPrice reads plain numbers; the stored line holds Decimals.
const shown = (line: { unitPrice: unknown; originalPrice: unknown; priceType: string }) =>
  showOriginalPrice(
    {
      unitPrice: Number(line.unitPrice),
      originalPrice: line.originalPrice == null ? null : Number(line.originalPrice),
      priceType: line.priceType,
    },
    false,
  );

const utcMidnight = () =>
  new Date(Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`));

// The sales card opens on the 1st of the month 11 months back, through today (resolveInsightRange).
const windowStart = () => {
  const t = utcMidnight();
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - 11, 1));
};

describeDb("e2e-seed.js W-2423 discounted sale - real Postgres", () => {
  let prisma: PrismaClient;
  let pool: Pool;
  let dbUrl: string;
  let tenantId: string;

  beforeAll(async () => {
    dbUrl = requireLocalDatabaseUrl();
    pool = new Pool({ connectionString: dbUrl });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    runSeed(dbUrl);
    runSeed(dbUrl);
    tenantId = (await prisma.tenant.findUniqueOrThrow({ where: { slug: "e2e-routeflow" } })).id;
  }, 600_000);
  afterAll(async () => {
    await prisma.$disconnect();
    await pool.end();
  });

  const sale = async () => {
    const product = await prisma.product.findUniqueOrThrow({
      where: { tenantId_sku: { tenantId, sku: "E2E-FIX-DISCOUNT" } },
    });
    const order = await prisma.order.findFirstOrThrow({
      where: { tenantId, orderNumber: "E2E-FIX-ORD-DISCOUNT" },
      include: { lineItems: true },
    });
    const invoice = await prisma.invoice.findFirstOrThrow({
      where: { tenantId, invoiceNumber: "E2E-FIX-INV-DISCOUNT" },
      include: { items: true },
    });
    return { product, order, invoice };
  };

  it("stores the price-level line: SPECIAL, charged below list, list kept as the original price", async () => {
    const { product, order, invoice } = await sale();
    // The product's own price ladder: list 10.00, price level 2 at 8.00.
    expect(Number(product.pricePerUnit)).toBe(10);
    expect(Number(product.priceTier2)).toBe(8);
    expect(order.status).toBe("DELIVERED");
    expect(invoice.status).toBe("SENT");
    expect(invoice.orderId).toBe(order.id);
    expect(order.lineItems).toHaveLength(1);
    expect(invoice.items).toHaveLength(1);

    const expected = roundMoney(computeLineSubtotal({ unitPrice: 8, qty: 2 }));
    expect(expected).toBe(16);
    for (const line of [order.lineItems[0], invoice.items[0]]) {
      expect(line.productId).toBe(product.id);
      expect(Number(line.qty)).toBe(2);
      expect(Number(line.unitPrice)).toBe(8);
      expect(Number(line.originalPrice)).toBe(10);
      expect(line.priceType).toBe("SPECIAL");
      expect(Number(line.subtotal)).toBe(expected);
    }
    expect(Number(order.subtotal)).toBe(expected);
    expect(Number(order.total)).toBe(expected);
    expect(Number(invoice.subtotal)).toBe(expected);
    expect(Number(invoice.total)).toBe(expected);
    // The line carries its saving in the price pair, not in a typed discount.
    expect(Number(invoice.items[0].discount)).toBe(0);
    // The receipt rule shows the struck-through list price beside the charged one.
    expect(shown(invoice.items[0])).toBe(true);
  });

  it("the sale date is inside the sales card's default window and the product has exactly one sale", async () => {
    const { product, invoice } = await sale();
    expect(invoice.issueDate.getTime()).toBeGreaterThanOrEqual(windowStart().getTime());
    expect(invoice.issueDate.getTime()).toBeLessThanOrEqual(utcMidnight().getTime());
    const lines = await prisma.invoiceItem.count({ where: { tenantId, productId: product.id } });
    expect(lines).toBe(1);
  });

  it("a second run adds no rows", async () => {
    const counts = async () => ({
      products: await prisma.product.count({ where: { tenantId, sku: "E2E-FIX-DISCOUNT" } }),
      orders: await prisma.order.count({
        where: { tenantId, orderNumber: "E2E-FIX-ORD-DISCOUNT" },
      }),
      invoices: await prisma.invoice.count({
        where: { tenantId, invoiceNumber: "E2E-FIX-INV-DISCOUNT" },
      }),
    });
    const before = await counts();
    runSeed(dbUrl);
    expect(await counts()).toEqual(before);
    expect(before).toEqual({ products: 1, orders: 1, invoices: 1 });
  }, 300_000);

  it("a reseed puts back a line that was changed, and brings an old sale date back into the window", async () => {
    const { order, invoice } = await sale();
    await prisma.$transaction([
      prisma.orderItem.update({
        where: { id: order.lineItems[0].id },
        data: {
          qty: 3,
          unitPrice: "10.00",
          originalPrice: null,
          priceType: "STANDARD",
          subtotal: "30.00",
        },
      }),
      prisma.invoiceItem.update({
        where: { id: invoice.items[0].id },
        data: {
          qty: 3,
          unitPrice: "10.00",
          originalPrice: null,
          priceType: "STANDARD",
          subtotal: "30.00",
          discount: "1.00",
        },
      }),
      prisma.invoice.update({
        where: { id: invoice.id },
        data: { issueDate: new Date(Date.now() - 800 * DAY), subtotal: "30.00", total: "30.00" },
      }),
      prisma.order.update({
        where: { id: order.id },
        data: { subtotal: "30.00", total: "30.00" },
      }),
    ]);
    runSeed(dbUrl);
    const again = await sale();
    for (const line of [again.order.lineItems[0], again.invoice.items[0]]) {
      expect(Number(line.qty)).toBe(2);
      expect(Number(line.unitPrice)).toBe(8);
      expect(Number(line.originalPrice)).toBe(10);
      expect(line.priceType).toBe("SPECIAL");
      expect(Number(line.subtotal)).toBe(16);
    }
    expect(Number(again.invoice.items[0].discount)).toBe(0);
    expect(Number(again.invoice.total)).toBe(16);
    expect(Number(again.order.total)).toBe(16);
    expect(again.invoice.issueDate.getTime()).toBeGreaterThanOrEqual(windowStart().getTime());
    expect(shown(again.invoice.items[0])).toBe(true);
  }, 300_000);
});
