/**
 * B1520 (SA-1324 option A): a PO receive whose entries name one line twice posted stock once per entry,
 * while the line's qtyReceived was overwritten from the read taken before the loop. Line A ordered 10,
 * `[{A, 8}, {A, 8}]` answered 200 with stock +16, two movements and qtyReceived 8, so 6 more could still
 * be received against "2 outstanding". Real Postgres: the receive runs in its real transaction.
 *
 *  1. The same line id twice: 400 naming the product and the PO; nothing written.
 *  2. A line id, then the same line's productId: the same 400; nothing written.
 *  3. A productId alone on a PO with two lines of it: 400 asking which line; nothing written.
 *  4. Control: two different lines receive, stock and qtyReceived move once each, the PO is PARTIAL.
 *  5. Two serial receives of 4 make qtyReceived 8 (the increment path); a third 4 is the over-receipt 400.
 *
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`). One throwaway `qa-b1520-<run>` tenant
 * (assertTestTenant); `afterAll` deletes what the run created, in FK order.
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

describeDb("B1520 — a PO receive naming one line twice (real Postgres)", () => {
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

    const slug = assertTestTenant(`qa-b1520-${RUN}`, "b1520-po-receive-repeat.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: `B1520 ${slug}` } })).id;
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
      await prisma.purchaseOrderItem.deleteMany({ where: { poId: { in: poIds } } }).catch(swallow);
      await prisma.purchaseOrder.deleteMany(w).catch(swallow);
      await prisma.stockLot.deleteMany(w).catch(swallow);
      await prisma.stockMovement.deleteMany(w).catch(swallow);
      await prisma.product.deleteMany(w).catch(swallow);
      await prisma.supplier.deleteMany(w).catch(swallow);
      await prisma.user.deleteMany(w).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  const mkProduct = async (tag: string) =>
    (
      await prisma.product.create({
        data: {
          tenantId,
          name: `${tag} ${RUN}`,
          unit: "ea",
          pricePerUnit: 10,
          currentStock: 0,
          averageCost: null,
          costingMethod: "AVCO",
        },
      })
    ).id;

  /** A SENT PO with one line per product id given (a repeated id makes two lines of one product). */
  async function sentPo(productIds: string[]) {
    seq += 1;
    const po = await prisma.purchaseOrder.create({
      data: {
        tenantId,
        poNumber: `PO-B1520-${RUN}-${seq}`,
        supplierId,
        status: "SENT",
        totalAmount: 20 * productIds.length,
        items: {
          create: productIds.map((productId) => ({
            tenantId,
            productId,
            qtyOrdered: 10,
            unitCost: 2,
            totalCost: 20,
          })),
        },
      },
      include: { items: { orderBy: { id: "asc" } } },
    });
    return po;
  }

  const receive = (poId: string, items: unknown[]) =>
    ctx.run(tenantId, () => inventory.receivePurchaseOrder(poId, { items }, userId));

  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => ({ status: 200, message: "" }),
      (e: any) => ({
        status: typeof e?.getStatus === "function" ? e.getStatus() : `raw ${e?.constructor?.name}`,
        message: String(e?.getResponse?.()?.message ?? e?.message ?? ""),
      }),
    );

  /** Stock, movements and each line's qtyReceived, as plain strings and numbers. */
  async function state(poId: string, productIds: string[]) {
    const products = await prisma.product.findMany({
      where: { id: { in: productIds } },
      select: { id: true, currentStock: true },
    });
    const lines = await prisma.purchaseOrderItem.findMany({
      where: { poId },
      orderBy: { id: "asc" },
      select: { qtyReceived: true },
    });
    const po = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: poId } });
    return {
      stock: productIds.map((id) => String(products.find((p) => p.id === id)?.currentStock)),
      movements: await prisma.stockMovement.count({
        where: { tenantId, productId: { in: productIds } },
      }),
      qtyReceived: lines.map((l) => String(l.qtyReceived)),
      poStatus: po.status,
    };
  }

  it("1. REG-B1520: the same line id twice is a 400 naming the product and the PO, and writes nothing", async () => {
    const p = await mkProduct("one");
    const po = await sentPo([p]);
    const A = po.items[0].id;
    const r = await outcome(
      receive(po.id, [
        { itemId: A, receivedQty: 8 },
        { itemId: A, receivedQty: 8 },
      ]),
    );
    // master: 200, stock 16, 2 movements, qtyReceived 8, PARTIAL
    expect({ status: r.status, ...(await state(po.id, [p])) }).toEqual({
      status: 400,
      stock: ["0"],
      movements: 0,
      qtyReceived: ["0"],
      poStatus: "SENT",
    });
    expect(r.message).toContain(`one ${RUN}`);
    expect(r.message).toContain(po.poNumber);
  }, 60_000);

  it("2. REG-B1520: a line id, then the same line's productId, is the same 400 and writes nothing", async () => {
    const p = await mkProduct("two-a");
    const q = await mkProduct("two-b");
    const po = await sentPo([p, q]);
    const A = po.items.find((i) => i.productId === p)!.id;
    const r = await outcome(
      receive(po.id, [
        { itemId: A, receivedQty: 4 },
        { productId: p, receivedQty: 4 },
      ]),
    );
    // master: 200, stock 8, 2 movements, qtyReceived 4
    expect({ status: r.status, ...(await state(po.id, [p, q])) }).toEqual({
      status: 400,
      stock: ["0", "0"],
      movements: 0,
      qtyReceived: ["0", "0"],
      poStatus: "SENT",
    });
  }, 60_000);

  it("3. REG-B1520: a productId alone on a PO with two lines of it is a 400 asking which line", async () => {
    const p = await mkProduct("three");
    const po = await sentPo([p, p]);
    const r = await outcome(receive(po.id, [{ productId: p, receivedQty: 3 }]));
    // master: 200 and the first line +3
    expect({ status: r.status, ...(await state(po.id, [p])) }).toEqual({
      status: 400,
      stock: ["0"],
      movements: 0,
      qtyReceived: ["0", "0"],
      poStatus: "SENT",
    });
    expect(r.message).toContain("more than one line");
  }, 60_000);

  it("4. control: two different lines receive once each and the PO is PARTIAL", async () => {
    const p = await mkProduct("four-a");
    const q = await mkProduct("four-b");
    const po = await sentPo([p, q]);
    const lineOf = (productId: string) => po.items.find((i) => i.productId === productId)!.id;
    const r = await outcome(
      receive(po.id, [
        { itemId: lineOf(p), receivedQty: 4 },
        { itemId: lineOf(q), receivedQty: 2 },
      ]),
    );
    const s = await state(po.id, [p, q]);
    expect({
      status: r.status,
      stock: s.stock,
      movements: s.movements,
      // lines are read in id order; compare as a set keyed by quantity
      qtyReceived: [...s.qtyReceived].sort(),
      poStatus: s.poStatus,
    }).toEqual({
      status: 200,
      stock: ["4", "2"],
      movements: 2,
      qtyReceived: ["2", "4"],
      poStatus: "PARTIAL",
    });
  }, 60_000);

  it("5. two serial receives of 4 make qtyReceived 8; a third 4 is the over-receipt 400", async () => {
    const p = await mkProduct("five");
    const po = await sentPo([p]);
    const A = po.items[0].id;
    expect((await outcome(receive(po.id, [{ itemId: A, receivedQty: 4 }]))).status).toBe(200);
    expect((await outcome(receive(po.id, [{ itemId: A, receivedQty: 4 }]))).status).toBe(200);
    const third = await outcome(receive(po.id, [{ itemId: A, receivedQty: 4 }]));
    expect({ status: third.status, ...(await state(po.id, [p])) }).toEqual({
      status: 400,
      stock: ["8"],
      movements: 2,
      qtyReceived: ["8"],
      poStatus: "PARTIAL",
    });
  }, 60_000);
});
