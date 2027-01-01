/**
 * W-2207 PR 4, real Postgres, throwaway `qa-*` tenant, dummy data. A Set cost that names its unit (`per` pack,
 * `expectedFactor` 5) races a pack-size change (5 to 10). The cost was typed for the 5 pieces the person saw, so that is
 * what it is stored for, and the answer says the size changed (W-3298). DB lane.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { Client } from "pg";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-2207 set cost racing a pack-size change: real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let inventory: InventoryService;
  let tenantId: string;
  let userId: string;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
      ],
    }).compile();
    inventory = module.get(InventoryService);
    const slug = assertTestTenant(`qa-w2207p4-${RUN}`, "set-cost-per.db.spec.ts");
    const t = await prisma.tenant.create({ data: { slug, name: `acme ${slug}` } });
    tenantId = t.id;
    userId = (
      await prisma.user.create({
        data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    try {
      await prisma.auditLog.deleteMany({ where: { tenantId } });
      await prisma.stockLot.deleteMany({ where: { tenantId } });
      await prisma.stockMovement.deleteMany({ where: { tenantId } });
      await prisma.product.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(`W-2207 PR4 spec cleanup failed for tenant ${tenantId}:`, e);
    }
    await prisma?.$disconnect();
  }, 120_000);

  const seed = (name: string) =>
    prisma.product.create({
      data: {
        tenantId,
        name,
        unit: "Box",
        unitsPerBox: 5,
        pricePerUnit: 15,
        currentStock: 10,
        averageCost: 2,
        costingMethod: "AVCO",
      } as never,
    });
  const setCost = (id: string, dto: Record<string, unknown>) =>
    tenantCtx.run(tenantId, () => inventory.setCostBasis(id, dto as never, userId));
  const avg = async (id: string) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id } })).averageCost);

  it("control: with no pack change the box cost converts at the pack (12 a box of 5 = 2.4)", async () => {
    const p = await seed("control");
    await setCost(p.id, { unitCost: 12, per: "pack", expectedFactor: 5 });
    expect(await avg(p.id)).toBe(2.4);
  });

  it("a pack change that commits first: the cost is stored for the 5 pieces it was typed for", async () => {
    const p = await seed("race");
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await other.query("BEGIN");
      await other.query('SELECT "id" FROM "Product" WHERE "id" = $1 FOR UPDATE', [p.id]);
      await other.query('UPDATE "Product" SET "unitsPerBox" = 10 WHERE "id" = $1', [p.id]);
      const racing = setCost(p.id, { unitCost: 12, per: "pack", expectedFactor: 5 });
      await new Promise((r) => setTimeout(r, 700)); // the cost write is queued behind the pack change's row lock
      await other.query("COMMIT");
      expect(await racing).toMatchObject({ sizeChanged: true });
    } finally {
      await other.end();
    }
    expect(await avg(p.id)).toBe(2.4);
    expect(await prisma.stockMovement.count({ where: { productId: p.id } })).toBe(1);
  });

  it.each([
    // [boxes, loose pieces, cost of a box, pieces in it when typed, pieces in it now, pieces booked, worth]
    [5, 0, 47, 12, 24, 60, 235],
    [2, 0, 20, 5, 10, 10, 40],
    [5, 3, 48, 12, null, 63, 252],
    [5, 0, 48, 12, 12, 60, 240],
  ])(
    "a purchase of %p boxes and %p pieces at %p per box of %p, the box now %p: %p pieces worth %p",
    async (boxes, pieces, unitCost, seen, now, qty, worth) => {
      const p = await seed(`buy ${boxes} ${unitCost} ${now}`);
      await prisma.product.update({
        where: { id: p.id },
        data: { unitsPerBox: now, currentStock: 0, averageCost: null },
      });
      const out = await tenantCtx.run(tenantId, () =>
        inventory.recordPurchase(
          { productId: p.id, boxes, pieces, unitCost, per: "pack", expectedFactor: seen } as never,
          userId,
        ),
      );
      const lot = await prisma.stockLot.findFirstOrThrow({ where: { productId: p.id } });
      expect([Number(out.quantity), Number(lot.qty)]).toEqual([qty, qty]);
      expect(Number(lot.qty) * Number(lot.unitCost)).toBeCloseTo(worth, 1);
      expect(out).toMatchObject({ sizeChanged: seen !== now });
    },
  );

  describe("bulk Set cost (W-3298)", () => {
    const bulk = (items: Record<string, unknown>[]) =>
      tenantCtx.run(tenantId, () =>
        inventory.bulkSetCostBasis({ items } as never, userId).catch((e: unknown) => e),
      );
    const rows = (id: string) => prisma.stockMovement.count({ where: { productId: id } });

    it("a doubtful row is asked, the others are saved, one of them for the size it was typed for; answered, every row is stored once", async () => {
      const [ok, doubtful, stale] = [
        await seed("bulk-ok"),
        await seed("bulk-ask"),
        await seed("bulk-stale"),
      ];
      await prisma.product.update({
        where: { id: ok.id },
        data: { costingMethod: "STANDARD", standardCost: 2 },
      });
      const first = { productId: ok.id, unitCost: 12, per: "pack", expectedFactor: 5 };
      const asked = await bulk([
        first,
        { productId: doubtful.id, unitCost: 12, per: "base", expectedFactor: 1 },
        { productId: stale.id, unitCost: 12, per: "pack", expectedFactor: 10 },
      ]);
      expect(asked).toMatchObject({
        updated: 2,
        sizeChanged: [stale.id],
        rows: [
          { productId: doubtful.id, code: "COST_UNIT_CHECK", asTyped: 60, alt: 12, factor: 5 },
        ],
      });
      expect([await avg(ok.id), await rows(ok.id)]).toEqual([2.4, 1]);
      expect([await avg(stale.id), await rows(stale.id)]).toEqual([1.2, 1]);
      expect([await avg(doubtful.id), await rows(doubtful.id)]).toEqual([2, 0]);

      const saved = await bulk([
        {
          productId: doubtful.id,
          unitCost: 12,
          per: "pack",
          expectedFactor: 5,
          unitConfirmed: true,
        },
        { productId: stale.id, unitCost: 3 },
      ]);
      expect(saved).toMatchObject({ updated: 2, rows: [] });
      expect(await rows(ok.id)).toBe(1);
      const std = await prisma.product.findUniqueOrThrow({ where: { id: ok.id } });
      expect(Number(std.standardCost)).toBe(2.4);
      expect(await avg(doubtful.id)).toBe(2.4);
      expect(await avg(stale.id)).toBe(3); // no unit named: a piece cost, as before
    });

    it("another business's product is not found, and nothing of either is written", async () => {
      const slug = assertTestTenant(`qa-w3298-${RUN}`, "set-cost-per.db.spec.ts");
      const other = await prisma.tenant.create({ data: { slug, name: `acme ${slug}` } });
      const mine = await seed("bulk-mine");
      const theirs = await prisma.product.create({
        data: {
          tenantId: other.id,
          name: "theirs",
          unit: "Box",
          unitsPerBox: 5,
          pricePerUnit: 15,
          averageCost: 7,
        } as never,
      });
      try {
        const e = await bulk([
          { productId: mine.id, unitCost: 12, per: "pack", expectedFactor: 5 },
          { productId: theirs.id, unitCost: 12, per: "pack", expectedFactor: 5 },
        ]);
        expect((e as { getStatus(): number }).getStatus()).toBe(404);
        expect(await avg(mine.id)).toBe(2);
        expect(await avg(theirs.id)).toBe(7);
      } finally {
        await prisma.product.delete({ where: { id: theirs.id } });
        await prisma.tenant.delete({ where: { id: other.id } });
      }
    });
  });

  /**
   * W-3298 (R-4809): someone else adds, removes or changes a size while a cost is being typed. The figure keeps the size it
   * was typed for. `master` is what the dialogs at 5ad6949e10 store: figure / pieces, whatever happened since.
   */
  describe("a size changes while the cost is being typed", () => {
    type Change = { pack?: number | null; inner?: number | null };
    const CASES: [string, number | null, number, string, number, Change, number, boolean?][] = [
      // [what, pack at open, figure, size it is for, its pieces at open, the change, stored, its own size changed]
      ["a box, nothing changed", 12, 47, "pack", 12, {}, 3.9167],
      ["a box, pack changed", 12, 47, "pack", 12, { pack: 24 }, 3.9167, true],
      ["a box, pack removed", 12, 47, "pack", 12, { pack: null }, 3.9167, true],
      ["a piece, nothing changed", 12, 3.92, "base", 1, {}, 3.92],
      ["a piece, pack changed", 12, 3.92, "base", 1, { pack: 24 }, 3.92],
      ["a piece, pack removed", 12, 3.92, "base", 1, { pack: null }, 3.92],
      ["a piece, pack added", null, 3, "base", 1, { pack: 12 }, 3],
      ["the one size of a product with no pack", null, 3, "pack", 1, {}, 3],
      ["an inner, pack changed", 12, 23.5, "inner", 6, { pack: 24 }, 3.9167],
      ["an inner, pack changed to the inner's size", 12, 23.5, "inner", 6, { pack: 6 }, 3.9167],
      ["an inner, pack removed", 12, 23.5, "inner", 6, { pack: null }, 3.9167],
      ["an inner, pack added", null, 23.5, "inner", 6, { pack: 12 }, 3.9167],
      ["an inner, resized", 12, 23.5, "inner", 6, { inner: 8 }, 3.9167, true],
      ["an inner, removed", 12, 23.5, "inner", 6, { inner: null }, 3.9167, true],
    ];
    const open = async (name: string, pack: number | null, change: Change) => {
      const p = await seed(name);
      await prisma.product.update({
        where: { id: p.id },
        data: { unitsPerBox: pack, pricePerUnit: 480 },
      });
      const inner = await prisma.productUnit.create({
        data: { tenantId, productId: p.id, label: "Inner", factorToBase: 6 },
      });
      if (change.pack !== undefined)
        await prisma.product.update({ where: { id: p.id }, data: { unitsPerBox: change.pack } });
      if (change.inner === null) await prisma.productUnit.delete({ where: { id: inner.id } });
      else if (change.inner)
        await prisma.productUnit.update({
          where: { id: inner.id },
          data: { factorToBase: change.inner },
        });
      return { id: p.id, inner: inner.id };
    };

    it.each(CASES)("%s", async (what, pack, figure, size, pieces, change, want, moved = false) => {
      expect(want).toBe(Math.round((figure / pieces) * 1e4) / 1e4); // master's figure
      const one = await open(`one ${what}`, pack, change);
      const listed = await open(`listed ${what}`, pack, change);
      const [before, after] = [await seed(`before ${what}`), await seed(`after ${what}`)];
      const fields = (p: typeof one) => ({
        unitCost: figure,
        per: size === "inner" ? p.inner : size,
        expectedFactor: pieces,
      });
      const neighbour = (id: string) => ({
        productId: id,
        unitCost: 12,
        per: "pack",
        expectedFactor: 5,
      });
      const items = [
        neighbour(before.id),
        { productId: listed.id, ...fields(listed) },
        neighbour(after.id),
      ];
      expect(await setCost(one.id, fields(one))).toMatchObject({ sizeChanged: moved });
      const list = await tenantCtx.run(tenantId, () =>
        inventory.bulkSetCostBasis({ items } as never, userId),
      );

      expect(list).toMatchObject({ updated: 3, rows: [], sizeChanged: moved ? [listed.id] : [] });
      for (const p of [before, after]) expect(await avg(p.id)).toBe(2.4);
      for (const p of [one, listed]) expect(await avg(p.id)).toBe(want);
    });

    // W-3902: the page saw no pack, so what it called a piece may be today's pack. Both doors ask before they store.
    it("the one size of a product with no pack, pack added: asked first, then stored as answered", async () => {
      const [one, listed] = [
        await open("one asked", null, { pack: 12 }),
        await open("listed asked", null, { pack: 12 }),
      ];
      const [before, after] = [await seed("before asked"), await seed("after asked")];
      const typed = { unitCost: 3, per: "pack", expectedFactor: 1 };
      const box = { unitCost: 12, per: "pack", expectedFactor: 5 };
      const question = { code: "COST_UNIT_CHECK", asTyped: 36, alt: 3, factor: 12 };

      await expect(setCost(one.id, typed)).rejects.toMatchObject({ response: question });
      const list = await tenantCtx.run(tenantId, () =>
        inventory.bulkSetCostBasis(
          {
            items: [
              { productId: before.id, ...box },
              { productId: listed.id, ...typed },
              { productId: after.id, ...box },
            ],
          } as never,
          userId,
        ),
      );
      expect(list).toMatchObject({
        updated: 2,
        rows: [{ productId: listed.id, ...question }],
        sizeChanged: [],
      });
      for (const p of [before, after]) expect(await avg(p.id)).toBe(2.4);
      for (const p of [one, listed]) {
        expect(await avg(p.id)).toBe(2);
        expect(await prisma.stockMovement.count({ where: { productId: p.id } })).toBe(0);
      }

      const confirmed = { ...typed, unitConfirmed: true };
      await setCost(one.id, confirmed);
      const answered = await tenantCtx.run(tenantId, () =>
        inventory.bulkSetCostBasis(
          { items: [{ productId: listed.id, ...confirmed }] } as never,
          userId,
        ),
      );
      expect(answered).toMatchObject({ updated: 1, rows: [] });
      for (const p of [one, listed]) expect(await avg(p.id)).toBe(3);
    });
  });
});
