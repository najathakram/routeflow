/**
 * W-3289: Quick restock (POST /inventory/movements/purchase) pressed again after a lost answer, on a REAL Postgres.
 * The window sends one Idempotency-Key per opening; the server looks up key and contents together, so the same entry
 * counts once and a changed one saves (never a refusal).
 *
 * Collected only by `jest.db.config.js` (`.db.spec.ts). Throwaway `qa-restock-*` tenants, acme data.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { IdempotencyService } from "../common/idempotency.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
const freshTenantSlug = (label: string): string => {
  tenantSeq += 1;
  return assertTestTenant(
    `qa-restock-${RUN_SUFFIX}-${tenantSeq}-${label}`,
    "inventory.restock-key.db.spec.ts",
  );
};

const asJson = (v: unknown) => JSON.parse(JSON.stringify(v));

const today = new Date();
const monthStart = (back: number) =>
  new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 1));
const FILED_START = monthStart(1);
const FILED_END_EXCL = monthStart(0);
const IN_FILED_MONTH = new Date(
  Date.UTC(FILED_START.getUTCFullYear(), FILED_START.getUTCMonth(), 15, 10),
);

describeDb("W-3289 Quick restock Idempotency-Key: real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let service: InventoryService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        IdempotencyService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
      ],
    }).compile();
    service = module.get(InventoryService);
  }, 120_000);

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined);
    }
    await prisma?.$disconnect();
  });

  async function cleanupTenant(tenantId: string): Promise<void> {
    await prisma.stockLot.deleteMany({ where: { tenantId } });
    await prisma.stockMovement.deleteMany({ where: { tenantId } });
    await prisma.tobaccoReport.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  interface World {
    tenantId: string;
    userId: string;
    productId: string;
  }

  async function seedWorld(
    label: string,
    product: { unitsPerBox?: number; isTobacco?: boolean } = {},
  ): Promise<World> {
    const slug = freshTenantSlug(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `Acme ${slug}` } });
    createdTenantIds.push(tenant.id);
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "OPERATOR",
        tenantId: tenant.id,
      },
    });
    const row = await prisma.product.create({
      data: {
        name: "Acme Widget",
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 100,
        averageCost: 2,
        costingMethod: "AVCO",
        tenantId: tenant.id,
        ...product,
      },
    });
    return { tenantId: tenant.id, userId: user.id, productId: row.id };
  }

  // 10 at 5.00 on 100 at 2.00: one receipt averages (200 + 50) / 110 = 2.2727, two (250 + 50) / 120 = 2.5000
  const restock = (w: World, extra: Record<string, unknown> = {}, key?: string): Promise<unknown> =>
    tenantCtx.run(w.tenantId, () =>
      service.recordPurchase(
        { productId: w.productId, quantity: 10, unitCost: 5, ...extra } as never,
        w.userId,
        key,
      ),
    );

  const booked = async (w: World) => {
    const p = await prisma.product.findUniqueOrThrow({ where: { id: w.productId } });
    const lots = await prisma.stockLot.findMany({ where: { tenantId: w.tenantId } });
    return {
      movements: await prisma.stockMovement.count({
        where: { tenantId: w.tenantId, type: "PURCHASE" },
      }),
      lots: lots.map((l) => Number(l.qty)),
      stock: Number(p.currentStock),
      average: Number(p.averageCost).toFixed(4),
    };
  };
  const ONCE = { movements: 1, lots: [10], stock: 110, average: "2.2727" };
  // the key table has no tenant column and the run is in band, so a count before and after is this case's own
  const keyRows = () => prisma.idempotencyKey.count();

  it("R-1: the same key and entry twice moves stock, lot and average once; the first answer comes back", async () => {
    const w = await seedWorld("r1");
    const key = randomUUID();
    const first = await restock(w, {}, key);
    const second = await restock(w, {}, key);
    expect(await booked(w)).toEqual(ONCE);
    expect(asJson(second)).toEqual({ ...asJson(first), replayed: true });
  }, 60_000);

  it("R-2: the same at one moment on two connections counts once", async () => {
    const w = await seedWorld("r2");
    const key = randomUUID();
    // the product row is held while both start, so without the key lock both would miss each other's key
    const answers = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "Product" WHERE id = ${w.productId} FOR UPDATE`;
      const both = Promise.all([restock(w, {}, key), restock(w, {}, key)]);
      await new Promise((r) => setTimeout(r, 500));
      return () => both;
    });
    const saved = await answers();
    expect(await booked(w)).toEqual(ONCE);
    const [first, repeat] = asJson(saved).sort((a: any) => (a.replayed ? 1 : -1));
    expect(repeat).toEqual({ ...first, replayed: true });
  }, 60_000);

  it("R-3: 2 boxes of 12 at 60.00 a box, twice: 124 at 2.5806", async () => {
    const w = await seedWorld("r3", { unitsPerBox: 12 });
    const key = randomUUID();
    const boxed = { quantity: undefined, boxes: 2, unitCost: 60 };
    await restock(w, boxed, key);
    await restock(w, boxed, key);
    expect(await booked(w)).toEqual({ movements: 1, lots: [24], stock: 124, average: "2.5806" });
  }, 60_000);

  it("R-4: a failed lot write saves nothing and no key; the same key then saves, once", async () => {
    const w = await seedWorld("r4");
    const key = randomUUID();
    const rowsBefore = await keyRows();
    const real = prisma.tenantTransaction.bind(prisma);
    jest.spyOn(prisma, "tenantTransaction").mockImplementationOnce(((fn: any, opts?: any) =>
      real(
        (tx: any) =>
          fn(
            new Proxy(tx, {
              get: (t, p) =>
                p === "stockLot"
                  ? { create: () => Promise.reject(new Error("lot write failed")) }
                  : Reflect.get(t, p),
            }),
          ),
        opts,
      )) as never);
    await expect(restock(w, {}, key)).rejects.toThrow("lot write failed");
    expect(await booked(w)).toEqual({ movements: 0, lots: [], stock: 100, average: "2.0000" });
    expect((await keyRows()) - rowsBefore).toBe(0);
    await restock(w, {}, key);
    expect(await booked(w)).toEqual(ONCE);
    expect((await keyRows()) - rowsBefore).toBe(1);
  }, 60_000);

  it("R-5: the same key with a changed quantity, cost or box count saves too (never a refusal)", async () => {
    const more = await seedWorld("r5-qty");
    const dearer = await seedWorld("r5-cost");
    for (const [w, change] of [
      [more, { quantity: 12 }],
      [dearer, { unitCost: 6 }],
    ] as const) {
      const key = randomUUID();
      await restock(w, {}, key);
      await restock(w, change, key);
    }
    expect(await booked(more)).toMatchObject({ movements: 2, stock: 122, average: "2.5410" });
    expect(await booked(dearer)).toMatchObject({ movements: 2, stock: 120, average: "2.5833" });
    const boxed = await seedWorld("r5-boxes", { unitsPerBox: 12 });
    const key = randomUUID();
    for (const boxes of [2, 3])
      await restock(boxed, { quantity: undefined, boxes, unitCost: 60 }, key);
    expect(await booked(boxed)).toMatchObject({ movements: 2, stock: 160, average: "3.1250" });
  }, 60_000);

  it("R-6: a new key, no key and a 300-character key all save", async () => {
    const w = await seedWorld("r6");
    await restock(w, {}, randomUUID());
    await restock(w, {}, randomUUID());
    await restock(w);
    await restock(w);
    await restock(w, {}, "k".repeat(300));
    expect(await booked(w)).toMatchObject({ movements: 5, stock: 150 });
  }, 60_000);

  it("R-8: a backdated restock repeated after its month was filed returns the first answer", async () => {
    const w = await seedWorld("r8", { isTobacco: true });
    const key = randomUUID();
    const dated = { effectiveDate: IN_FILED_MONTH.toISOString() };
    const first = await restock(w, dated, key);
    await prisma.tobaccoReport.create({
      data: {
        tenantId: w.tenantId,
        periodYear: FILED_START.getUTCFullYear(),
        periodMonth: FILED_START.getUTCMonth() + 1,
        periodStart: FILED_START,
        periodEnd: new Date(FILED_END_EXCL.getTime() - 1),
        status: "GENERATED",
        rows: [],
      } as never,
    });
    const second = await restock(w, dated, key);
    expect(asJson(second)).toEqual({ ...asJson(first), replayed: true });
    expect(await booked(w)).toEqual(ONCE);
    await expect(restock(w, dated, randomUUID())).rejects.toMatchObject({
      response: { code: API_ERROR_CODES.STOCK_DATE_IN_FILED_PERIOD },
    });
  }, 60_000);

  const adjust = (w: World, quantity: number) =>
    tenantCtx.run(w.tenantId, () =>
      service.recordAdjustment(
        { productId: w.productId, quantity, reason: "DAMAGED" } as never,
        w.userId,
      ),
    );
  const TAKEN_OUT = { replayed: true, takenOut: true };

  it("R-11, R-14: a colleague took the 10 out: the repeat says so (100), a new key adds them (110), once", async () => {
    const w = await seedWorld("r11");
    const key = randomUUID();
    await restock(w, {}, key);
    await adjust(w, -10);
    expect(await restock(w, {}, key)).toMatchObject(TAKEN_OUT);
    expect(await booked(w)).toMatchObject({ movements: 1, stock: 100 });
    const next = randomUUID();
    expect(await restock(w, {}, next)).not.toHaveProperty("replayed");
    expect(await booked(w)).toMatchObject({ movements: 2, stock: 110 });
    const again = await restock(w, {}, next);
    expect(again).toHaveProperty("replayed", true);
    expect(again).not.toHaveProperty("takenOut");
    expect(await booked(w)).toMatchObject({ movements: 2, stock: 110 });
  }, 60_000);

  it("R-12: a colleague counted the shelf to 100: the repeat says so, 100", async () => {
    const w = await seedWorld("r12");
    const key = randomUUID();
    await restock(w, {}, key);
    await tenantCtx.run(w.tenantId, () =>
      service.countProduct(
        w.productId,
        { mode: "SET", parts: [{ unit: "PIECE", quantity: 100 }], reason: "DAMAGED" } as never,
        w.userId,
      ),
    );
    expect(await restock(w, {}, key)).toMatchObject(TAKEN_OUT);
    expect(await booked(w)).toMatchObject({ movements: 1, stock: 100 });
  }, 60_000);

  it.each([
    ["5 added by hand since", 0, 5, 115],
    ["10 taken out before the restock", -10, 0, 100],
  ])(
    "R-13: %s is not a take-out since, counted once",
    async (_name, before, since, stock) => {
      const w = await seedWorld("r13");
      const key = randomUUID();
      if (before) await adjust(w, before);
      await restock(w, {}, key);
      if (since) await adjust(w, since);
      const repeat = await restock(w, {}, key);
      expect(repeat).toHaveProperty("replayed", true);
      expect(repeat).not.toHaveProperty("takenOut");
      expect(await booked(w)).toMatchObject({ movements: 1, stock });
    },
    60_000,
  );

  it("R-13: a sale since is not a take-out: the sale stays out, 101", async () => {
    const w = await seedWorld("r13-sale");
    const key = randomUUID();
    await restock(w, {}, key);
    const sold = { type: "SALE", quantity: -9, tenantId: w.tenantId, productId: w.productId };
    await prisma.stockMovement.create({ data: sold as never });
    await prisma.product.update({
      where: { id: w.productId },
      data: { currentStock: { decrement: 9 } },
    });
    expect(await restock(w, {}, key)).not.toHaveProperty("takenOut");
    expect(await booked(w)).toMatchObject({ movements: 1, stock: 101 });
  }, 60_000);

  it("R-9: another business with the same key books its own restock", async () => {
    const a = await seedWorld("r9-a");
    const b = await seedWorld("r9-b");
    const key = randomUUID();
    await restock(a, {}, key);
    await restock(b, {}, key);
    expect(await booked(a)).toEqual(ONCE);
    expect(await booked(b)).toEqual(ONCE);
  }, 60_000);
});
