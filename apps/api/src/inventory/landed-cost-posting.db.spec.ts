/**
 * W-1483 P4b-2 (SA-1540 A3, real Postgres): the reads as of E (stock, k, open orders, later receipts) and the one write per
 * product. Runs only under `npm run local:test:db`. Every tenant is a throwaway `qa-lcp-<run>-<n>` slug (`assertTestTenant`).
 */
import { randomUUID } from "crypto";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { MovementType, Prisma, PrismaClient } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { foldLedger } from "./fold-ledger";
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
  async function seed(receivedAt: string) {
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
              qtyOrdered: 10,
              qtyReceived: 10,
              unitCost: 50,
              totalCost: 500,
              tenantId,
            },
          ],
        },
      },
      include: { items: true },
    });
    await move(tenantId, product.id, 10, receivedAt, {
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
        subtotal: pieces * 80,
        total: pieces * 80,
        items: {
          create: [
            {
              tenantId: s.tenantId,
              productId: s.productId,
              description: "x",
              qty: pieces,
              unitPrice: 80,
              subtotal: pieces * 80,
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
      sameDayReceipt(tx, [s.productId], b.ledgerAt, now),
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
});
