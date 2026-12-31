/**
 * W-1483 P4b-2 (SA-1540 A3, real Postgres): the reads as of E (stock, k, open orders, later receipts) and the one write per
 * product. Runs only under `npm run local:test:db`. Every tenant is a throwaway `qa-lcp-<run>-<n>` slug (`assertTestTenant`).
 */
import { randomUUID } from "crypto";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { MovementType, Prisma, PrismaClient } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { foldLedger } from "./fold-ledger";
import { InventoryService } from "./inventory.service";
import { applyStockMovements } from "./stock-movements";
import {
  assertPoHasNoPostedCharges,
  landedPostingBoundary,
  postLandedProduct,
  sameDayReceipt,
} from "./landed-cost-posting";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const D = (n: number) => new Prisma.Decimal(n);
const CHICAGO = "America/Chicago";

describeDb("W-1483 P4b-2: landed-cost posting core (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  const tenants: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenants) {
      const t = { tenantId };
      await prisma.purchaseOrderChargePosting.deleteMany({ where: t }).catch(swallow);
      await prisma.stockMovement.deleteMany({ where: t }).catch(swallow);
      await prisma.purchaseOrderCharge.deleteMany({ where: t }).catch(swallow);
      await prisma.invoiceItem.deleteMany({ where: t }).catch(swallow);
      await prisma.invoice.deleteMany({ where: t }).catch(swallow);
      await prisma.order.deleteMany({ where: t }).catch(swallow);
      await prisma.purchaseOrder.deleteMany({ where: t }).catch(swallow);
      await prisma.vendorBill.deleteMany({ where: t }).catch(swallow);
      await prisma.product.deleteMany({ where: t }).catch(swallow);
      await prisma.customer.deleteMany({ where: t }).catch(swallow);
      await prisma.user.deleteMany({ where: t }).catch(swallow);
      await prisma.supplier.deleteMany({ where: t }).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma.$disconnect();
    await pool.end();
  });

  /** 10 received at 50.00 on a PO at `receivedAt`, an ACTUAL charge of 120.00 allocated to the line. */
  async function seed(receivedAt: string, poQty = 10) {
    seq += 1;
    const slug = assertTestTenant(`qa-lcp-${RUN}-${seq}`, "landed-cost-posting.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `lcp ${slug}` } })).id;
    tenants.push(tenantId);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customerId = (
      await prisma.customer.create({
        data: { userId: user.id, businessName: "lcp", contactName: "lcp", tenantId } as any,
      })
    ).id;
    const supplier = await prisma.supplier.create({ data: { name: `s ${slug}`, tenantId } });
    const product = await prisma.product.create({
      data: { name: `p ${slug}`, unit: "Box", pricePerUnit: 80, tenantId },
    });
    const poNumber = `PO-LCP-${RUN}-${seq}`;
    const po = await prisma.purchaseOrder.create({
      data: {
        poNumber,
        supplierId: supplier.id,
        totalAmount: 500,
        status: "RECEIVED",
        tenantId,
        items: {
          create: [
            {
              productId: product.id,
              qtyOrdered: poQty,
              qtyReceived: poQty,
              unitCost: 50,
              totalCost: poQty * 50,
              tenantId,
            },
          ],
        },
      },
      include: { items: true },
    });
    await move(tenantId, product.id, poQty, receivedAt, {
      unitCost: D(50),
      average: { receive: D(50) },
      reference: poNumber,
    });
    const charge = await addCharge(tenantId, po.id, po.items[0].id, supplier.id, 120);
    return {
      tenantId,
      customerId,
      productId: product.id,
      po: { id: po.id, poNumber },
      itemId: po.items[0].id,
      charge,
      supplierId: supplier.id,
      userId: user.id,
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  async function addCharge(
    tenantId: string,
    poId: string,
    itemId: string,
    supplierId: string,
    amount: number,
  ) {
    const bill = await prisma.vendorBill.create({
      data: {
        billNumber: `BILL-LCP-${randomUUID().slice(0, 8)}`,
        supplierId,
        totalOwed: amount,
        tenantId,
      },
    });
    const charge = await prisma.purchaseOrderCharge.create({
      data: {
        tenantId,
        poId,
        vendorBillId: bill.id,
        kind: "ACTUAL",
        amount,
        allocations: { create: [{ tenantId, purchaseOrderItemId: itemId, amount }] },
      },
      include: { allocations: true },
    });
    return charge.allocations.map((a) => ({
      id: a.id,
      purchaseOrderItemId: a.purchaseOrderItemId,
      amount: Number(a.amount),
    }));
  }

  const move = (
    tenantId: string,
    productId: string,
    quantity: number,
    at: string,
    extra: {
      type?: MovementType;
      unitCost?: Prisma.Decimal;
      average?: { receive: Prisma.Decimal };
      reference?: string;
    } = {},
  ) =>
    prisma.$transaction((tx) =>
      applyStockMovements(tx, tenantId, [
        {
          productId,
          type: extra.type ?? MovementType.PURCHASE,
          quantity,
          effectiveAt: new Date(at),
          ...extra,
        },
      ]),
    );

  /** An order whose `pieces` leave stock at `outAt` (null = not out yet), invoiced at `issueDate` (null = order-less invoice). */
  async function sale(
    s: Seed,
    pieces: number,
    issueDate: string,
    outAt: string | null,
    orderLinked = true,
    invoicedPieces = pieces,
  ) {
    const order = await prisma.order.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderNumber: `ORD-${randomUUID().slice(0, 8)}`,
        subtotal: 0,
        tax: 0,
        total: 0,
      } as any,
    });
    if (outAt) {
      await move(s.tenantId, s.productId, -pieces, outAt, {
        type: MovementType.SALE,
        reference: `ORDER:${order.id}`,
      });
    }
    await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
        orderId: orderLinked ? order.id : null,
        status: "SENT",
        issueDate: new Date(issueDate),
        subtotal: invoicedPieces * 80,
        total: invoicedPieces * 80,
        items: {
          create: [
            {
              tenantId: s.tenantId,
              productId: s.productId,
              description: "x",
              qty: invoicedPieces,
              unitPrice: 80,
              subtotal: invoicedPieces * 80,
            },
          ],
        },
      } as any,
    });
  }

  const post = (s: Seed, allocations: Seed["charge"], at: Date) =>
    prisma.$transaction((tx) =>
      postLandedProduct(tx, {
        tenantId: s.tenantId,
        po: s.po,
        productId: s.productId,
        allocations,
        at,
        calendarDay: at,
        userId: null,
        replay: async () => undefined,
      }),
    );

  /** The fold of the whole ledger (what replay writes): the average after every row. */
  const foldAvg = async (s: Seed) => {
    const rows = await prisma.stockMovement.findMany({
      where: { productId: s.productId },
      orderBy: [{ effectiveAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
    return Number(foldLedger(rows as never, { isStandard: false, averageCost: null }).avg);
  };
  const postingOf = (s: Seed) =>
    prisma.purchaseOrderChargePosting.findMany({ where: { tenantId: s.tenantId } });
  const ledgerOf = (s: Seed) =>
    prisma.stockMovement.findMany({
      where: { productId: s.productId, type: MovementType.LANDED_COST },
    });

  it("T6/T7 Chicago: sold and invoiced 19:00 local day 2, out 01:00Z day 3, post 10:00 local day 3 -> 72/48, avg 62, lifetime 620.00 (wrong: 572.00)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await sale(s, 4, "2026-03-02T00:00:00Z", "2026-03-03T01:00:00Z");
    const b = landedPostingBoundary(new Date("2026-03-03T16:00:00Z"), CHICAGO);
    await post(s, s.charge, b.ledgerAt);
    const [p] = await postingOf(s);
    expect([
      Number(p.toStock),
      Number(p.toCogs),
      Number(p.alreadyInvoiced),
      Number(p.inStock),
    ]).toEqual([72, 48, 4, 10]);
    expect(Number((await ledgerOf(s))[0].costValue)).toBe(120);
    const avg = await foldAvg(s);
    expect(avg).toBe(62);
    expect(4 * 50 + Number(p.toCogs) + 6 * avg).toBe(620);
  });

  it("T23 an order-less invoice of 4 before E: k = 0, toStock 120 (wrong: k = 4)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await sale(s, 4, "2026-03-02T00:00:00Z", null, false);
    await post(s, s.charge, new Date("2026-03-03T00:00:00Z"));
    const [p] = await postingOf(s);
    expect([Number(p.toStock), Number(p.toCogs)]).toEqual([120, 0]);
  });

  it("an order out before E and not yet invoiced is an open order (toOpenOrders), not k", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await sale(s, 2, "2026-03-05T00:00:00Z", "2026-03-02T15:00:00Z");
    await post(s, s.charge, new Date("2026-03-03T00:00:00Z"));
    const [p] = await postingOf(s);
    expect([
      Number(p.openOrderPieces),
      Number(p.toStock),
      Number(p.toOpenOrders),
      Number(p.toCogs),
    ]).toEqual([2, 96, 24, 0]);
  });

  it("T16 20 received later on a bill with no PO count as a later receipt (wrong: toStock 120)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await move(s.tenantId, s.productId, 20, "2026-03-02T15:00:00Z", {
      unitCost: D(50),
      average: { receive: D(50) },
      reference: "BILL-X",
    });
    await move(s.tenantId, s.productId, -5, "2026-03-02T16:00:00Z", {
      type: MovementType.ADJUSTMENT,
    });
    await post(s, s.charge, new Date("2026-03-03T00:00:00Z"));
    const [p] = await postingOf(s);
    expect([Number(p.toStock), Number(p.toCogs)]).toEqual([60, 60]);
  });

  it("T10B received 09:00, posted 11:00 the same day: the product reads and posts at now, toStock 120, avg 62 (wrong: EXPENSED_NO_STOCK)", async () => {
    const s = await seed("2026-03-03T15:00:00Z");
    const now = new Date("2026-03-03T17:00:00Z");
    const b = landedPostingBoundary(now, CHICAGO);
    const at = await prisma.$transaction((tx) =>
      sameDayReceipt(tx, s.tenantId, [s.productId], b.ledgerAt, now),
    );
    expect(at.get(s.productId)).toEqual(now);
    await post(s, s.charge, at.get(s.productId) as Date);
    const [p] = await postingOf(s);
    expect([Number(p.toStock), p.mode]).toEqual([120, "CAPITALISED"]);
    expect(await foldAvg(s)).toBe(62);
  });

  it("T19 two charges on one product on one day: the average carries both (wrong: the second loses the first)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    const E = new Date("2026-03-03T00:00:00Z");
    await post(s, s.charge, E);
    await post(s, await addCharge(s.tenantId, s.po.id, s.itemId, s.supplierId, 60), E);
    expect(await foldAvg(s)).toBe(68);
    const product = await prisma.product.findUniqueOrThrow({ where: { id: s.productId } });
    expect(Number(product.averageCost)).toBe(68);
  });

  it("the write called twice for one allocation writes one ledger row and one posting", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    const E = new Date("2026-03-03T00:00:00Z");
    await post(s, s.charge, E);
    await post(s, s.charge, E);
    expect(await ledgerOf(s)).toHaveLength(1);
    expect(await postingOf(s)).toHaveLength(1);
  });

  it("T11 a live posting: the PO guard refuses with PO_HAS_POSTED_CHARGES", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    const guard = () =>
      prisma.$transaction((tx) => assertPoHasNoPostedCharges(tx, s.tenantId, s.po.id));
    await expect(guard()).resolves.toBeUndefined();
    await post(s, s.charge, new Date("2026-03-03T00:00:00Z"));
    await expect(guard()).rejects.toMatchObject({ response: { code: "PO_HAS_POSTED_CHARGES" } });
  });

  const E3 = new Date("2026-03-03T00:00:00Z");
  const sums = (p: { toStock: unknown; toOpenOrders: unknown; toCogs: unknown }) => [
    Number(p.toStock),
    Number(p.toOpenOrders),
    Number(p.toCogs),
  ];

  it("R-3310 M1 4 older pieces + 6 on this PO, an order of 4 invoiced day 1 booked after E: ledger 200, avg 70, lifetime 620.00 (wrong: 120 / 62 / 572.00)", async () => {
    const s = await seed("2026-03-01T15:00:00Z", 6);
    await move(s.tenantId, s.productId, 4, "2026-02-20T15:00:00Z", {
      unitCost: D(50),
      average: { receive: D(50) },
      reference: "PO-OLD",
    });
    await sale(s, 4, "2026-03-02T00:00:00Z", "2026-03-03T01:00:00Z");
    await post(s, s.charge, E3);
    const [p] = await postingOf(s);
    expect(sums(p)).toEqual([120, 0, 0]);
    expect(Number((await ledgerOf(s))[0].costValue)).toBe(200);
    const avg = await foldAvg(s);
    expect(avg).toBe(70);
    expect(4 * 50 + Number(p.toCogs) + 6 * avg).toBe(620);
  });

  it("R-3310 M2 all 10 booked after E and before Post: posts with no 409; the share stock on hand cannot take goes to COGS, to the cent", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await sale(s, 10, "2026-03-05T00:00:00Z", "2026-03-03T12:00:00Z");
    await post(s, s.charge, E3); // wrong: 409 LANDED_COST_UNPLACEABLE
    const [p] = await postingOf(s);
    expect(sums(p)).toEqual([0, 0, 120]);
    expect(p.mode).toBe("EXPENSED_NO_STOCK");
    expect(await ledgerOf(s)).toHaveLength(0);
  });

  it("R-3311 M1 a legacy order (invoiced, no ORDER: SALE row) is not k: 5,000 legacy pieces, the charge goes to stock (wrong: all to COGS)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await sale(s, 5000, "2026-02-01T00:00:00Z", null);
    await post(s, s.charge, E3);
    const [p] = await postingOf(s);
    expect(sums(p)).toEqual([120, 0, 0]);
  });

  it("R-3311 M2 a PO line with no receipt lines dates from the PO's own PURCHASE rows (wrong: 3,000 older pieces count as later, all to COGS)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await move(s.tenantId, s.productId, 3000, "2026-02-01T15:00:00Z", {
      unitCost: D(50),
      average: { receive: D(50) },
      reference: "PO-OLD",
    });
    await move(s.tenantId, s.productId, -3000, "2026-02-02T15:00:00Z", {
      type: MovementType.ADJUSTMENT,
    });
    await post(s, s.charge, E3);
    const [p] = await postingOf(s);
    expect(sums(p)).toEqual([120, 0, 0]);
  });

  it("R-3310 S3 a partly invoiced order (5 out, 3 invoiced before E): its 2 uninvoiced pieces are open orders, once (wrong: toCogs 60)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await sale(s, 5, "2026-03-02T00:00:00Z", "2026-03-02T15:00:00Z", true, 3);
    await post(s, s.charge, E3);
    const [p] = await postingOf(s);
    expect(Number(p.openOrderPieces)).toBe(2);
    expect(sums(p)).toEqual([60, 24, 36]);
  });

  it("R-3310 S2 / T11 through the services: PO re-apply, bill revert and merchandise-bill void each 409 PO_HAS_POSTED_CHARGES", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await post(s, s.charge, E3);
    const ctx = new TenantContextService();
    const db = new PrismaService(ctx);
    await db.$connect();
    try {
      const inventory = new InventoryService(db, { fireForProducts: jest.fn() } as never);
      const none = {} as never;
      const bills = new VendorBillsService(db, none, none, none, none, inventory, none);
      const as = <T>(fn: () => Promise<T>) => ctx.run(s.tenantId, fn);
      const refused = { response: { code: "PO_HAS_POSTED_CHARGES" } };
      const edit = {
        items: [{ productId: s.productId, qtyOrdered: 10, unitCost: 55 }],
        reapplyInventory: true,
      };
      await expect(
        as(() => inventory.updatePurchaseOrder(s.po.id, edit as never, s.userId)),
      ).rejects.toMatchObject(refused);
      const bill = await prisma.vendorBill.create({
        data: {
          billNumber: `BILL-M-${randomUUID().slice(0, 8)}`,
          supplierId: s.supplierId,
          totalOwed: 500,
          tenantId: s.tenantId,
          purchaseOrderId: s.po.id,
          status: "RECEIVED",
          receivedDate: new Date("2026-03-01T15:00:00Z"),
        } as any,
      });
      await expect(as(() => bills.revertToDraft(bill.id, s.userId))).rejects.toMatchObject(refused);
      await expect(as(() => bills.voidBill(bill.id, s.userId))).rejects.toMatchObject(refused);
      const after = await prisma.vendorBill.findUniqueOrThrow({ where: { id: bill.id } });
      expect(after.status).toBe("RECEIVED");
    } finally {
      await db.$disconnect();
    }
  });
  it("R-3310 N1 no ledger row: toOpenOrders goes to COGS too (12 at 50, 2 booked before E open, 10 booked after E; lifetime 720.00, wrong 700.00)", async () => {
    const s = await seed("2026-03-01T15:00:00Z", 12);
    await sale(s, 2, "2026-03-05T00:00:00Z", "2026-03-02T15:00:00Z");
    await sale(s, 10, "2026-03-05T00:00:00Z", "2026-03-03T12:00:00Z");
    await post(s, s.charge, E3);
    const [p] = await postingOf(s);
    expect(sums(p)).toEqual([0, 0, 120]);
    expect(await ledgerOf(s)).toHaveLength(0);
    expect(12 * 50 + Number(p.toCogs)).toBe(720);
  });
  // ── W-1483 P4b-3: the Post and void routes' service (real InventoryService) ──
  async function withService<T>(
    s: Seed,
    fn: (svc: InventoryService, as: <R>(f: () => Promise<R>) => Promise<R>) => Promise<T>,
  ) {
    const ctx = new TenantContextService();
    const db = new PrismaService(ctx);
    await db.$connect();
    try {
      const svc = new InventoryService(db, { fireForProducts: jest.fn() } as never);
      return await fn(svc, (f) => ctx.run(s.tenantId, f));
    } finally {
      await db.$disconnect();
    }
  }
  const chargeId = (s: Seed) =>
    prisma.purchaseOrderCharge
      .findFirstOrThrow({ where: { tenantId: s.tenantId } })
      .then((c) => c.id);
  const COGS_OF_SOLD_AT_50 = 6 * 50;

  it("T2 10 at 50, 6 sold, Post 120 (48/72, avg 62), void with 4 in stock: reversal -48 stock / -72 COGS, avg 50, lifetime COGS 500.00 (wrong: avg stays 62)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await sale(s, 6, "2026-03-02T00:00:00Z", "2026-03-02T15:00:00Z");
    await withService(s, async (svc, as) => {
      const id = await chargeId(s);
      const posted = await as(() => svc.postPoCharge(s.po.id, id, s.userId));
      expect(posted.voidedAt).toBeNull();
      const [fwd] = await postingOf(s);
      expect(sums(fwd)).toEqual([48, 0, 72]);
      expect(await foldAvg(s)).toBe(62);
      const voided = await as(() => svc.voidPoCharge(s.po.id, id, s.userId));
      expect(voided.voidedAt).not.toBeNull();
    });
    const postings = await postingOf(s);
    const rev = postings.find((p) => p.reversesPostingId)!;
    expect(sums(rev)).toEqual([-48, 0, -72]);
    expect(await foldAvg(s)).toBe(50);
    // the real replay (recomputeProductInTx) left the stored average at 50
    expect(
      Number((await prisma.product.findUniqueOrThrow({ where: { id: s.productId } })).averageCost),
    ).toBe(50);
    // sell the 4, then lifetime COGS from the ledger: the SALE rows at their average, plus the postings' toCogs
    await move(s.tenantId, s.productId, -4, new Date().toISOString(), { type: MovementType.SALE });
    const sold = await prisma.stockMovement.findMany({
      where: { productId: s.productId, type: MovementType.SALE },
    });
    const soldCogs = sold.reduce((a, m) => a + -Number(m.quantity) * Number(m.avgCostAfter), 0);
    const cogs = postings.reduce((a, p) => a + Number(p.toCogs), 0);
    expect(soldCogs + cogs).toBe(500);
  });

  it("T3 the same, all 10 sold before the void: -120.00 to COGS, no ledger row, lifetime 500.00 (wrong: -72 only, 548.00)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await sale(s, 6, "2026-03-02T00:00:00Z", "2026-03-02T15:00:00Z");
    await withService(s, async (svc, as) => {
      const id = await chargeId(s);
      await as(() => svc.postPoCharge(s.po.id, id, s.userId));
      const now = new Date().toISOString();
      await move(s.tenantId, s.productId, -4, now, { type: MovementType.SALE });
      await as(() => svc.voidPoCharge(s.po.id, id, s.userId));
    });
    const postings = await postingOf(s);
    const rev = postings.find((p) => p.reversesPostingId)!;
    expect(sums(rev)).toEqual([0, 0, -120]);
    expect(rev.stockMovementId).toBeNull();
    expect(await ledgerOf(s)).toHaveLength(1);
    const cogs = postings.reduce((a, p) => a + Number(p.toCogs), 0);
    expect(COGS_OF_SOLD_AT_50 + 4 * 62 + cogs).toBe(500);
  });

  it("T12 two concurrent Posts: one posting, both succeed, average 62 (wrong: two postings, a 500, or 74)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await sale(s, 6, "2026-03-02T00:00:00Z", "2026-03-02T15:00:00Z");
    await withService(s, async (svc, as) => {
      const id = await chargeId(s);
      const both = await Promise.all([
        as(() => svc.postPoCharge(s.po.id, id, s.userId)),
        as(() => svc.postPoCharge(s.po.id, id, s.userId)),
      ]);
      expect(both.map((c) => c.id)).toEqual([id, id]);
    });
    expect(await postingOf(s)).toHaveLength(1);
    expect(await ledgerOf(s)).toHaveLength(1);
    expect(await foldAvg(s)).toBe(62);
  });

  it("void twice is a no-op; Post after a void is a 409; a void of an UNPOSTED charge writes no posting and no audit row", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await withService(s, async (svc, as) => {
      const id = await chargeId(s);
      const first = await as(() => svc.voidPoCharge(s.po.id, id, s.userId));
      const again = await as(() => svc.voidPoCharge(s.po.id, id, s.userId));
      expect(again.voidedAt).toBe(first.voidedAt);
      await expect(as(() => svc.postPoCharge(s.po.id, id, s.userId))).rejects.toMatchObject({
        status: 409,
      });
    });
    expect(await postingOf(s)).toHaveLength(0);
    expect(
      await prisma.auditLog.count({
        where: { tenantId: s.tenantId, action: { startsWith: "po-charge." } },
      }),
    ).toBe(0);
  });

  it("a 3-product charge writes ONE audit row on Post and ONE on void (wrong: one per product)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    const id = await chargeId(s);
    for (const n of [2, 3]) {
      const p = await prisma.product.create({
        data: { name: `p${n} ${s.tenantId}`, unit: "Box", pricePerUnit: 80, tenantId: s.tenantId },
      });
      const item = await prisma.purchaseOrderItem.create({
        data: {
          poId: s.po.id,
          productId: p.id,
          qtyOrdered: 5,
          qtyReceived: 5,
          unitCost: 10,
          totalCost: 50,
          tenantId: s.tenantId,
        },
      });
      await move(s.tenantId, p.id, 5, "2026-03-01T15:00:00Z", {
        unitCost: D(10),
        average: { receive: D(10) },
        reference: s.po.poNumber,
      });
      await prisma.purchaseOrderChargeAllocation.create({
        data: { tenantId: s.tenantId, chargeId: id, purchaseOrderItemId: item.id, amount: 30 },
      });
    }
    const audits = (action: string) =>
      prisma.auditLog.count({ where: { tenantId: s.tenantId, action } });
    await withService(s, async (svc, as) => {
      await as(() => svc.postPoCharge(s.po.id, id, s.userId));
      expect(await postingOf(s)).toHaveLength(3);
      expect(await audits("po-charge.posted")).toBe(1);
      await as(() => svc.voidPoCharge(s.po.id, id, s.userId));
    });
    expect(await postingOf(s)).toHaveLength(6);
    expect(await audits("po-charge.reversed")).toBe(1);
  });

  it("T14 an allocation of 60.00 on a line un-received to 0, then Post: 409 with the next step (wrong: 500)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await prisma.purchaseOrderItem.update({ where: { id: s.itemId }, data: { qtyReceived: 0 } });
    await withService(s, async (svc, as) => {
      const id = await chargeId(s);
      await expect(as(() => svc.postPoCharge(s.po.id, id, s.userId))).rejects.toMatchObject({
        status: 409,
        response: { message: "This line has no pieces left. Void and re-enter the charge." },
      });
    });
    expect(await postingOf(s)).toHaveLength(0);
    expect(await ledgerOf(s)).toHaveLength(0);
  });

  it("W-2109 removing an unreceived line that has a posting: 409 PO_HAS_POSTED_CHARGES (wrong: a Prisma P2003 500)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    const keep = await prisma.purchaseOrderItem.create({
      data: {
        poId: s.po.id,
        productId: s.productId,
        qtyOrdered: 1,
        qtyReceived: 0,
        unitCost: 50,
        totalCost: 50,
        tenantId: s.tenantId,
      },
    });
    await withService(s, async (svc, as) => {
      const id = await chargeId(s);
      await as(() => svc.postPoCharge(s.po.id, id, s.userId));
      await prisma.purchaseOrderItem.update({ where: { id: s.itemId }, data: { qtyReceived: 0 } });
      const edit = {
        items: [{ id: keep.id, productId: s.productId, qtyOrdered: 1, unitCost: 50 }],
        reapplyInventory: false,
      };
      await expect(
        as(() => svc.updatePurchaseOrder(s.po.id, edit as never, s.userId)),
      ).rejects.toMatchObject({ status: 409, response: { code: "PO_HAS_POSTED_CHARGES" } });
    });
  });
  it("R-3316 audit shares sum to the posted 120.00 with open orders: 10 at 50, 2 out and not invoiced before E (96 / 24 / 0)", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await sale(s, 2, "2099-01-01T00:00:00Z", "2026-03-02T15:00:00Z"); // invoiced after the posting: far ahead
    await withService(s, async (svc, as) => {
      const id = await chargeId(s);
      await as(() => svc.postPoCharge(s.po.id, id, s.userId));
    });
    const [p] = await postingOf(s);
    expect(sums(p)).toEqual([96, 24, 0]);
    const row = await prisma.auditLog.findFirstOrThrow({
      where: { tenantId: s.tenantId, action: "po-charge.posted" },
    });
    const after = (row.meta as { after: Record<string, number> }).after;
    expect(after.toStock + after.toOpenOrders + after.toCogs).toBe(120);
    expect(after.toOpenOrders).toBe(24);
  });

  it("void wording: a line un-received to 0 after Post says the charge cannot be reversed (not 'Void and re-enter')", async () => {
    const s = await seed("2026-03-01T15:00:00Z");
    await withService(s, async (svc, as) => {
      const id = await chargeId(s);
      await as(() => svc.postPoCharge(s.po.id, id, s.userId));
      await prisma.purchaseOrderItem.update({ where: { id: s.itemId }, data: { qtyReceived: 0 } });
      await expect(as(() => svc.voidPoCharge(s.po.id, id, s.userId))).rejects.toMatchObject({
        status: 409,
        response: { message: "This line has no pieces left; the charge cannot be reversed." },
      });
    });
  });
});
