/**
 * DB-lane spec (W-1816b): a capture that edits or extends the BETA fixture order is undone by the next seed run.
 * Runs the REAL e2e-seed.js against the local compose Postgres, drifts E2E-FIX-ORD-DELIVERED and its invoice, reseeds,
 * and asserts the seeded values are back and the added lines are gone. Tenant: e2e-routeflow (assertTestTenant in the script).
 * Collected only by jest.db.config.js; the Mac lead runs it.
 */
import { spawnSync } from "child_process";
import path from "path";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

const API_DIR = path.resolve(__dirname, "../..");
const SEED = path.resolve(API_DIR, "scripts/e2e-seed.js");

function runSeed(dbUrl: string): void {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: dbUrl };
  for (const key of Object.keys(env)) {
    if (key.startsWith("RAILWAY_") || key.startsWith("POSTGRES_")) delete env[key];
  }
  const res = spawnSync(process.execPath, [SEED], {
    cwd: API_DIR,
    env,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (res.status !== 0)
    throw new Error(`e2e-seed.js exited ${res.status}\n${res.stdout}\n${res.stderr}`);
}

describeDb("e2e-seed.js restores drifted beta fixtures (W-1816b) — real Postgres", () => {
  let prisma: PrismaClient;
  let pool: Pool;
  let dbUrl: string;

  beforeAll(() => {
    dbUrl = requireLocalDatabaseUrl();
    pool = new Pool({ connectionString: dbUrl });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  });
  afterAll(async () => {
    await prisma.$disconnect();
    await pool.end();
  });

  it("puts the delivered order's line, totals and invoice back and removes added lines", async () => {
    runSeed(dbUrl);
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { slug: "e2e-routeflow" } });
    const load = () =>
      prisma.order.findFirstOrThrow({
        where: { tenantId: tenant.id, orderNumber: "E2E-FIX-ORD-DELIVERED" },
        include: { lineItems: true, invoices: { include: { items: true } } },
      });
    const seeded = await load();
    const line = seeded.lineItems[0];
    const invoice = seeded.invoices[0];
    // A capture: edit the line (the observed drift), add a second line and a second invoice line, change a total.
    await prisma.orderItem.update({
      where: { id: line.id },
      data: { qty: 2, deliveredQty: 3, invoicedQty: 2, subtotal: 1 },
    });
    await prisma.orderItem.create({
      data: {
        tenantId: tenant.id,
        orderId: seeded.id,
        productId: line.productId,
        status: "DELIVERED",
        authorChannel: "STAFF",
        qty: 1,
        unitPrice: line.unitPrice,
        subtotal: line.unitPrice,
      },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId: tenant.id,
        invoiceId: invoice.id,
        position: 1,
        description: "capture-added",
        qty: 1,
        unitPrice: 1,
        subtotal: 1,
      },
    });
    await prisma.order.update({ where: { id: seeded.id }, data: { total: 1 } });
    runSeed(dbUrl);
    const after = await load();
    expect(after.lineItems).toHaveLength(1);
    expect(after.lineItems[0]).toMatchObject({
      id: line.id,
      qty: line.qty,
      deliveredQty: line.deliveredQty,
      invoicedQty: line.invoicedQty,
    });
    expect(Number(after.lineItems[0].subtotal)).toBe(Number(line.subtotal));
    expect(Number(after.total)).toBe(Number(seeded.total));
    expect(after.invoices[0].items).toHaveLength(1);
  }, 300_000);
});
