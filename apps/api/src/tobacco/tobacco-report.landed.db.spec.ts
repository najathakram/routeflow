/**
 * W-1483 PR A (real Postgres): a tobacco product's purchase value counts the freight and duty posted in the month
 * (`PurchaseOrderChargePosting.allocated`, signed), in the report rows, the CSV and the monthly chart alike.
 * Runs only under `npm run local:test:db`. Every tenant is a throwaway `qa-tobl-<run>-<n>` slug (`assertTestTenant`).
 */
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { TobaccoReportService } from "./tobacco-report.service";
import { TobaccoService } from "./tobacco.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const day = (d: string) => new Date(`${d}T00:00:00Z`);
const MONTH = { from: day("2026-03-01"), to: new Date(Date.UTC(2026, 3, 1) - 1) };
const NEXT = { from: day("2026-04-01"), to: new Date(Date.UTC(2026, 4, 1) - 1) };

describeDb("W-1483 PR A: tobacco purchase value counts posted charges (real Postgres)", () => {
  let prisma: PrismaService;
  const ctx = new TenantContextService();
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const po = { po: { tenantId } };
      await prisma.purchaseOrderChargePosting.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.stockMovement.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.purchaseOrderCharge.deleteMany({ where: po }).catch(swallow);
      await prisma.purchaseOrderItem.deleteMany({ where: po }).catch(swallow);
      await prisma.purchaseOrder.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.vendorBill.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.product.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.supplier.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** One tobacco product with PURCHASE 10 @ 50 on 03-10 and one charge allocation of 120. */
  async function seed(
    label: string,
    opts: {
      purchase?: boolean;
      costingMethod?: "STANDARD";
      moves?: Array<[number, number]>;
    } = {},
  ) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-tobl-${RUN}-${seq}-${label}`,
      "tobacco-report.landed.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `tobl ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const supplier = await prisma.supplier.create({ data: { name: `s ${slug}`, tenantId } });
    const product = await prisma.product.create({
      data: {
        name: `tob ${slug}`,
        unit: "Box",
        pricePerUnit: 80,
        isTobacco: true,
        tenantId,
        ...(opts.costingMethod ? { costingMethod: opts.costingMethod } : {}),
      },
    });
    for (const [quantity, unitCost] of opts.purchase === false ? [] : (opts.moves ?? [[10, 50]])) {
      await prisma.stockMovement.create({
        data: {
          tenantId,
          productId: product.id,
          type: "PURCHASE",
          quantity,
          unitCost,
          effectiveAt: day("2026-03-10"),
        },
      });
    }
    const po = await prisma.purchaseOrder.create({
      data: {
        poNumber: `PO-TOBL-${RUN}-${seq}`,
        supplierId: supplier.id,
        totalAmount: 500,
        tenantId,
        items: {
          create: [
            { productId: product.id, qtyOrdered: 10, unitCost: 50, totalCost: 500, tenantId },
          ],
        },
      },
      include: { items: true },
    });
    const bill = await prisma.vendorBill.create({
      data: {
        billNumber: `BILL-TOBL-${RUN}-${seq}`,
        supplierId: supplier.id,
        totalOwed: 120,
        tenantId,
      },
    });
    const charge = await prisma.purchaseOrderCharge.create({
      data: {
        tenantId,
        poId: po.id,
        vendorBillId: bill.id,
        kind: "ACTUAL",
        amount: 120,
        allocations: { create: [{ tenantId, purchaseOrderItemId: po.items[0].id, amount: 120 }] },
      },
      include: { allocations: true },
    });
    return {
      tenantId,
      productId: product.id,
      allocId: charge.allocations[0].id,
      poId: po.id,
      itemId: po.items[0].id,
      billId: bill.id,
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  /** `amount` is the posting's allocated share (negative = a void's reversal row). */
  const post = (
    s: Seed,
    amount: number,
    effectiveAt: string,
    o: { allocId?: string; reversesPostingId?: string } = {},
  ) =>
    prisma.purchaseOrderChargePosting.create({
      data: {
        tenantId: s.tenantId,
        chargeAllocationId: o.allocId ?? s.allocId,
        reversesPostingId: o.reversesPostingId,
        productId: s.productId,
        allocated: amount,
        toStock: amount,
        toOpenOrders: 0,
        toCogs: 0,
        received: 10,
        inStock: 10,
        openOrderPieces: 0,
        alreadyInvoiced: 0,
        mode: "CAPITALISED",
        effectiveAt: day(effectiveAt),
      },
    });

  const reportSvc = () => new TobaccoReportService(prisma, {} as never, {} as never, ctx);
  const rowsOf = (s: Seed, p: { from: Date; to: Date }) =>
    ctx.run(s.tenantId, () => (reportSvc() as any).buildRows(p.from, p.to)) as Promise<{
      rows: Array<{ productId: string; purchaseValue: string; purchaseCharges?: string }>;
      totals: { totalPurchaseValue: number; totalPurchaseCharges?: number };
    }>;
  const csvOf = (s: Seed, p: { from: Date; to: Date }) =>
    ctx.run(s.tenantId, async () => {
      const svc = reportSvc() as any;
      const { rows, totals } = await svc.buildRows(p.from, p.to);
      return svc.buildCsv(rows, totals, "2026-03") as string;
    });
  const chart = (s: Seed) =>
    ctx.run(s.tenantId, () =>
      new TobaccoService(prisma, {} as never, {} as never).getMonthlyTotals(2026),
    );

  it("R24: a charge posted in month M counts in M purchase value (500.00 -> 620.00)", async () => {
    const s = await seed("r24");
    await post(s, 120, "2026-03-20");
    const { rows, totals } = await rowsOf(s, MONTH);
    expect(rows[0].purchaseValue).toBe("620.00");
    expect(rows[0].purchaseCharges).toBe("120.00");
    expect(totals.totalPurchaseValue).toBe(620);
  });

  it("STANDARD-cost tobacco product: the charge counts in every cost mode (0 -> 120.00)", async () => {
    const s = await seed("std", { purchase: false, costingMethod: "STANDARD" });
    await post(s, 120, "2026-03-20");
    const { rows } = await rowsOf(s, MONTH);
    expect(rows[0].purchaseCharges).toBe("120.00");
  });

  it("R25: a filed month regenerates identically after a charge posts in M+1", async () => {
    const s = await seed("r25");
    await post(s, 120, "2026-03-20");
    const before = await rowsOf(s, MONTH);
    const second = await prisma.purchaseOrderCharge.create({
      data: {
        tenantId: s.tenantId,
        poId: s.poId,
        vendorBillId: s.billId,
        kind: "ACTUAL",
        amount: 50,
        allocations: {
          create: [{ tenantId: s.tenantId, purchaseOrderItemId: s.itemId, amount: 50 }],
        },
      },
      include: { allocations: true },
    });
    await post(s, 50, "2026-04-02", { allocId: second.allocations[0].id });
    const later = await rowsOf(s, MONTH);
    expect(later).toEqual(before);
    expect(before.totals.totalPurchaseValue).toBe(620);
  });

  it("R25b: M+1 carries only its own charge", async () => {
    const s = await seed("r25b");
    await post(s, 120, "2026-04-02");
    expect((await rowsOf(s, MONTH)).rows[0].purchaseValue).toBe("500.00");
    const next = await rowsOf(s, NEXT);
    expect(next.rows[0].purchaseValue).toBe("120.00");
  });

  it("R26: a product with a charge only in the month is kept, with 120.00", async () => {
    const s = await seed("r26", { purchase: false });
    await post(s, 120, "2026-03-20");
    const { rows } = await rowsOf(s, MONTH);
    expect(rows).toHaveLength(1);
    expect(rows[0].purchaseValue).toBe("120.00");
  });

  it("R27: the chart equals the report for the month", async () => {
    // 3 x 0.1 and 7 x 0.1 are 0.30000000000000004 and 0.7000000000000001 as floats: the two sums must still agree.
    const s = await seed("r27", {
      moves: [
        [3, 0.1],
        [7, 0.1],
      ],
    });
    await post(s, 0.07, "2026-03-20");
    const { totals } = await rowsOf(s, MONTH);
    const march = (await chart(s)).find((m) => m.month === "2026-03");
    expect(march?.purchaseValue).toBe(totals.totalPurchaseValue);
    expect(march?.purchaseValue).toBe(1.07);
  });

  it("R28: no posting means no column and no note, the CSV is the old shape", async () => {
    const s = await seed("r28");
    const csv = await csvOf(s, MONTH);
    expect(csv.split("\n")[1]).toBe(
      "Product,SKU,Unit,Qty Purchased,Purchase Value,Qty Sold,Sales Value,Tax Collected,Ending Stock Qty,Ending Stock Value",
    );
    expect(csv).not.toMatch(/Freight/i);
    const { rows } = await rowsOf(s, MONTH);
    expect(rows[0]).not.toHaveProperty("purchaseCharges");
  });

  it("R28 half-cent: with no posting the whole CSV is exactly what master printed (3 @ 0.3350)", async () => {
    // Master rounded 3 x 0.3350 = 1.005 once with roundMoney, so the row and the total read 1.01.
    const s = await seed("r28half", { moves: [[3, 0.335]] });
    const csv = await csvOf(s, MONTH);
    const name = (await prisma.product.findUniqueOrThrow({ where: { id: s.productId } })).name;
    expect(csv).toBe(
      [
        "Monthly Tobacco Report,2026-03",
        "Product,SKU,Unit,Qty Purchased,Purchase Value,Qty Sold,Sales Value,Tax Collected,Ending Stock Qty,Ending Stock Value",
        `${name},,Box,3,1.01,0,0.00,0.00,0,0.00`,
        "TOTALS,,,3,1.01,0,0.00,0.00,0,0.00",
        "",
      ].join("\n"),
    );
  });

  it("a non-zero charge adds the column and the note to the CSV", async () => {
    const s = await seed("csv");
    await post(s, 120, "2026-03-20");
    const csv = await csvOf(s, MONTH);
    expect(csv).toContain("Freight and duty in purchase value");
    expect(csv).toMatch(/,620\.00,/);
  });

  it("a void in month N carries -120.00 in N and leaves M unchanged", async () => {
    const s = await seed("void");
    const live = await post(s, 120, "2026-03-20");
    await post(s, -120, "2026-04-05", { reversesPostingId: live.id });
    expect((await rowsOf(s, MONTH)).rows[0].purchaseValue).toBe("620.00");
    const next = await rowsOf(s, NEXT);
    expect(next.rows[0].purchaseCharges).toBe("-120.00");
    expect(next.rows[0].purchaseValue).toBe("-120.00");
  });
});
