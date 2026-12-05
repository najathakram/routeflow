/**
 * W-1482 PR A: same key books once, a different body on that key is 409, twins write one receipt, notes and supplier
 * reference are stored (B88), a keyless call mints `srv:`, and the movement carries its receipt line. Collected only by
 * `jest.db.config.js`. One throwaway `qa-w1482a-<run>` tenant (assertTestTenant); `afterAll` deletes what the run made.
 */
jest.mock("@anthropic-ai/sdk", () => ({
  __esModule: true,
  default: jest.fn(() => ({ messages: { create: jest.fn() } })),
}));
jest.mock("sharp", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    rotate: jest.fn().mockReturnThis(),
    jpeg: jest.fn().mockReturnThis(),
    toBuffer: jest.fn(),
  })),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-1482 PR A: the durable receipt writer (real Postgres)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let inventory: InventoryService;
  let tenantId: string;
  let userId: string;
  let supplierId: string;
  let seq = 0;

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
    const slug = assertTestTenant(`qa-w1482a-${RUN}`, "po-receipt-writer.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: `W1482A ${slug}` } })).id;
    userId = (
      await prisma.user.create({
        data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
      })
    ).id;
    supplierId = (await prisma.supplier.create({ data: { name: `Sup ${slug}`, tenantId } })).id;
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    if (tenantId) {
      const w = { where: { tenantId } };
      const poIds = (
        await prisma.purchaseOrder.findMany({ ...w, select: { id: true } }).catch(() => [])
      ).map((x) => x.id);
      await prisma.stockMovement.deleteMany(w).catch(swallow);
      await prisma.purchaseOrderReceiptLine.deleteMany(w).catch(swallow);
      await prisma.purchaseOrderReceipt.deleteMany(w).catch(swallow);
      await prisma.purchaseOrderItem.deleteMany({ where: { poId: { in: poIds } } }).catch(swallow);
      await prisma.purchaseOrder.deleteMany(w).catch(swallow);
      await prisma.stockLot.deleteMany(w).catch(swallow);
      await prisma.product.deleteMany(w).catch(swallow);
      await prisma.supplier.deleteMany(w).catch(swallow);
      await prisma.user.deleteMany(w).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  async function sentPo() {
    seq += 1;
    const product = await prisma.product.create({
      data: {
        tenantId,
        name: `P${seq} ${RUN}`,
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 0,
        averageCost: null,
        costingMethod: "AVCO",
      },
    });
    const po = await prisma.purchaseOrder.create({
      data: {
        tenantId,
        poNumber: `PO-W1482A-${RUN}-${seq}`,
        supplierId,
        status: "SENT",
        totalAmount: 40,
        items: {
          create: [{ tenantId, productId: product.id, qtyOrdered: 40, unitCost: 1, totalCost: 40 }],
        },
      },
      include: { items: true },
    });
    return { po, itemId: po.items[0].id, productId: product.id };
  }

  const receive = (poId: string, body: Record<string, unknown>, key?: string) =>
    ctx.run(tenantId, () => inventory.receivePurchaseOrder(poId, body, userId, key));
  const stockOf = async (productId: string) =>
    String((await prisma.product.findUniqueOrThrow({ where: { id: productId } })).currentStock);

  it("same idempotency key twice books stock once (master: +20 and 2 movements)", async () => {
    const { po, itemId, productId } = await sentPo();
    const body = { items: [{ itemId, receivedQty: 10 }] };
    await receive(po.id, body, "key-1");
    await receive(po.id, body, "key-1");
    expect(await stockOf(productId)).toBe("10");
    expect(await prisma.stockMovement.count({ where: { tenantId, productId } })).toBe(1);
    expect(await prisma.purchaseOrderReceipt.count({ where: { tenantId, poId: po.id } })).toBe(1);
  }, 60_000);

  it("same key with a different body is 409 IDEMPOTENCY_KEY_CONFLICT and writes nothing", async () => {
    const { po, itemId, productId } = await sentPo();
    await receive(po.id, { items: [{ itemId, receivedQty: 10 }] }, "key-2");
    const err: any = await receive(po.id, { items: [{ itemId, receivedQty: 5 }] }, "key-2").catch(
      (e) => e,
    );
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse().code).toBe("IDEMPOTENCY_KEY_CONFLICT");
    expect(await stockOf(productId)).toBe("10");
  }, 60_000);

  it("concurrent same-key receives write one receipt and stock +10 (guard)", async () => {
    const { po, itemId, productId } = await sentPo();
    const body = { items: [{ itemId, receivedQty: 10 }] };
    const results = await Promise.allSettled([
      receive(po.id, body, "key-3"),
      receive(po.id, body, "key-3"),
    ]);
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(await prisma.purchaseOrderReceipt.count({ where: { tenantId, poId: po.id } })).toBe(1);
    expect(await stockOf(productId)).toBe("10");
  }, 60_000);

  it("receive notes and supplier reference are stored on the receipt (B88)", async () => {
    const { po, itemId } = await sentPo();
    await receive(
      po.id,
      { items: [{ itemId, receivedQty: 10 }], notes: "two pallets", vendorReference: "SUP-77" },
      "key-4",
    );
    const r = await prisma.purchaseOrderReceipt.findFirstOrThrow({
      where: { tenantId, poId: po.id },
    });
    expect(r.notes).toBe("two pallets");
    expect(r.vendorReference).toBe("SUP-77");
    expect(r.receivedById).toBe(userId);
  }, 60_000);

  it("a keyless call still receives and mints a server key; the movement carries its receipt line", async () => {
    const { po, itemId, productId } = await sentPo();
    await receive(po.id, { items: [{ itemId, receivedQty: 10 }] });
    const r = await prisma.purchaseOrderReceipt.findFirstOrThrow({
      where: { tenantId, poId: po.id },
      include: { lines: true },
    });
    expect(r.idempotencyKey?.startsWith("srv:")).toBe(true);
    expect(r.lines).toHaveLength(1);
    const m = await prisma.stockMovement.findFirstOrThrow({ where: { tenantId, productId } });
    expect(m.receiptLineId).toBe(r.lines[0].id);
    expect(await stockOf(productId)).toBe("10");
  }, 60_000);

  it("damaged 2 of 10: stock and lot rise by 8, qtyReceived 10, the receipt line holds qtyDamaged 2", async () => {
    const { po, itemId, productId } = await sentPo();
    await receive(po.id, { items: [{ itemId, receivedQty: 10, damagedQty: 2 }] }, "dmg-1");
    expect(await stockOf(productId)).toBe("8");
    const item = await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: itemId } });
    expect(String(item.qtyReceived)).toBe("10");
    const line = await prisma.purchaseOrderReceiptLine.findFirstOrThrow({
      where: { tenantId, purchaseOrderItemId: itemId },
    });
    expect(String(line.qtyDamaged)).toBe("2");
    const lot = await prisma.stockLot.findFirstOrThrow({ where: { tenantId, productId } });
    expect(String(lot.qty)).toBe("8");
  }, 60_000);

  it("damaged above arriving is 400 and writes nothing", async () => {
    const { po, itemId, productId } = await sentPo();
    await expect(
      receive(po.id, { items: [{ itemId, receivedQty: 10, damagedQty: 11 }] }, "dmg-2"),
    ).rejects.toMatchObject({ status: 400 });
    expect(await stockOf(productId)).toBe("0");
    expect(await prisma.purchaseOrderReceipt.count({ where: { tenantId, poId: po.id } })).toBe(0);
  }, 60_000);

  it("PO edit after a damaged receipt re-applies accepted only (no 400, no re-post of the damaged pieces)", async () => {
    const { po, itemId, productId } = await sentPo();
    await receive(po.id, { items: [{ itemId, receivedQty: 10, damagedQty: 2 }] }, "dmg-3");
    await ctx.run(tenantId, () =>
      inventory.updatePurchaseOrder(
        po.id,
        {
          reapplyInventory: true,
          items: [{ id: itemId, productId, qtyOrdered: 40, unitCost: 2 }],
        } as never,
        userId,
      ),
    );
    expect(await stockOf(productId)).toBe("8");
  }, 60_000);

  it("0 arriving with damaged above 0 is 400 (damage is never silently dropped)", async () => {
    const { po, itemId, productId } = await sentPo();
    await expect(
      receive(po.id, { items: [{ itemId, receivedQty: 0, damagedQty: 2 }] }, "dmg-4"),
    ).rejects.toMatchObject({ status: 400 });
    expect(await stockOf(productId)).toBe("0");
    expect(await prisma.purchaseOrderReceipt.count({ where: { tenantId, poId: po.id } })).toBe(0);
  }, 60_000);

  it("a whole-pack lot line: 12 arrive, 2 damaged, stock and lot take 10", async () => {
    const { po, itemId, productId } = await sentPo();
    await prisma.purchaseOrderItem.update({
      where: { id: itemId },
      data: { packSize: 12, qtyOrdered: 24, unitCost: 5, totalCost: 120 },
    });
    await receive(po.id, { items: [{ itemId, receivedQty: 12, damagedQty: 2 }] }, "dmg-5");
    expect(await stockOf(productId)).toBe("10");
    const lot = await prisma.stockLot.findFirstOrThrow({ where: { tenantId, productId } });
    expect(String(lot.qty)).toBe("10");
  }, 60_000);

  it("receipts history after a damaged receive lists this PO's rows only (another supplier's row with the PO number stays out)", async () => {
    const { po, itemId, productId } = await sentPo();
    await receive(po.id, { items: [{ itemId, receivedQty: 10, damagedQty: 2 }] }, "dmg-6");
    const other = await prisma.supplier.create({
      data: { tenantId, name: `Other ${RUN}-${seq}` },
    });
    await prisma.stockMovement.create({
      data: {
        tenantId,
        productId,
        type: "PURCHASE",
        quantity: 5,
        unitCost: 1,
        reference: po.poNumber,
        supplierId: other.id,
        performedById: userId,
      },
    });
    const view = await ctx.run(tenantId, () => inventory.getPurchaseOrder(po.id));
    const rows = (view as { receipts: Array<{ quantity: number }> }).receipts;
    expect(rows).toHaveLength(1);
    expect(rows[0].quantity).toBe(8);
  }, 60_000);
});
