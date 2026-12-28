/**
 * W-3332: Count or adjust, mode Adjust (POST /inventory/products/:id/count), pressed again after a lost answer, on a
 * REAL Postgres. The window sends one Idempotency-Key per opening; the server looks up key and contents together, so the
 * same entry counts once and a changed one saves (never a refusal). Set count repeats only under a "set:" key (W-3420).
 *
 * Collected only by `jest.db.config.js` (`.db.spec.ts). Throwaway `qa-count-*` tenants, acme data.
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
    `qa-count-${RUN_SUFFIX}-${tenantSeq}-${label}`,
    "inventory.count-key.db.spec.ts",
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

describeDb("W-3332 Count or adjust Idempotency-Key: real Postgres", () => {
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
    await prisma.productUnit.deleteMany({ where: { tenantId } });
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

  async function seedProduct(tenantId: string, product: Record<string, unknown> = {}) {
    const row = await prisma.product.create({
      data: {
        name: `Acme Widget ${randomUUID().slice(0, 8)}`,
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 100,
        averageCost: 2,
        costingMethod: "AVCO",
        tenantId,
        ...product,
      },
    });
    return row.id;
  }

  async function seedWorld(label: string, product: Record<string, unknown> = {}): Promise<World> {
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
    return {
      tenantId: tenant.id,
      userId: user.id,
      productId: await seedProduct(tenant.id, product),
    };
  }

  // remove 10 pieces, reason DAMAGED
  const count = (w: World, extra: Record<string, unknown> = {}, key?: string): Promise<unknown> =>
    tenantCtx.run(w.tenantId, () =>
      (service.countProduct as (...a: [string, never, string, string?]) => Promise<unknown>).call(
        service,
        w.productId,
        {
          mode: "ADJUST",
          sign: "-",
          parts: [{ unit: null, quantity: 10 }],
          reason: "DAMAGED",
          ...extra,
        } as never,
        w.userId,
        key,
      ),
    );

  const booked = async (w: World) => {
    const p = await prisma.product.findUniqueOrThrow({ where: { id: w.productId } });
    const lots = await prisma.stockLot.findMany({ where: { productId: w.productId } });
    return {
      movements: await prisma.stockMovement.count({
        where: { productId: w.productId, type: "ADJUSTMENT" },
      }),
      lots: lots.map((l) => Number(l.qty)),
      stock: Number(p.currentStock),
    };
  };
  const fileMonth = async (w: World) => {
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
  };
  const ONCE = { movements: 1, lots: [], stock: 90 };
  // the key table has no tenant column and the run is in band, so a count before and after is this case's own
  const keyRows = () => prisma.idempotencyKey.count();

  it("A-1: the same key and entry twice removes once; the first answer comes back, with no cost in it", async () => {
    const w = await seedWorld("a1");
    const key = randomUUID();
    const first = await count(w, {}, key);
    const second = await count(w, {}, key);
    expect(await booked(w)).toEqual(ONCE);
    expect(asJson(second)).toEqual({ ...asJson(first), replayed: true, stockNow: 90 });
    expect(Object.keys(asJson(second)).sort()).toEqual([
      "deltaPieces",
      "mode",
      "movementId",
      "productId",
      "replayed",
      "savedAt",
      "stockAfter",
      "stockBefore",
      "stockNow",
    ]);
  }, 60_000);

  it("A-2: the same at one moment on two connections counts once", async () => {
    const w = await seedWorld("a2");
    const key = randomUUID();
    // the product row is held while both start, so without the key lock both would miss each other's key
    const answers = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "Product" WHERE id = ${w.productId} FOR UPDATE`;
      const both = Promise.all([count(w, {}, key), count(w, {}, key)]);
      await new Promise((r) => setTimeout(r, 500));
      return () => both;
    });
    const saved = await answers();
    expect(await booked(w)).toEqual(ONCE);
    const [first, repeat] = asJson(saved).sort((a: any) => (a.replayed ? 1 : -1));
    expect(repeat).toEqual({ ...first, replayed: true, stockNow: 90 }); // never the 100 of before the wait
  }, 60_000);

  it("A-3: 1 Case of 12 added twice is one lot of 12; a new factor in between still gives the first answer", async () => {
    const w = await seedWorld("a3", { unitsPerBox: 12 });
    const unit = await prisma.productUnit.create({
      data: { tenantId: w.tenantId, productId: w.productId, label: "Case", factorToBase: 12 },
    });
    const key = randomUUID();
    const add = { sign: "+", parts: [{ unit: "Case", quantity: 1 }] };
    const first = await count(w, add, key);
    await prisma.productUnit.update({ where: { id: unit.id }, data: { factorToBase: 24 } });
    const second = await count(w, add, key);
    expect(await booked(w)).toEqual({ movements: 1, lots: [12], stock: 112 });
    expect(asJson(second)).toEqual({ ...asJson(first), replayed: true, stockNow: 112 });
  }, 60_000);

  // the rows as buildCountRequest sends them: the pack is `unit: null`, loose pieces go by their label
  const PACK = { unit: null, quantity: 2 };
  it.each([
    ["Add 2 boxes of 24 and 3 pieces", "+", [PACK, { unit: "Piece", quantity: 3 }], 151],
    ["Remove 2 boxes of 24 and 3 pieces", "-", [PACK, { unit: "Piece", quantity: 3 }], 49],
    ["Add 2 boxes of 24", "+", [PACK], 148],
    ["Remove 2 boxes of 24", "-", [PACK], 52],
  ])(
    "A-11: %s, twice with one key: counted once, in pieces",
    async (_name, sign, parts, stock) => {
      const w = await seedWorld("a11", { unitsPerBox: 24 });
      const key = randomUUID();
      const first = await count(w, { sign, parts }, key);
      const second = await count(w, { sign, parts }, key);
      expect(await booked(w)).toMatchObject({ movements: 1, stock });
      expect(first).toMatchObject({ stockAfter: stock });
      expect(asJson(second)).toEqual({ ...asJson(first), replayed: true, stockNow: stock });
    },
    60_000,
  );

  it("A-4: a failed write saves nothing and no key; the same key then saves, once", async () => {
    const w = await seedWorld("a4");
    const key = randomUUID();
    const rowsBefore = await keyRows();
    const real = prisma.tenantTransaction.bind(prisma);
    const fail = () => Promise.reject(new Error("movement write failed"));
    jest.spyOn(prisma, "tenantTransaction").mockImplementationOnce(((fn: any, opts?: any) =>
      real(
        (tx: any) =>
          fn(
            new Proxy(tx, {
              get: (t, p) =>
                p === "stockMovement"
                  ? { create: fail, createMany: fail, createManyAndReturn: fail }
                  : Reflect.get(t, p),
            }),
          ),
        opts,
      )) as never);
    await expect(count(w, {}, key)).rejects.toThrow("movement write failed");
    expect(await booked(w)).toEqual({ movements: 0, lots: [], stock: 100 });
    expect((await keyRows()) - rowsBefore).toBe(0);
    await count(w, {}, key);
    expect(await booked(w)).toEqual(ONCE);
    expect((await keyRows()) - rowsBefore).toBe(1);
  }, 60_000);

  it.each([
    ["12 instead of 10", { parts: [{ unit: null, quantity: 12 }] }, 78],
    ["Add instead of Remove", { sign: "+" }, 100],
    ["another reason", { reason: "THEFT" }, 80],
    ["another note", { reasonNote: "back room" }, 80],
    ["another date", { effectiveDate: new Date(Date.now() - 86_400_000).toISOString() }, 80],
    // 10 Cases of 12 instead of 10 pieces
    ["another unit", { parts: [{ unit: "Case", quantity: 10 }] }, -30],
  ])(
    "A-5: the same key with a changed entry (%s) saves too",
    async (_name, change, stock) => {
      const w = await seedWorld("a5");
      await prisma.productUnit.create({
        data: { tenantId: w.tenantId, productId: w.productId, label: "Case", factorToBase: 12 },
      });
      // the opening receipt explains the 100 on hand, so a backdated save is not refused as a ledger gap
      await prisma.stockMovement.create({
        data: {
          tenantId: w.tenantId,
          productId: w.productId,
          performedById: w.userId,
          type: "PURCHASE",
          quantity: 100,
          unitCost: 2,
          effectiveAt: new Date(Date.now() - 30 * 86_400_000),
        },
      });
      const key = randomUUID();
      await count(w, {}, key);
      await count(w, change, key);
      expect(await booked(w)).toMatchObject({ movements: 2, stock });
    },
    60_000,
  );

  it("A-9: as the page sends them, Adjust, Set count 100, the same Adjust, three keys: 3 rows, 90", async () => {
    const w = await seedWorld("a9");
    await count(w, {}, randomUUID());
    await count(
      w,
      { mode: "SET", sign: undefined, parts: [{ unit: null, quantity: 100 }] },
      randomUUID(),
    );
    await count(w, {}, randomUUID());
    expect(await booked(w)).toMatchObject({ movements: 3, stock: 90 });
  }, 60_000);

  it.each([
    ["Add 10, counted 112 without it", "+", 110, 112, 122],
    ["Add 10, counted 110 without it", "+", 110, 110, 120],
    ["Remove 10, set back to 100", "-", 90, 100, 90],
  ])(
    "A-10: %s: the repeat says both figures and changes nothing, a new key makes the change",
    async (_name, sign, after, shelf, right) => {
      const w = await seedWorld("a10");
      const key = randomUUID();
      await count(w, { sign }, key);
      await count(w, { mode: "SET", sign: undefined, parts: [{ unit: null, quantity: shelf }] });
      expect(await count(w, { sign }, key)).toMatchObject({
        replayed: true,
        stockAfter: after,
        stockNow: shelf,
      });
      expect((await booked(w)).stock).toBe(shelf);
      await count(w, { sign }, randomUUID());
      expect((await booked(w)).stock).toBe(right);
    },
    60_000,
  );

  it("A-6: from 5, remove 10 twice is -5, one row, no refusal", async () => {
    const w = await seedWorld("a6", { currentStock: 5 });
    const key = randomUUID();
    await count(w, {}, key);
    await count(w, {}, key);
    expect(await booked(w)).toMatchObject({ movements: 1, stock: -5 });
  }, 60_000);

  it("A-7: a backdated adjustment repeated after its month was filed returns the first answer", async () => {
    const w = await seedWorld("a7", { isTobacco: true });
    const key = randomUUID();
    const dated = { effectiveDate: IN_FILED_MONTH.toISOString() };
    const first = await count(w, dated, key);
    await fileMonth(w);
    const second = await count(w, dated, key);
    expect(asJson(second)).toEqual({ ...asJson(first), replayed: true, stockNow: 90 });
    expect(await booked(w)).toEqual(ONCE);
    await expect(count(w, dated, randomUUID())).rejects.toMatchObject({
      response: { code: API_ERROR_CODES.STOCK_DATE_IN_FILED_PERIOD },
    });
  }, 60_000);

  it("A-8: Set count ignores a key without the mark (a page from before W-3420); no key, a long key and another product each save", async () => {
    const set = await seedWorld("a8-set");
    const key = randomUUID();
    const forty = { mode: "SET", sign: undefined, parts: [{ unit: null, quantity: 40 }] };
    await count(set, forty, key);
    await prisma.product.update({ where: { id: set.productId }, data: { currentStock: 35 } });
    expect(await count(set, forty, key)).not.toHaveProperty("replayed");
    expect(await booked(set)).toMatchObject({ movements: 2, stock: 40 });

    const none = await seedWorld("a8-none");
    await count(none);
    await count(none);
    expect(await booked(none)).toMatchObject({ movements: 2, stock: 80 });

    const long = await seedWorld("a8-long");
    await count(long, {}, "k".repeat(300));
    expect(await booked(long)).toEqual(ONCE);

    const other = { ...long, productId: await seedProduct(long.tenantId) };
    await count(other, {}, "k".repeat(300));
    expect(await booked(other)).toEqual(ONCE);
  }, 60_000);

  describe("W-3420 Set count", () => {
    const set940 = { mode: "SET", sign: undefined, parts: [{ unit: null, quantity: 940 }] };
    const marked = () => `set:${randomUUID()}`;
    const stockTo = (w: World, currentStock: number) =>
      prisma.product.update({ where: { id: w.productId }, data: { currentStock } });

    it("S-1: 940, 4 sold, the same sent three more times: 936; the answer names 940, 936 and the time", async () => {
      const w = await seedWorld("s1");
      const key = marked();
      const from = Date.now();
      const first = await count(w, set940, key);
      expect(first).toMatchObject({ stockAfter: 940 });
      expect(first).not.toHaveProperty("replayed");
      const savedAt = Date.parse(asJson(first).savedAt);
      expect(savedAt).toBeGreaterThanOrEqual(from);
      await stockTo(w, 936);
      for (let i = 0; i < 3; i++) {
        // eslint-disable-next-line no-await-in-loop -- one press after the other
        const second = await count(w, set940, key);
        expect(asJson(second)).toEqual({ ...asJson(first), replayed: true, stockNow: 936 });
      }
      expect(await booked(w)).toMatchObject({ movements: 1, stock: 936 });
    }, 60_000);

    it("S-2: really counted again (another marked key): 940, and that key sent again counts once", async () => {
      const w = await seedWorld("s2");
      const [key, again] = [marked(), marked()];
      await count(w, set940, key);
      await stockTo(w, 936);
      expect(await count(w, set940, again)).not.toHaveProperty("replayed");
      expect(await booked(w)).toMatchObject({ movements: 2, stock: 940 });
      await stockTo(w, 930);
      expect(await count(w, set940, again)).toMatchObject({ replayed: true, stockNow: 930 });
      expect(await booked(w)).toMatchObject({ movements: 2, stock: 930 });
    }, 60_000);

    it.each([
      ["a key without the mark, as W-3332's page sends it", () => randomUUID()],
      ["no key", () => undefined],
    ])(
      "S-3: %s: counted again is 940, as today",
      async (_name, keyOf) => {
        const w = await seedWorld("s3");
        const key = keyOf();
        await count(w, set940, key);
        await stockTo(w, 936);
        const second = await count(w, set940, key);
        expect(second).not.toHaveProperty("replayed");
        expect(second).not.toHaveProperty("savedAt");
        expect(await booked(w)).toMatchObject({ movements: 2, stock: 940 });
      },
      60_000,
    );

    it("S-4: the same press on two connections at once counts once", async () => {
      const w = await seedWorld("s4");
      const key = marked();
      const both = await Promise.all([count(w, set940, key), count(w, set940, key)]);
      expect(both.filter((r) => asJson(r).replayed)).toHaveLength(1);
      expect(await booked(w)).toMatchObject({ movements: 1, stock: 940 });
    }, 60_000);

    it("S-5: a colleague counts 900 in their own window: the repeat says 900 and changes nothing", async () => {
      const w = await seedWorld("s5");
      const key = marked();
      await count(w, set940, key);
      await count(w, { ...set940, parts: [{ unit: null, quantity: 900 }] }, marked());
      expect(await count(w, set940, key)).toMatchObject({ stockAfter: 940, stockNow: 900 });
      expect(await booked(w)).toMatchObject({ movements: 2, stock: 900 });
      await count(w, set940, marked());
      expect((await booked(w)).stock).toBe(940);
    }, 60_000);

    it("S-6: a backdated count sent again after its month was filed gets its first answer", async () => {
      const w = await seedWorld("s6", { isTobacco: true });
      const key = marked();
      const dated = { ...set940, effectiveDate: IN_FILED_MONTH.toISOString() };
      const first = await count(w, dated, key);
      await fileMonth(w);
      expect(asJson(await count(w, dated, key))).toEqual({
        ...asJson(first),
        replayed: true,
        stockNow: 940,
      });
      await expect(count(w, dated, marked())).rejects.toMatchObject({
        response: { code: API_ERROR_CODES.STOCK_DATE_IN_FILED_PERIOD },
      });
    }, 60_000);

    it.each([
      ["3 boxes of 12", 12, [{ unit: null, quantity: 3 }], 36],
      [
        "39 boxes of 24 and 4 pieces",
        24,
        [
          { unit: null, quantity: 39 },
          { unit: "Piece", quantity: 4 },
        ],
        940,
      ],
    ])(
      "S-8: %s, 4 sold, sent again: once; counted again: that figure",
      async (_name, unitsPerBox, parts, pieces) => {
        const w = await seedWorld("s8", { unitsPerBox });
        const key = marked();
        const boxes = { ...set940, parts };
        expect(await count(w, boxes, key)).toMatchObject({ stockAfter: pieces });
        await stockTo(w, pieces - 4);
        expect(await count(w, boxes, key)).toMatchObject({
          stockAfter: pieces,
          replayed: true,
          stockNow: pieces - 4,
        });
        expect(await booked(w)).toMatchObject({ movements: 1, stock: pieces - 4 });
        await count(w, boxes, marked());
        expect(await booked(w)).toMatchObject({ movements: 2, stock: pieces });
      },
      60_000,
    );

    it("S-7: a count of what is there writes no row, and sent again after a sale it stays out of the way", async () => {
      const w = await seedWorld("s7", { currentStock: 940 });
      const key = marked();
      await count(w, set940, key);
      await stockTo(w, 936);
      expect(await count(w, set940, key)).toMatchObject({ replayed: true, stockNow: 936 });
      expect(await booked(w)).toMatchObject({ movements: 0, stock: 936 });
    }, 60_000);
  });
});
