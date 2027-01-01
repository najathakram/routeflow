/**
 * W-3632 part 2: more than ordered can be received (the line says what the page showed as received), and a draft can be received.
 * Extra pieces go through the same writer as any receipt, so stock, average cost and the lot follow. The order keeps
 * what was ordered; the supplier's bill may then be for what arrived.
 * On master: 12 of 10 is a 400, 2 more on a fully received order is a 400, a draft is a 400, a bill for 12 is a 409.
 *
 * Collected only by `jest.db.config.js`; `requireLocalDatabaseUrl()` refuses a non-local host. Throwaway `qa-*` tenant.
 */
jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));
jest.mock("sharp", () => ({ __esModule: true, default: jest.fn() }));

import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { billLinesFromPO } from "@routeflow/pricing";
import { InventoryService } from "./inventory.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { StorageService } from "../storage/storage.service";
import { ProductAliasService } from "../import/product-alias.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { _resetLockPoolForTests } from "../common/db-locks";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-3632: receive more than ordered, or on a draft (real Postgres)", () => {
  let ctx: TenantContextService;
  let prisma: PrismaService;
  let inventory: InventoryService;
  let bills: VendorBillsService;
  let tenantId = "";
  let userId = "";
  let supplierId = "";

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        VendorBillsService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
        { provide: PlatformConfigService, useValue: {} },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: DuplicateMatchService,
          useValue: {
            normalizeNumber: (raw: string) => raw ?? "",
            findVendorBillDuplicate: jest.fn().mockResolvedValue(null),
            findScanDuplicate: jest.fn().mockResolvedValue(null),
          },
        },
        { provide: StorageService, useValue: {} },
        { provide: ProductAliasService, useValue: { resolveMany: jest.fn(), learn: jest.fn() } },
      ],
    }).compile();
    inventory = module.get(InventoryService);
    bills = module.get(VendorBillsService);
    const slug = assertTestTenant(`qa-po-more-${RUN}`, "inventory.po-receive-more");
    tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    userId = (
      await prisma.user.create({
        data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
      })
    ).id;
    supplierId = (await prisma.supplier.create({ data: { name: "Acme Supply Co", tenantId } })).id;
  });

  afterAll(async () => {
    const where = { where: { tenantId } };
    try {
      await prisma.vendorBillItem.deleteMany({ where: { vendorBill: { tenantId } } });
      await prisma.vendorBill.deleteMany(where);
      await prisma.stockLot.deleteMany(where);
      await prisma.stockMovement.deleteMany(where);
      await prisma.purchaseOrderReceiptLine.deleteMany({ where: { receipt: { tenantId } } });
      await prisma.purchaseOrderReceipt.deleteMany(where);
      await prisma.purchaseOrderItem.deleteMany({ where: { po: { tenantId } } });
      await prisma.purchaseOrder.deleteMany(where);
      await prisma.productUnit.deleteMany(where);
      await prisma.product.deleteMany(where);
      await prisma.supplier.deleteMany(where);
      await prisma.user.deleteMany(where);
      await prisma.tenant.delete({ where: { id: tenantId } });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error("W-3632 spec cleanup failed:", e);
    }
    await _resetLockPoolForTests();
    await prisma.$disconnect();
  });

  const run = <T>(fn: () => Promise<T>) => ctx.run(tenantId, fn);
  /** Every order is on its own new product, so stock figures start at 0. */
  const order = async (opts: { lines?: object[]; send?: boolean; product?: object } = {}) => {
    const { id: productId } = await prisma.product.create({
      data: {
        name: `Acme Widget ${randomUUID().slice(0, 6)}`,
        unit: "ea",
        pricePerUnit: 10,
        tenantId,
        ...opts.product,
      },
    });
    const po = await run(() =>
      inventory.createPurchaseOrder(
        {
          supplierId,
          items: (opts.lines ?? [{ qty: 10, unitCost: 2 }]).map((l) => ({ productId, ...l })),
        } as never,
        userId,
      ),
    );
    if (opts.send !== false) await run(() => inventory.sendPurchaseOrder(po.id));
    return { id: po.id as string, productId };
  };
  const row = (id: string) =>
    prisma.purchaseOrder.findUniqueOrThrow({
      where: { id },
      include: { items: { orderBy: { qtyOrdered: "desc" } } },
    });
  const receive = async (
    id: string,
    qty: number,
    body: { over?: true; seen?: number; damagedQty?: number; line?: number; key?: string } = {},
  ) => {
    const { items } = await row(id);
    const { line = 0, key, damagedQty, over, seen } = body;
    const item = {
      itemId: items[line].id,
      receivedQty: qty,
      ...(damagedQty ? { damagedQty } : {}),
      ...(over ? { receivedBefore: seen ?? Number(items[line].qtyReceived) } : {}),
    };
    return run(() =>
      inventory.receivePurchaseOrder(id, { items: [item] }, userId, key),
    ) as Promise<{ status: string }>;
  };
  const stock = async (productId: string) => {
    const p = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
    const where = { where: { productId } };
    return {
      onHand: Number(p.currentStock),
      average: Number(p.averageCost ?? 0),
      rows: (await prisma.stockMovement.findMany(where)).map((m) => [
        m.type,
        Number(m.quantity),
        Number(m.unitCost),
      ]),
      lots: (await prisma.stockLot.findMany(where)).map((l) => [
        Number(l.qty),
        Number(l.remainingQty),
        Number(l.unitCost),
      ]),
    };
  };
  const bill = (poId: string, items: object[]) =>
    run(() =>
      bills.create({ supplierId, billDate: "2026-12-01", purchaseOrderId: poId, items } as never),
    ) as Promise<{ id: string; totalOwed: unknown }>;
  const pieces = (productId: string, qty: number) => ({
    ...{ productId, qty },
    description: "Acme",
    unitCost: 2,
  });
  const received = async (poId: string) =>
    (await run(() => bills.getPoReconciliation(poId))).rows.map((r) => r.received);

  it("ordered 10 at 2.00, 12 arrive: stock +12, received 12 of 10, the order itself stays 10 and 20.00", async () => {
    const po = await order();
    expect((await receive(po.id, 12, { over: true })).status).toBe("RECEIVED");
    const after = await row(po.id);
    expect(Number(after.items[0].qtyReceived)).toBe(12);
    expect(Number(after.items[0].qtyOrdered)).toBe(10);
    expect(Number(after.totalAmount)).toBe(20);
    expect(await stock(po.productId)).toEqual({
      onHand: 12,
      average: 2,
      rows: [["PURCHASE", 12, 2]],
      lots: [[12, 12, 2]],
    });
  });

  it("the stock written for 12 of 10 is the stock written for 12 of 12", async () => {
    const [more, exact] = [await order(), await order({ lines: [{ qty: 12, unitCost: 2 }] })];
    await receive(more.id, 12, { over: true });
    await receive(exact.id, 12);
    expect(await stock(more.productId)).toEqual(await stock(exact.productId));
  });

  it("fully received, 2 more arrive: stock +2, still RECEIVED", async () => {
    const po = await order();
    await receive(po.id, 10);
    expect((await receive(po.id, 2, { over: true })).status).toBe("RECEIVED");
    expect((await stock(po.productId)).onHand).toBe(12);
  });

  it.each([
    [4, undefined, "PARTIAL"],
    [10, undefined, "RECEIVED"],
    [12, true, "RECEIVED"],
  ] as const)("a draft of 10, %s arrive: booked, never marked sent", async (qty, over, to) => {
    const po = await order({ send: false });
    expect((await receive(po.id, qty, over ? { over } : {})).status).toBe(to);
    expect((await stock(po.productId)).onHand).toBe(qty);
    expect((await row(po.id)).sentAt).toBeNull();
  });

  it("an older page (no figure) gets the answer it always got, and nothing is written", async () => {
    const po = await order();
    await expect(receive(po.id, 12)).rejects.toThrow(/only 10 outstanding/);
    await receive(po.id, 10);
    await expect(receive(po.id, 2)).rejects.toThrow("PO is already fully received");
    expect((await stock(po.productId)).onHand).toBe(10);
  });

  it.each([
    ["pieces, weighed", { lines: [{ qty: 1.2, unitCost: 3.5 }] }, 1.234, {}, 1.234],
    ["some of the more is damaged", {}, 12, { damagedQty: 3 }, 9],
    [
      "a case line",
      { lines: [{ packSize: 12, caseCost: 60, cases: 1 }], product: { unitsPerBox: 12 } },
      14,
      {},
      14,
    ],
    [
      "one of two lines of the same product",
      {
        lines: [
          { qty: 10, unitCost: 2 },
          { qty: 5, unitCost: 2 },
        ],
      },
      6,
      { line: 1 },
      6,
    ],
  ] as Array<[string, object, number, object, number]>)(
    "%s: stock takes what was accepted",
    async (_n, opts, qty, body, onHand) => {
      const po = await order(opts);
      await receive(po.id, qty, { ...body, over: true });
      expect((await stock(po.productId)).onHand).toBe(onHand);
    },
  );

  it("two people confirm the same delivery from pages opened before it: booked once", async () => {
    const po = await order();
    await receive(po.id, 12, { over: true, seen: 0 });
    await receive(po.id, 12, { over: true, seen: 0 }).catch(() => undefined);
    expect((await stock(po.productId)).onHand).toBe(12);
    // the refreshed page shows 12 received; confirmed again, it is a second delivery
    await receive(po.id, 12, { over: true, seen: 12 });
    expect((await stock(po.productId)).onHand).toBe(24);
  });

  it("one line over, one exactly as ordered, confirmed twice: neither line doubles", async () => {
    const po = await order({
      lines: [
        { qty: 10, unitCost: 2 },
        { qty: 10, unitCost: 3 },
      ],
    });
    const { items } = await row(po.id);
    const both = () =>
      run(() =>
        inventory.receivePurchaseOrder(
          po.id,
          {
            items: [
              { itemId: items[0].id, receivedQty: 12, receivedBefore: 0 },
              { itemId: items[1].id, receivedQty: 10 },
            ],
          },
          userId,
        ),
      );
    await both();
    await both().catch(() => undefined);
    expect((await row(po.id)).items.map((i) => Number(i.qtyReceived)).sort()).toEqual([10, 12]);
    expect((await stock(po.productId)).onHand).toBe(22);
  });

  describe("a product that comes in boxes, a line that names neither a pack nor a unit", () => {
    const boxed = { unitsPerBox: 24 };
    const perBox = [{ qty: 10, unitCost: 48 }];
    const flag = async (id: string) => {
      const { items } = await run(() => inventory.getPurchaseOrder(id));
      expect(items[0].product).not.toHaveProperty("units");
      return (items[0] as { unitUnknown?: boolean }).unitUnknown;
    };
    /** Nothing above the order, in master's words, before and after what was ordered came; the page is told. */
    const staysAtOrder = async (
      po: { id: string; productId: string },
      counts = [120, 240, 264],
    ) => {
      const before = await stock(po.productId);
      for (const qty of counts)
        await expect(receive(po.id, qty, { over: true })).rejects.toThrow(
          /only 10 outstanding on .* \(ordered 10, already received 0\)\. If the PO was raised in boxes/,
        );
      expect(await stock(po.productId)).toEqual(before);
      expect(await flag(po.id)).toBe(true);
      expect((await receive(po.id, 10)).status).toBe("RECEIVED");
      await expect(receive(po.id, 110, { over: true })).rejects.toThrow(/only 0 outstanding/);
      expect((await stock(po.productId)).onHand).toBe(before.onHand + 10);
    };
    /** The order raised from a supplier bill of today. */
    const raised = async (item: object) => {
      const { id: productId } = await prisma.product.create({
        data: {
          name: `Acme Boxed ${randomUUID().slice(0, 6)}`,
          unit: "ea",
          pricePerUnit: 10,
          tenantId,
          ...boxed,
        },
      });
      const saved = (await run(() =>
        bills.create({
          supplierId,
          billDate: "2026-12-01",
          createPurchaseOrder: true,
          items: [{ productId, description: "Acme", ...item }],
        } as never),
      )) as unknown as { purchaseOrderId: string };
      await run(() => inventory.sendPurchaseOrder(saved.purchaseOrderId));
      return { id: saved.purchaseOrderId, productId };
    };

    it.each([
      ["no average cost", {}],
      ["an average of 48.00", { currentStock: 100, averageCost: 48 }],
      ["an average of 2.00", { currentStock: 100, averageCost: 2 }],
    ])("10 at 48.00, box of 24, %s: never pieces at a box price", async (_n, cost) =>
      staysAtOrder(await order({ lines: perBox, product: { ...boxed, ...cost } })),
    );

    it("an order raised today from a supplier bill without a case size", async () =>
      staysAtOrder(await raised({ qty: 10, unitCost: 48 })));

    it("the product got its box size after the order", async () => {
      const po = await order({ lines: perBox });
      await prisma.product.update({ where: { id: po.productId }, data: boxed });
      await staysAtOrder(po);
    });

    it("the product's box is a selling unit, not the pack column", async () => {
      const po = await order({ lines: perBox });
      await prisma.productUnit.create({
        data: { tenantId, productId: po.productId, label: "Case", factorToBase: 24 },
      });
      await staysAtOrder(po);
    });

    /** The whole order as the edit form sends it: a line without a pack goes at the product's box of 24. */
    const save = async (id: string, change: object, retyped: Record<string, object>) => {
      const { items } = await row(id);
      const sent = items.map((i) => ({
        ...{ id: i.id, productId: i.productId, packSize: 24, cases: 0 },
        ...{ loosePieces: Number(i.qtyOrdered), caseCost: Number(i.unitCost) * 24 },
        ...retyped[i.productId],
      }));
      await run(() =>
        inventory.updatePurchaseOrder(id, { ...change, items: sent } as never, userId),
      );
    };

    it("an edit of only the other line leaves it as it was: 120 refused, stock unmoved", async () => {
      const other = await order({ product: boxed });
      const po = await order({
        lines: [...perBox, { productId: other.productId, qty: 5, unitCost: 2 }],
      });
      await prisma.product.update({ where: { id: po.productId }, data: boxed });
      await save(po.id, {}, { [other.productId]: { loosePieces: 6 } });
      const { items } = await row(po.id);
      expect(items.map((i) => Number(i.qtyOrdered))).toEqual([10, 6]);
      expect(items[0]).toMatchObject({ packSize: null });
      expect([Number(items[0].unitCost), Number(items[0].totalCost)]).toEqual([48, 480]);
      await expect(receive(po.id, 120, { over: true })).rejects.toThrow(/only 10 outstanding/);
      expect((await stock(po.productId)).onHand).toBe(0);
    });

    it("only the supplier of a received order is changed: 110 more refused", async () => {
      const po = await order({ lines: perBox });
      await receive(po.id, 10);
      await prisma.product.update({ where: { id: po.productId }, data: boxed });
      const to = await prisma.supplier.create({ data: { name: "Acme Two", tenantId } });
      await save(po.id, { supplierId: to.id, reapplyInventory: true }, {});
      expect((await row(po.id)).supplierId).toBe(to.id);
      await expect(receive(po.id, 110, { over: true })).rejects.toThrow(/only 0 outstanding/);
      expect(await stock(po.productId)).toMatchObject({ onHand: 10, average: 48 });
    });

    it("+5% on the picked line, or any save that does not say a cost was typed: 50.40, 504.00, no pack, 120 refused", async () => {
      const po = await order({ lines: perBox });
      await prisma.product.update({ where: { id: po.productId }, data: boxed });
      await save(po.id, {}, { [po.productId]: { caseCost: 1209.6 } });
      const line = (await row(po.id)).items[0];
      expect(line).toMatchObject({ packSize: null });
      expect([Number(line.unitCost), Number(line.totalCost)]).toEqual([50.4, 504]);
      await expect(receive(po.id, 120, { over: true })).rejects.toThrow(/only 10 outstanding/);
      expect((await stock(po.productId)).onHand).toBe(0);
    });

    it("+5% on a line that states its pack: still 24, 2.10 a piece, 504.00, and takes 264", async () => {
      const po = await order({
        lines: [{ packSize: 24, caseCost: 48, cases: 10 }],
        product: boxed,
      });
      await save(po.id, {}, { [po.productId]: { caseCost: 50.4, cases: 10, loosePieces: 0 } });
      const line = (await row(po.id)).items[0];
      expect(line).toMatchObject({ packSize: 24 });
      expect([Number(line.unitCost), Number(line.totalCost)]).toEqual([2.1, 504]);
      await receive(po.id, 264, { over: true });
      expect(await stock(po.productId)).toMatchObject({ onHand: 264, average: 2.1 });
    });

    it("its cost retyped as 10 boxes at 48.00: it stores the pack and takes 264 pieces at 2.00", async () => {
      const po = await order({ lines: perBox, product: boxed });
      await save(
        po.id,
        {},
        { [po.productId]: { caseCost: 48, cases: 10, loosePieces: 0, packStated: true } },
      );
      expect((await row(po.id)).items[0]).toMatchObject({ packSize: 24 });
      await receive(po.id, 264, { over: true });
      expect(await stock(po.productId)).toMatchObject({ onHand: 264, average: 2 });
    });

    it("takes more: typed in boxes on the form, or raised from a bill line that names its unit", async () => {
      const form = await order({
        lines: [{ packSize: 24, caseCost: 48, cases: 10 }],
        product: boxed,
      });
      const named = await raised({ qty: 240, unitCost: 2, unitLabel: "piece" });
      for (const po of [form, named]) {
        expect(await flag(po.id)).toBe(false);
        await receive(po.id, 264, { over: true });
        expect(await stock(po.productId)).toMatchObject({ onHand: 264, average: 2 });
      }
    });
  });

  it("a quantity the column cannot hold (a barcode in the field) is a 400, not a crash", async () => {
    const po = await order();
    await expect(receive(po.id, 12345678905, { over: true })).rejects.toMatchObject({
      status: 400,
    });
  });

  it("a retry with the same key books once; the same key without the figure is another request", async () => {
    const po = await order();
    const key = `k-${randomUUID()}`;
    await receive(po.id, 12, { over: true, key });
    await receive(po.id, 12, { over: true, seen: 0, key });
    expect((await stock(po.productId)).onHand).toBe(12);
    await expect(receive(po.id, 12, { key })).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    [4, "PARTIAL"],
    [10, "RECEIVED"],
  ])(
    "the supplier email lands after %s of a draft were received: stamped as sent, stays %s",
    async (qty, status) => {
      const po = await order({ send: false });
      await receive(po.id, qty);
      expect((await run(() => inventory.sendPurchaseOrder(po.id))).status).toBe(status);
      expect((await row(po.id)).sentAt).not.toBeNull();
      await expect(run(() => inventory.sendPurchaseOrder(po.id))).rejects.toThrow(/Only DRAFT/);
    },
  );

  it("a draft received and then closed is not marked sent", async () => {
    const po = await order({ send: false });
    await receive(po.id, 4);
    await run(() => inventory.closePurchaseOrder(po.id));
    await expect(run(() => inventory.sendPurchaseOrder(po.id))).rejects.toThrow(/Only DRAFT/);
  });

  it("closed and reopened after 12 of 10: RECEIVED; after 4 with 1 damaged: PARTIAL, and 6 more finish it", async () => {
    const [more, damaged] = [await order(), await order()];
    await receive(more.id, 12, { over: true });
    await receive(damaged.id, 4, { damagedQty: 1 });
    const again = async (id: string) => {
      await run(() => inventory.closePurchaseOrder(id));
      return (await run(() => inventory.reopenPurchaseOrder(id))).status;
    };
    expect([await again(more.id), await again(damaged.id)]).toEqual(["RECEIVED", "PARTIAL"]);
    expect((await stock(damaged.productId)).onHand).toBe(3);
    expect((await receive(damaged.id, 6)).status).toBe("RECEIVED");
    expect((await stock(damaged.productId)).onHand).toBe(9);
  });

  it("closed with a live bill and reopened: the bill stays linked, a second is refused until it is voided", async () => {
    const po = await order();
    const first = await bill(po.id, [pieces(po.productId, 10)]);
    await run(() => inventory.closePurchaseOrder(po.id));
    expect((await run(() => inventory.reopenPurchaseOrder(po.id))).status).toBe("SENT");
    await expect(bill(po.id, [pieces(po.productId, 10)])).rejects.toMatchObject({
      response: { code: "PO_ALREADY_BILLED" },
    });
    await receive(po.id, 12, { over: true });
    expect((await stock(po.productId)).onHand).toBe(12);
    await run(() => bills.voidBill(first.id, userId));
    expect(Number((await bill(po.id, [pieces(po.productId, 12)])).totalOwed)).toBe(24);
    expect((await stock(po.productId)).onHand).toBe(12);
  });

  it("editing after 12 of 10: saves as it is, at 11, and with a new cost; below 10 is refused", async () => {
    const po = await order();
    await receive(po.id, 12, { over: true });
    const { items } = await row(po.id);
    const save = (qtyOrdered: number, unitCost: number, reapplyInventory: boolean) =>
      run(() =>
        inventory.updatePurchaseOrder(
          po.id,
          {
            reapplyInventory,
            items: [{ id: items[0].id, productId: po.productId, qtyOrdered, unitCost }],
          } as never,
          userId,
        ),
      );
    await save(10, 2, false);
    await expect(save(9, 2, false)).rejects.toThrow(/Cannot lower/);
    await save(10, 3, true);
    expect(await stock(po.productId)).toMatchObject({ onHand: 12, average: 3 });
    await save(11, 3, false);
    expect((await row(po.id)).status).toBe("RECEIVED");
  });

  it("the bill follows what arrived: 13 is refused, 12 at 2.00 saves at 24.00, received reads 24.00", async () => {
    const po = await order();
    await receive(po.id, 12, { over: true });
    expect(await received(po.id)).toEqual([{ qty: 12, value: 24 }]);
    await expect(bill(po.id, [pieces(po.productId, 13)])).rejects.toMatchObject({
      response: { code: "BILL_EXCEEDS_PO" },
    });
    const saved = await bill(po.id, [pieces(po.productId, 12)]);
    expect(Number(saved.totalOwed)).toBe(24);
    await run(() => bills.update(saved.id, { items: [pieces(po.productId, 11)] } as never));
    await run(() => bills.update(saved.id, { items: [pieces(po.productId, 12)] } as never));
    expect((await run(() => bills.getPoReconciliation(po.id))).totals).toMatchObject({
      billed: 24,
      variance: 0,
    });
  });

  it("a case of 12 for 60.00, 14 arrive: the bill fills 70.00 and saves", async () => {
    const po = await order({
      lines: [{ packSize: 12, caseCost: 60, cases: 1 }],
      product: { unitsPerBox: 12 },
    });
    await receive(po.id, 14, { over: true });
    const lines = billLinesFromPO(
      (await row(po.id)).items.map((i) => ({
        ...i,
        qtyOrdered: Number(i.qtyOrdered),
        qtyReceived: Number(i.qtyReceived),
        unitCost: Number(i.unitCost),
        totalCost: Number(i.totalCost),
      })),
    );
    expect(lines).toMatchObject([{ qty: 1, unitCost: 70, packSize: 14 }]);
    const { productId, qty, unitCost, packSize, unitLabel } = lines[0];
    const saved = await bill(po.id, [
      { productId, qty, unitCost, packSize, unitLabel, description: "Acme" },
    ]);
    expect(Number(saved.totalOwed)).toBe(70);
    expect(await received(po.id)).toEqual([{ qty: 14, value: 70 }]);
  });
});
