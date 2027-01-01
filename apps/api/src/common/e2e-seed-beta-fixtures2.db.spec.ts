/**
 * DB-lane spec (W-2423): the second set of BETA fixtures in `apps/api/scripts/e2e-seed.js`, local database only.
 *  - e2e-carrier: a carrier-only business (fulfilment_model ship, no fleet add-on) for the shipping-only order screen.
 *  - E2E-FIX-INV-CREDITUSED: an invoice paid by a fully used advance and a fully used credit note.
 *  - E2E-FIX-INV-ONLINECARD: an invoice paid by a card payment whose group matches a SETTLED CARD request.
 *  - E2E-FIX-FREIGHT: a product whose freight is already posted (part to stock, part to cost of goods sold).
 * Runs the REAL seed script against the local compose Postgres (twice, plus a third run after the dates are moved back).
 * Collected only by jest.db.config.js (`.db.spec.ts$`); the Mac lead runs it. Every lookup throws when the row is missing.
 */
import { spawnSync } from "child_process";
import path from "path";
import { Prisma, PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";
import { deriveFulfilmentCapability, fleetHeldIn } from "../billing/fulfilment-capability";
import { planLandedProduct } from "../inventory/landed-cost-posting";
import { foldLedger } from "../inventory/fold-ledger";
import { landedCostTrueUp } from "./landed-cost-true-up";

const API_DIR = path.resolve(__dirname, "../..");
const SEED = path.resolve(API_DIR, "scripts/e2e-seed.js");
const DAY = 86_400_000;

function runSeed(dbUrl: string): void {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: dbUrl };
  for (const key of Object.keys(env)) {
    if (key.startsWith("RAILWAY_") || key.startsWith("POSTGRES_")) delete env[key];
  }
  const res = spawnSync(process.execPath, [SEED], {
    cwd: API_DIR,
    env,
    encoding: "utf8",
    timeout: 180_000,
  });
  if (res.status !== 0)
    throw new Error(`e2e-seed.js exited ${res.status}\n${res.stdout}\n${res.stderr}`);
}

const utcMidnight = () =>
  new Date(Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`));

describeDb("e2e-seed.js W-2423 beta fixtures - real Postgres", () => {
  let prisma: PrismaClient;
  let pool: Pool;
  let dbUrl: string;
  let tenantId: string;
  const untouched = ["E2E-FIX-001", "E2E-FIX-002", "E2E-FIX-BOX"];
  const stockOf = async () => {
    const t = await prisma.tenant.findUnique({ where: { slug: "e2e-routeflow" } });
    if (!t) return new Map<string, { stock: number; avg: number | null }>();
    const rows = await prisma.product.findMany({
      where: { tenantId: t.id, sku: { in: untouched } },
    });
    return new Map(
      rows.map((p): [string, { stock: number; avg: number | null }] => {
        // Product.sku is nullable; the query filters on three SKUs, so a null here is a broken fixture, not a case.
        if (p.sku == null) throw new Error(`fixture product ${p.id} has no sku`);
        return [
          p.sku,
          {
            stock: Number(p.currentStock),
            avg: p.averageCost == null ? null : Number(p.averageCost),
          },
        ];
      }),
    );
  };
  let stockBefore: Map<string, { stock: number; avg: number | null }>;

  beforeAll(async () => {
    dbUrl = requireLocalDatabaseUrl();
    pool = new Pool({ connectionString: dbUrl });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    stockBefore = await stockOf();
    runSeed(dbUrl);
    runSeed(dbUrl);
    tenantId = (await prisma.tenant.findUniqueOrThrow({ where: { slug: "e2e-routeflow" } })).id;
  }, 600_000);
  afterAll(async () => {
    await prisma.$disconnect();
    await pool.end();
  });

  const freight = async () => {
    const product = await prisma.product.findUniqueOrThrow({
      where: { tenantId_sku: { tenantId, sku: "E2E-FIX-FREIGHT" } },
    });
    const movements = await prisma.stockMovement.findMany({
      where: { tenantId, productId: product.id },
      orderBy: [{ effectiveAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
    return { product, movements };
  };
  const postingOf = async () => {
    const product = await prisma.product.findUniqueOrThrow({
      where: { tenantId_sku: { tenantId, sku: "E2E-FIX-FREIGHT" } },
    });
    const postings = await prisma.purchaseOrderChargePosting.findMany({
      where: { tenantId, productId: product.id },
    });
    expect(postings).toHaveLength(1);
    return postings[0];
  };
  // landedCostTrueUp reads through a tenant-scoped client; this one scopes by the fixture tenant explicitly.
  const trueUpToday = () => {
    const from = utcMidnight();
    const scoped = {
      purchaseOrderChargePosting: {
        findMany: (args: Prisma.PurchaseOrderChargePostingFindManyArgs) =>
          prisma.purchaseOrderChargePosting.findMany({
            ...args,
            where: { tenantId, ...args.where },
          }),
      },
    };
    return landedCostTrueUp(scoped as unknown as Parameters<typeof landedCostTrueUp>[0], {
      from,
      to: new Date(from.getTime() + DAY - 1),
    });
  };

  it("the flavor order: pending, one box of each of two flavors of one family at one price (W-3138)", async () => {
    const orders = await prisma.order.findMany({
      where: { tenantId, orderNumber: "E2E-FIX-ORD-FLAVORS" },
      include: { lineItems: { include: { product: true } } },
    });
    expect(orders).toHaveLength(1);
    const [{ status, total, lineItems }] = orders;
    expect([status, Number(total), lineItems.length]).toEqual(["PENDING", 20, 2]);
    expect(new Set(lineItems.map((l) => l.product?.parentProductId)).size).toBe(1);
    for (const l of lineItems)
      expect([l.qty, l.boxes, l.unitsPerBox, Number(l.unitPrice)].map(Number)).toEqual([
        10, 1, 10, 10,
      ]);
  });

  // T3
  it("e2e-invoiceled has the switch on and one delivered, sent, unpaid order invoice (W-2602)", async () => {
    const t = await prisma.tenant.findUniqueOrThrow({ where: { slug: "e2e-invoiceled" } });
    expect(t).toMatchObject({ class: "TEST", status: "ACTIVE", plan: "PROFESSIONAL" });
    const sub = await prisma.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.id } });
    expect(sub.planKey).toBeNull();
    await expect(
      prisma.tenantFeatureConfig.findUniqueOrThrow({
        where: {
          tenantId_featureKey: { tenantId: t.id, featureKey: "invoice_edit_moves_stock" },
        },
      }),
    ).resolves.toMatchObject({ mode: "on" });
    const invoice = await prisma.invoice.findFirstOrThrow({
      where: { tenantId: t.id, invoiceNumber: "E2E-FIX-INV-LED" },
      include: { order: true, payments: true },
    });
    expect(invoice.status).toBe("SENT");
    expect(invoice.order?.status).toBe("DELIVERED");
    expect(invoice.payments).toHaveLength(0);
  });

  it("e2e-carrier is a carrier-only business: mode ship, no add-on, no override, no Stripe ids", async () => {
    const t = await prisma.tenant.findUniqueOrThrow({ where: { slug: "e2e-carrier" } });
    expect(t).toMatchObject({ class: "TEST", status: "ACTIVE", plan: "LITE" });
    const cfg = await prisma.tenantConfig.findUniqueOrThrow({ where: { tenantId: t.id } });
    expect(cfg.timezone).toBe("America/New_York");
    const mode = await prisma.tenantFeatureConfig.findUniqueOrThrow({
      where: { tenantId_featureKey: { tenantId: t.id, featureKey: "fulfilment_model" } },
    });
    expect(mode.mode).toBe("ship");
    expect(mode.reason.length).toBeGreaterThan(0);
    const addons = await prisma.tenantAddon.findMany({ where: { tenantId: t.id } });
    expect(addons).toHaveLength(0);
    expect(
      await prisma.tenantFeatureOverride.count({ where: { tenantId: t.id, revokedAt: null } }),
    ).toBe(0);
    expect(
      await prisma.user.count({
        where: { tenantId: t.id, username: "e2e_admin", role: "TENANT_ADMIN" },
      }),
    ).toBe(1);
    expect(
      await prisma.user.count({ where: { tenantId: t.id, username: "admin", role: "OPERATOR" } }),
    ).toBe(1);
    const sub = await prisma.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.id } });
    expect(sub).toMatchObject({
      externalPayment: true,
      stripeCustomerId: null,
      stripeSubId: null,
      pastDueSince: null,
      pastDueInvoiceId: null,
    });
    // The real derivation: the stored mode and the held add-ons give no fleet and SHIP only.
    const fleet = fleetHeldIn(new Set(addons.map((a) => a.addonKey)));
    const cap = deriveFulfilmentCapability({ mode: mode.mode, counterSales: "unset", fleet });
    expect(fleet).toBe(false);
    expect(cap.fleet).toBe(false);
    expect(cap.methods).toEqual(["SHIP"]);
  });

  // T4
  it("the used credit: the payments sum to the total and both credits are fully used", async () => {
    const inv = await prisma.invoice.findUniqueOrThrow({
      where: { tenantId_invoiceNumber: { tenantId, invoiceNumber: "E2E-FIX-INV-CREDITUSED" } },
      include: { payments: true },
    });
    expect(inv.status).toBe("PAID");
    expect(Number(inv.total)).toBe(24);
    const live = inv.payments.filter((p) => p.status !== "VOID");
    expect(live.reduce((s, p) => s + Number(p.amount), 0)).toBe(Number(inv.total));
    expect(live.map((p) => p.method).sort()).toEqual(["ADVANCE", "CREDIT_NOTE"]);

    const advances = await prisma.advancePayment.findMany({
      where: { tenantId, reference: "E2E-FIX-ADV-USED" },
    });
    expect(advances).toHaveLength(1);
    const adv = advances[0];
    expect(adv).toMatchObject({
      method: "CHECK",
      recordedVia: "SYSTEM",
      customerId: inv.customerId,
    });
    expect(Number(adv.amount)).toBe(14);
    const advUses = await prisma.invoicePayment.findMany({
      where: { tenantId, advancePaymentId: adv.id, status: { not: "VOID" } },
    });
    expect(Number(adv.balance)).toBe(
      Number(adv.amount) - advUses.reduce((s, p) => s + Number(p.amount), 0),
    );
    expect(Number(adv.balance)).toBe(0);

    const cn = await prisma.creditNote.findUniqueOrThrow({
      where: { tenantId_creditNoteNumber: { tenantId, creditNoteNumber: "E2E-FIX-CN-USED" } },
    });
    const cnUses = await prisma.invoicePayment.findMany({
      where: { tenantId, creditNoteId: cn.id, status: { not: "VOID" } },
    });
    expect(Number(cn.amount)).toBe(10);
    expect(Number(cn.amountUsed)).toBe(cnUses.reduce((s, p) => s + Number(p.amount), 0));
    expect(Number(cn.amount) - Number(cn.amountUsed)).toBe(0);
    expect(cn).toMatchObject({ status: "APPLIED", appliedToInvoiceId: inv.id });
    expect(cn.appliedAt).not.toBeNull();
  });

  // T5
  it("the online card payment: one CREDIT_CARD payment and one SETTLED CARD request in the same group", async () => {
    const inv = await prisma.invoice.findUniqueOrThrow({
      where: { tenantId_invoiceNumber: { tenantId, invoiceNumber: "E2E-FIX-INV-ONLINECARD" } },
      include: { payments: true },
    });
    expect(inv.status).toBe("PAID");
    expect(inv.payments).toHaveLength(1);
    const pay = inv.payments[0];
    expect(pay.method).toBe("CREDIT_CARD");
    expect(pay.paymentGroupId).toBeTruthy();
    const reqs = await prisma.buyerPaymentRequest.findMany({
      where: { tenantId, paymentGroupId: pay.paymentGroupId },
    });
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({
      kind: "CARD",
      status: "SETTLED",
      customerId: inv.customerId,
      invoiceId: inv.id,
      stripeSessionId: null,
    });
    expect(reqs[0].providerPaymentId).toBeTruthy();
    expect(reqs[0].decidedAt).not.toBeNull();
    expect(Number(reqs[0].amount)).toBe(Number(pay.amount));
  });

  // T6
  it("the freight posting equals the real split, the ledger replays to the product row, and today's true-up is 4.00", async () => {
    const posting = await postingOf();
    const alloc = await prisma.purchaseOrderChargeAllocation.findUniqueOrThrow({
      where: { id: posting.chargeAllocationId },
    });
    const plan = planLandedProduct(
      { inStock: 6, k: 0, openOrderPieces: 0, standard: false, ledgerGap: false },
      [
        {
          allocationId: alloc.id,
          allocated: Number(alloc.amount),
          qtyReceived: 10,
          accepted: 10,
          laterPieces: 0,
        },
      ],
    );
    const want = plan.lines[0];
    expect({
      allocated: Number(posting.allocated),
      toStock: Number(posting.toStock),
      toOpenOrders: Number(posting.toOpenOrders),
      toCogs: Number(posting.toCogs),
      mode: posting.mode,
      received: Number(posting.received),
      alreadyInvoiced: Number(posting.alreadyInvoiced),
    }).toEqual({
      allocated: want.allocated,
      toStock: want.toStock,
      toOpenOrders: want.toOpenOrders,
      toCogs: want.toCogs,
      mode: want.mode,
      received: want.received,
      alreadyInvoiced: want.alreadyInvoiced,
    });
    expect(plan.costValue).toBe(6);
    expect([Number(posting.inStock), Number(posting.openOrderPieces)]).toEqual([6, 0]);

    const { product, movements } = await freight();
    expect(movements.map((m) => m.type)).toEqual(["PURCHASE", "SALE", "LANDED_COST"]);
    expect(posting.stockMovementId).toBe(movements[2].id);
    const fold = foldLedger(movements, { isStandard: false, averageCost: product.averageCost });
    expect(fold.unplaceableAtStock).toBeNull();
    expect(Number(fold.stock)).toBe(6);
    expect(Number(fold.avg)).toBe(3);
    expect(Number(product.currentStock)).toBe(Number(fold.stock));
    expect(Number(product.averageCost)).toBe(Number(fold.avg));
    expect(await trueUpToday()).toBe(4);
  });

  it("the freight rows are the ones the brief names", async () => {
    const { product, movements } = await freight();
    const po = await prisma.purchaseOrder.findUniqueOrThrow({
      where: { tenantId_poNumber: { tenantId, poNumber: "E2E-FIX-PO-FREIGHT" } },
      include: { items: true },
    });
    expect(po.status).toBe("RECEIVED");
    expect(po.items).toHaveLength(1);
    expect(Number(po.items[0].qtyReceived)).toBe(10);
    const bill = await prisma.vendorBill.findUniqueOrThrow({
      where: { tenantId_billNumber: { tenantId, billNumber: "E2E-FIX-BILL-FREIGHT" } },
    });
    expect(Number(bill.totalOwed)).toBe(10);
    expect(bill.purchaseOrderId).toBeNull();
    const charges = await prisma.purchaseOrderCharge.findMany({
      where: { tenantId, poId: po.id },
      include: { allocations: true },
    });
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ kind: "ACTUAL", vendorBillId: bill.id });
    expect(Number(charges[0].amount)).toBe(10);
    expect(charges[0].postRequestedAt).not.toBeNull();
    expect(charges[0].postedAt).not.toBeNull();
    expect(charges[0].allocations).toHaveLength(1);
    expect(Number(charges[0].allocations[0].amount)).toBe(10);
    const order = await prisma.order.findFirstOrThrow({
      where: { tenantId, orderNumber: "E2E-FIX-ORD-FREIGHT" },
    });
    const [buy, sale, landed] = movements;
    expect([buy.reference, Number(buy.quantity), Number(buy.unitCost)]).toEqual([
      "E2E-FIX-PO-FREIGHT",
      10,
      2,
    ]);
    expect([Number(buy.avgCostAfter), Number(buy.stockAfter)]).toEqual([2, 10]);
    expect([sale.reference, Number(sale.quantity)]).toEqual([`ORDER:${order.id}`, -4]);
    expect([Number(sale.avgCostAfter), Number(sale.stockAfter)]).toEqual([2, 6]);
    expect([Number(landed.quantity), Number(landed.costValue)]).toEqual([0, 6]);
    expect([Number(landed.avgCostAfter), Number(landed.stockAfter)]).toEqual([3, 6]);
    expect(product.name.toLowerCase()).not.toContain("case");
    expect([Number(product.currentStock), Number(product.averageCost)]).toEqual([6, 3]);
  });

  // T7
  it("a second run adds nothing, and a run in a new year brings the freight dates back into range", async () => {
    const count = async () => {
      const { product } = await freight();
      const inv = (n: string) => ({ tenantId, invoiceNumber: n });
      return {
        product: await prisma.product.count({ where: { tenantId, sku: "E2E-FIX-FREIGHT" } }),
        po: await prisma.purchaseOrder.count({
          where: { tenantId, poNumber: "E2E-FIX-PO-FREIGHT" },
        }),
        bill: await prisma.vendorBill.count({
          where: { tenantId, billNumber: "E2E-FIX-BILL-FREIGHT" },
        }),
        order: await prisma.order.count({
          where: { tenantId, orderNumber: "E2E-FIX-ORD-FREIGHT" },
        }),
        invoices: await prisma.invoice.count({
          where: {
            tenantId,
            invoiceNumber: {
              in: ["E2E-FIX-INV-FREIGHT", "E2E-FIX-INV-CREDITUSED", "E2E-FIX-INV-ONLINECARD"],
            },
          },
        }),
        payments: await prisma.invoicePayment.count({
          where: {
            tenantId,
            invoice: {
              OR: [inv("E2E-FIX-INV-CREDITUSED"), inv("E2E-FIX-INV-ONLINECARD")],
            },
          },
        }),
        movements: await prisma.stockMovement.count({ where: { tenantId, productId: product.id } }),
        charges: await prisma.purchaseOrderCharge.count({
          where: { tenantId, po: { poNumber: "E2E-FIX-PO-FREIGHT" } },
        }),
        postings: await prisma.purchaseOrderChargePosting.count({
          where: { tenantId, productId: product.id },
        }),
        advances: await prisma.advancePayment.count({
          where: { tenantId, reference: "E2E-FIX-ADV-USED" },
        }),
        notes: await prisma.creditNote.count({
          where: { tenantId, creditNoteNumber: "E2E-FIX-CN-USED" },
        }),
        requests: await prisma.buyerPaymentRequest.count({
          where: {
            tenantId,
            kind: "CARD",
            status: "SETTLED",
            invoice: { invoiceNumber: "E2E-FIX-INV-ONLINECARD" },
          },
        }),
        carrier: await prisma.tenant.count({ where: { slug: "e2e-carrier" } }),
      };
    };
    const once = await count();
    expect(once).toEqual({
      product: 1,
      po: 1,
      bill: 1,
      order: 1,
      invoices: 3,
      payments: 3,
      movements: 3,
      charges: 1,
      postings: 1,
      advances: 1,
      notes: 1,
      requests: 1,
      carrier: 1,
    });
    runSeed(dbUrl);
    expect(await count()).toEqual(once);

    // Last year: the posting, the charge and the freight movement fall out of this year's range.
    const lastYear = new Date(utcMidnight().getTime() - 400 * DAY);
    const posting = await postingOf();
    const before = {
      toCogs: Number(posting.toCogs),
      toStock: Number(posting.toStock),
      stock: Number((await freight()).product.currentStock),
      avg: Number((await freight()).product.averageCost),
    };
    await prisma.purchaseOrderChargePosting.update({
      where: { id: posting.id },
      data: { effectiveAt: lastYear },
    });
    const { movements } = await freight();
    await prisma.stockMovement.update({
      where: { id: movements[2].id },
      data: { effectiveAt: lastYear },
    });
    const charge = await prisma.purchaseOrderCharge.findFirstOrThrow({
      where: { tenantId, po: { poNumber: "E2E-FIX-PO-FREIGHT" } },
    });
    await prisma.purchaseOrderCharge.update({
      where: { id: charge.id },
      data: { postRequestedAt: lastYear, postedAt: lastYear },
    });
    expect(await trueUpToday()).toBe(0);

    runSeed(dbUrl);
    expect(await trueUpToday()).toBe(4);
    const after = await freight();
    expect(after.movements.map((m) => m.type)).toEqual(["PURCHASE", "SALE", "LANDED_COST"]);
    const t = after.movements.map((m) => m.effectiveAt.getTime());
    expect(t[0]).toBeLessThan(t[1]);
    expect(t[1]).toBeLessThan(t[2]);
    expect(t[2]).toBe(utcMidnight().getTime());
    const again = await postingOf();
    expect(again.effectiveAt.getTime()).toBe(utcMidnight().getTime());
    expect({
      toCogs: Number(again.toCogs),
      toStock: Number(again.toStock),
      stock: Number(after.product.currentStock),
      avg: Number(after.product.averageCost),
    }).toEqual(before);
    expect(await count()).toEqual(once);
  }, 600_000);

  it("W-3665: one draft dated 30 days back, and a run brings a moved date back without a second row", async () => {
    const load = () =>
      prisma.invoice.findMany({
        where: { tenantId, invoiceNumber: "E2E-FIX-INV-OLDDRAFT" },
        include: { items: true },
      });
    const shape = (rows: Awaited<ReturnType<typeof load>>) =>
      rows.map((r) => ({
        status: r.status,
        orderId: r.orderId,
        daysOld: (utcMidnight().getTime() - r.issueDate.getTime()) / DAY,
        lines: r.items.length,
      }));
    const want = [{ status: "DRAFT", orderId: null, daysOld: 30, lines: 1 }];
    const [first] = await load();
    expect(shape(await load())).toEqual(want);
    await prisma.invoice.update({ where: { id: first.id }, data: { issueDate: utcMidnight() } });
    runSeed(dbUrl);
    const again = await load();
    expect(shape(again)).toEqual(want);
    expect(again[0].id).toBe(first.id);
  }, 300_000);

  it("W-3665: one draft bill dated 30 days back, with no product on its line", async () => {
    const bills = await prisma.vendorBill.findMany({
      where: { tenantId, billNumber: "E2E-FIX-BILL-OLDDRAFT" },
      include: { items: true },
    });
    expect(
      bills.map((b) => ({
        status: b.status,
        daysOld: (utcMidnight().getTime() - b.billDate!.getTime()) / DAY,
        products: b.items.map((i) => i.productId),
      })),
    ).toEqual([{ status: "DRAFT", daysOld: 30, products: [null] }]);
  });

  // T8
  it("the older fixture products keep their stock and average cost", async () => {
    const after = await stockOf();
    expect([...after.keys()].sort()).toEqual([...untouched].sort());
    for (const sku of untouched) {
      const was = stockBefore.get(sku) ?? { stock: 500, avg: null };
      expect(after.get(sku)).toEqual(was);
    }
  });
});
