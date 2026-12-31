/**
 * W-3632: a closed or cancelled purchase order can be reopened. The status after it comes from what was received; with
 * nothing received, a closed order (never a draft) is SENT again, and a cancelled one is SENT only when the supplier
 * was told (`sentAt`, or a delivered email whose status flip failed), else DRAFT. No stock and no money moves.
 * On master there is no reopen: POST purchase-orders/:id/reopen answers 404.
 *
 * Collected only by `jest.db.config.js`; `requireLocalDatabaseUrl()` refuses a non-local host. Throwaway `qa-*` tenant.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { _resetLockPoolForTests } from "../common/db-locks";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-3632: reopen a purchase order (real Postgres)", () => {
  let ctx: TenantContextService;
  let prisma: PrismaService;
  let inventory: InventoryService;
  const tenantIds: string[] = [];
  let tenantId = "";
  let userId = "";
  let supplierId = "";
  let productId = "";

  async function seedTenant(tag: string) {
    const slug = assertTestTenant(`qa-po-reopen-${tag}-${RUN}`, "inventory.po-reopen");
    const id = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    tenantIds.push(id);
    return { id, slug };
  }

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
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
    const t = await seedTenant("a");
    tenantId = t.id;
    userId = (
      await prisma.user.create({
        data: {
          email: `${t.slug}@example.invalid`,
          username: t.slug,
          role: "OPERATOR",
          tenantId,
        },
      })
    ).id;
    supplierId = (await prisma.supplier.create({ data: { name: "Acme Supply Co", tenantId } })).id;
    productId = (
      await prisma.product.create({
        data: { name: "Acme Widget", unit: "ea", pricePerUnit: 10, tenantId },
      })
    ).id;
  });

  afterAll(async () => {
    try {
      for (const id of tenantIds) {
        const where = { where: { tenantId: id } };
        /* eslint-disable no-await-in-loop */
        await prisma.emailDelivery.deleteMany(where);
        await prisma.stockLot.deleteMany(where);
        await prisma.stockMovement.deleteMany(where);
        await prisma.purchaseOrderReceiptLine.deleteMany({
          where: { receipt: { tenantId: id } },
        });
        await prisma.purchaseOrderReceipt.deleteMany(where);
        await prisma.purchaseOrderItem.deleteMany({ where: { po: { tenantId: id } } });
        await prisma.purchaseOrder.deleteMany(where);
        await prisma.product.deleteMany(where);
        await prisma.supplier.deleteMany(where);
        await prisma.user.deleteMany(where);
        await prisma.tenant.delete({ where: { id } });
        /* eslint-enable no-await-in-loop */
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error("W-3632 spec cleanup failed:", e);
    }
    await _resetLockPoolForTests();
    await prisma.$disconnect();
  });

  const run = <T>(fn: () => Promise<T>, tenant = tenantId) => ctx.run(tenant, fn);
  const row = (id: string) => prisma.purchaseOrder.findUniqueOrThrow({ where: { id } });
  const reopen = (id: string) => run(() => inventory.reopenPurchaseOrder(id));
  const receive = async (id: string, qty: number, line = 0) => {
    const items = await prisma.purchaseOrderItem.findMany({
      where: { poId: id },
      orderBy: { qtyOrdered: "desc" },
    });
    return run(() =>
      inventory.receivePurchaseOrder(
        id,
        { items: [{ itemId: items[line].id, receivedQty: qty }] },
        userId,
      ),
    );
  };
  const draft = (qtys = [10]) =>
    run(() =>
      inventory.createPurchaseOrder(
        { supplierId, items: qtys.map((qty) => ({ productId, qty, unitCost: 2 })) },
        userId,
      ),
    );
  const sent = async (qtys?: number[]) => {
    const po = await draft(qtys);
    await run(() => inventory.sendPurchaseOrder(po.id));
    return po;
  };
  const stock = async () => ({
    onHand: Number(
      (await prisma.product.findUniqueOrThrow({ where: { id: productId } })).currentStock,
    ),
    rows: await prisma.stockMovement.count({ where: { tenantId } }),
    lots: await prisma.stockLot.count({ where: { tenantId } }),
  });

  it.each([
    ["nothing received", [10], [], "SENT"],
    ["part received", [10], [[4, 0]], "PARTIAL"],
    ["one of two lines received in full", [10, 5], [[10, 0]], "PARTIAL"],
    ["a weighed line received in part", [1.2], [[0.4, 0]], "PARTIAL"],
    [
      "a weighed line received in full, in two parts",
      [1.2],
      [
        [0.4, 0],
        [0.8, 0],
      ],
      "RECEIVED",
    ],
    ["everything received", [10], [[10, 0]], "RECEIVED"],
  ] as Array<[string, number[], number[][], string]>)(
    "closed with %s: comes back as it was, no stock moves",
    async (_n, ordered, receipts, status) => {
      const po = await sent(ordered);
      // eslint-disable-next-line no-await-in-loop
      for (const [qty, line] of receipts) await receive(po.id, qty, line);
      await run(() => inventory.closePurchaseOrder(po.id));
      const before = await stock();
      expect((await reopen(po.id)).status).toBe(status);
      expect(await row(po.id)).toMatchObject({ status, closedAt: null, cancelledAt: null });
      expect(await stock()).toEqual(before);
    },
  );

  it("closed too early: after a reopen the rest is received", async () => {
    const po = await sent();
    await receive(po.id, 4);
    await run(() => inventory.closePurchaseOrder(po.id));
    await reopen(po.id);
    const { onHand } = await stock();
    expect((await receive(po.id, 6)).status).toBe("RECEIVED");
    expect((await stock()).onHand).toBe(onHand + 6);
  });

  it.each([
    ["a draft", false, null, "DRAFT"],
    ["a draft whose email failed", false, "FAILED", "DRAFT"],
    ["a draft whose email was delivered but whose status did not follow", false, "SENT", "SENT"],
    ["a sent order", true, null, "SENT"],
  ] as const)("cancelled as %s", async (_n, wasSent, email, status) => {
    const po = wasSent ? await sent() : await draft();
    if (email)
      await prisma.emailDelivery.create({
        data: {
          tenantId,
          kind: "PURCHASE_ORDER_SENT",
          toAddress: "orders@acme.test",
          entityType: "PurchaseOrder",
          entityId: po.id,
          status: email,
        },
      });
    await run(() => inventory.cancelPurchaseOrder(po.id));
    expect((await reopen(po.id)).status).toBe(status);
    expect(await row(po.id)).toMatchObject({ status, closedAt: null, cancelledAt: null });
  });

  it("cancelled after a send that kept no sent date and has no e-mail: a draft, and Mark as sent puts it right", async () => {
    const po = await sent();
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { sentAt: null } });
    await run(() => inventory.cancelPurchaseOrder(po.id));
    expect((await reopen(po.id)).status).toBe("DRAFT");
    expect((await run(() => inventory.sendPurchaseOrder(po.id))).status).toBe("SENT");
  });

  it("two people at once, then a third press: every answer is the open order", async () => {
    const po = await sent();
    await run(() => inventory.closePurchaseOrder(po.id));
    const both = await Promise.all([reopen(po.id), reopen(po.id)]);
    expect([...both, await reopen(po.id)].map((r) => r.status)).toEqual(["SENT", "SENT", "SENT"]);
  });

  it("a reopen while someone receives: the receipt is refused whole or booked whole", async () => {
    const po = await sent();
    await run(() => inventory.closePurchaseOrder(po.id));
    const { onHand } = await stock();
    const [, received] = await Promise.allSettled([reopen(po.id), receive(po.id, 4)]);
    const booked = received.status === "fulfilled";
    expect((await row(po.id)).status).toBe(booked ? "PARTIAL" : "SENT");
    expect((await stock()).onHand).toBe(onHand + (booked ? 4 : 0));
  });

  it("a cancelled draft with no lines is a draft again, not received", async () => {
    const po = await draft();
    await prisma.purchaseOrderItem.deleteMany({ where: { poId: po.id } });
    await run(() => inventory.cancelPurchaseOrder(po.id));
    expect((await reopen(po.id)).status).toBe("DRAFT");
  });

  it("another business gets a 404 and changes nothing", async () => {
    const other = await seedTenant("b");
    const po = await sent();
    await run(() => inventory.closePurchaseOrder(po.id));
    const e = await run(() => inventory.reopenPurchaseOrder(po.id), other.id).catch((x) => x);
    expect(e.getStatus()).toBe(404);
    expect((await row(po.id)).status).toBe("CLOSED");
  });
});
