/**
 * W-3429, real Postgres, throwaway `qa-*` tenants, made-up data. Rows whose note starts with the stock mark must not turn
 * a save that works today into a refusal. Rows without it refuse as before. DB lane.
 */
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { IdempotencyService } from "../common/idempotency.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { InventoryService } from "./inventory.service";
import { STOCK_MARK } from "./stock-mark";
import { applyStockMovements } from "./stock-movements";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
let seq = 0;

describeDb("W-3429 rows with the stock mark: real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let inventory: InventoryService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module = await Test.createTestingModule({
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
    inventory = module.get(InventoryService);
  }, 120_000);

  afterAll(async () => {
    const where = { tenantId: { in: tenantIds } };
    await prisma.auditLog.deleteMany({ where });
    await prisma.purchaseOrderItem.deleteMany({ where: { po: where } });
    await prisma.purchaseOrder.deleteMany({ where });
    await prisma.stockLot.deleteMany({ where });
    await prisma.stockMovement.deleteMany({ where });
    await prisma.product.deleteMany({ where });
    await prisma.supplier.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.$disconnect();
  }, 120_000);

  /** One product with `stock` pieces at 5.00 that no stock row explains (a gap in its ledger). */
  async function world(stock: number) {
    seq += 1;
    const slug = assertTestTenant(`qa-w3429-${RUN}-${seq}`, "stock-mark.db.spec.ts");
    const { id: tenantId } = await prisma.tenant.create({ data: { slug, name: `acme ${slug}` } });
    tenantIds.push(tenantId);
    const { id: userId } = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
    });
    const { id: productId } = await prisma.product.create({
      data: {
        tenantId,
        name: "Acme Widget",
        unit: "ea",
        pricePerUnit: 10,
        currentStock: stock,
        averageCost: 5,
        costingMethod: "AVCO",
      } as never,
    });
    const run = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
    return {
      run,
      productId,
      userId,
      tenantId,
      row: (
        type: "SALE" | "ADJUSTMENT" | "PURCHASE",
        quantity: number,
        notes: string | null = null,
        more: Record<string, unknown> = {},
      ) =>
        run(() =>
          prisma.tenantTransaction((tx) =>
            applyStockMovements(tx, tenantId, [
              {
                productId,
                type,
                quantity,
                average: "keep",
                notes,
                reference: "ORDER:made-up",
                performedById: userId,
                ...more,
              } as never,
            ]),
          ),
        ),
      product: async () => {
        const p = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
        return [Number(p.currentStock), Number(p.averageCost)];
      },
    };
  }
  type World = Awaited<ReturnType<typeof world>>;

  describe("a received purchase order is corrected", () => {
    async function receivedPo(w: World) {
      const supplier = await prisma.supplier.create({
        data: { name: "Acme Supply", tenantId: w.tenantId },
      });
      const po = await w.run(() =>
        inventory.createPurchaseOrder(
          { supplierId: supplier.id, items: [{ productId: w.productId, qty: 100, unitCost: 5 }] },
          w.userId,
        ),
      );
      await w.run(() => inventory.sendPurchaseOrder(po.id));
      const items = [{ itemId: po.items[0].id, receivedQty: 100 }];
      await w.run(() => inventory.receivePurchaseOrder(po.id, { items }, w.userId));
      return () =>
        w.run(() =>
          inventory.updatePurchaseOrder(
            po.id,
            {
              reapplyInventory: true,
              items: [{ id: po.items[0].id, productId: w.productId, qtyOrdered: 100, unitCost: 6 }],
            },
            w.userId,
          ),
        );
    }

    const pairs: [string, ...["SALE" | "ADJUSTMENT", number][]][] = [
      ["a return's pair", ["SALE", -3], ["ADJUSTMENT", 3]],
      ["a count's pair", ["SALE", 3], ["ADJUSTMENT", -3]],
      ["10 cut to 7, back to 10", ["SALE", 3], ["SALE", -3]],
    ];
    it.each(pairs)("after %s: saves", async (_name, ...rows) => {
      const w = await world(0);
      const correct = await receivedPo(w);
      for (const [type, qty] of rows) {
        // eslint-disable-next-line no-await-in-loop -- one after the other, as the sale's save writes them
        await w.row(type, qty, `${STOCK_MARK}3 pieces were already back`);
      }
      await correct(); // wrong: 409 PO_LOT_PARTIALLY_CONSUMED
      expect(await w.product()).toEqual([100, 6]);
    });

    it.each([
      ["a sale without a note", "SALE", null],
      ["an adjustment by hand with a note", "ADJUSTMENT", "Broken on the shelf"],
      ["a note that only names the mark", "ADJUSTMENT", `Was: ${STOCK_MARK}3`],
    ] as const)("after %s: refused as before", async (_name, type, notes) => {
      const w = await world(0);
      const correct = await receivedPo(w);
      await w.row(type, -3, notes);
      await expect(correct()).rejects.toMatchObject({
        response: { code: "PO_LOT_PARTIALLY_CONSUMED" },
      });
      expect(await w.product()).toEqual([97, 5]);
    });

    it("after an adjustment by hand without a note: saves, as before", async () => {
      const w = await world(0);
      const correct = await receivedPo(w);
      await w.row("ADJUSTMENT", -3);
      await correct();
      expect((await w.product())[0]).toBe(97);
    });
  });

  describe("an entry dated a week ago", () => {
    const effectiveDate = daysAgo(7).toISOString();
    const doors: [string, (w: World) => Promise<unknown>, number][] = [
      [
        "Quick Restock",
        (w) =>
          inventory.recordPurchase(
            { productId: w.productId, quantity: 50, unitCost: 6, effectiveDate } as never,
            w.userId,
          ),
        143,
      ],
      [
        "Adjust",
        (w) =>
          inventory.recordAdjustment(
            {
              productId: w.productId,
              quantity: 2,
              reason: "COUNT_CORRECTION",
              effectiveDate,
            } as never,
            w.userId,
          ),
        95,
      ],
      [
        "Set count",
        (w) =>
          inventory.countProduct(
            w.productId,
            {
              mode: "SET",
              reason: "COUNT_CORRECTION",
              parts: [{ unit: "ea", quantity: 80 }],
              effectiveDate,
            } as never,
            w.userId,
          ),
        80,
      ],
    ];

    it.each(doors)("%s, a gap in the ledger, only a marked row is newer: saves", async (...a) => {
      const [, press, stock] = a;
      const w = await world(90);
      await w.row("SALE", 3, `${STOCK_MARK}10 cut to 7`);
      await w.run(() => press(w)); // wrong: 409 INVENTORY_LEDGER_GAP
      expect((await w.product())[0]).toBe(stock);
    });

    it.each(doors)("%s, a gap, a marked and an ordinary row are newer: refused", async (...a) => {
      const w = await world(90);
      await w.row("SALE", 4, `${STOCK_MARK}10 cut to 6`);
      await w.row("SALE", -1);
      await expect(w.run(() => a[1](w))).rejects.toMatchObject({
        response: { code: "INVENTORY_LEDGER_GAP" },
      });
      expect((await w.product())[0]).toBe(93);
    });

    it("Quick Restock, no gap: the average is worked out again, 5.3571 and not 5.3497", async () => {
      const w = await world(0);
      const early = (n: number) => ({ effectiveAt: daysAgo(n) });
      await w.row("PURCHASE", 100, null, {
        unitCost: 5,
        average: { receive: 5 },
        ...early(30),
      });
      await w.row("SALE", -10, null, early(20));
      await w.row("SALE", 3, `${STOCK_MARK}10 cut to 7`);
      await w.run(() => doors[0][1](w));
      expect(await w.product()).toEqual([143, 5.3571]);
    });
  });
});
