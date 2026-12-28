/**
 * W-3356, real Postgres, throwaway `qa-*` tenants, dummy data. A first pack of 5 on a product with goods on the shelf: when
 * the bills already counted each case as pieces, the question's refusal says what came in and what went out. Nothing else
 * changes: every answer keeps its figures, now and after every later step (T6). Literals only. DB lane.
 */
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { MovementType, Prisma } from "@prisma/client";
import { AuditService } from "../audit/audit.service";
import { AddonService } from "../billing/addon.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { IdempotencyService } from "../common/idempotency.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { NumberingService } from "../import/numbering.service";
import { ProductAliasService } from "../import/product-alias.service";
import { InventoryService } from "../inventory/inventory.service";
import { applyStockMovements, type StockMovementRow } from "../inventory/stock-movements";
import { decrementStockForSale } from "../orders/order-stock";
import { OrdersService } from "../orders/orders.service";
import { INVOICE_EDIT_STUBS } from "../orders/testing/invoice-edit-stubs";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { PrismaService } from "../prisma/prisma.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../returns/inline-returns.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { applyPackIntroduction } from "./pack-intro-apply";
import { ProductsService } from "./products.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 6);
const BILL_DATE = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
const ASKED = "PACK_READING_REQUIRED";

interface World {
  tenantId: string;
  userId: string;
  customerId: string;
  supplierId: string;
  productId: string;
  bills: string[];
  orders: string[];
}

describeDb("W-3356: a first pack when the bills prove what came in", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let bills: VendorBillsService;
  let inventory: InventoryService;
  let products: ProductsService;
  let orders: OrdersService;
  let returns: InlineReturnsService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const stub = (value?: unknown) =>
      new Proxy(
        {},
        {
          get: (_t, p) =>
            p === "then" || typeof p === "symbol" ? undefined : jest.fn().mockResolvedValue(value),
        },
      ) as any;
    const config = { get: async () => null, getAll: async () => ({}) };
    const numbering = { reserveNext: async () => `N-${RUN}-${++seq}` };
    const m = await Test.createTestingModule({
      providers: [
        VendorBillsService,
        InventoryService,
        ProductsService,
        CreditNotesService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        entitlementAuthorityFromEntitlements,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: async () => false } },
        { provide: AddonService, useValue: { hasAddon: async () => false } },
        { provide: FeatureOverrideService, useValue: { get: async () => null } },
        { provide: FeatureConfigService, useValue: { getEffectiveMode: async () => "off" } },
        { provide: PlanCatalogService, useValue: { upgradeTargetForFlag: async () => null } },
        { provide: RouteFlowGateway, useValue: stub() },
        { provide: NumberingService, useValue: numbering },
        { provide: StockAlertService, useValue: stub({ notified: 0 }) },
        { provide: PlatformConfigService, useValue: stub({ key: null }) },
        { provide: SystemConfigService, useValue: config },
        {
          provide: DuplicateMatchService,
          useValue: {
            normalizeNumber: (raw: string) => (raw ?? "").toUpperCase(),
            findVendorBillDuplicate: async () => null,
            findScanDuplicate: async () => null,
          },
        },
        { provide: StorageService, useValue: stub([]) },
        { provide: ProductAliasService, useValue: stub() },
      ],
    }).compile();
    bills = m.get(VendorBillsService);
    inventory = m.get(InventoryService);
    products = m.get(ProductsService);
    const creditNotes = m.get(CreditNotesService);
    returns = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway: stub(),
      ledger: m.get(RegulatedLedgerService),
      creditNotes,
      numbering,
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(prisma, config as any),
      idempotency: new IdempotencyService(),
    });
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      creditNotes,
      gateway: stub(),
      ledger: stub(),
      commissionEngine: stub(),
      tenantCtx: ctx,
      invoicesService: {
        ...INVOICE_EDIT_STUBS,
        reconcileOrderDraftInvoice: async () => undefined,
        voidInvoicesForCancelledOrder: async () => undefined,
        voidInvoiceInTx: async () => undefined,
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      entitlements: { hasFlag: async () => true },
      systemConfig: config,
      notifications: stub(),
      messaging: stub(),
      inlineReturns: {},
      logger: new Logger("w3356"),
    });
  }, 120_000);

  afterAll(async () => {
    // Best effort, children first: a failed cleanup must never mask a test's own result.
    for (const tenantId of tenantIds) {
      const w = { where: { tenantId } };
      for (const clean of [
        () => prisma.vendorBillItem.deleteMany({ where: { vendorBill: { tenantId } } }),
        () => prisma.vendorBill.deleteMany(w),
        () => prisma.invoiceItem.deleteMany(w),
        () => prisma.invoice.deleteMany(w),
        () => prisma.stockLot.deleteMany(w),
        () => prisma.stockMovement.deleteMany(w),
        () => prisma.auditLog.deleteMany(w),
        () => prisma.orderItem.deleteMany(w),
        () => prisma.order.deleteMany(w),
        () => prisma.product.deleteMany(w),
      ])
        await clean().catch(() => undefined);
    }
    await prisma?.$disconnect();
  });

  const inT = <T>(w: { tenantId: string }, fn: () => Promise<T>) => ctx.run(w.tenantId, fn);
  const jwt = (w: World) => ({ sub: w.userId, role: "OPERATOR", tenantId: w.tenantId }) as any;

  async function world(): Promise<World> {
    const slug = assertTestTenant(`qa-w3356-${RUN}-${++seq}`, "pack-went-out.db.spec.ts");
    const { id: tenantId } = await prisma.tenant.create({ data: { slug, name: slug } });
    tenantIds.push(tenantId);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "Acme", contactName: "Acme", tenantId },
    });
    const supplier = await prisma.supplier.create({ data: { name: "Acme supply", tenantId } });
    const p = await prisma.product.create({
      data: { tenantId, name: `Widget ${slug}`, unit: "ea", pricePerUnit: 15 },
    });
    return {
      tenantId,
      userId: user.id,
      customerId: customer.id,
      supplierId: supplier.id,
      productId: p.id,
      bills: [],
      orders: [],
    };
  }

  /** A bill created and received the way the bill page does it. */
  async function receive(w: World, line: { qty: number; unitCost: number; packSize?: number }) {
    const items = [{ productId: w.productId, description: "Widget", ...line }];
    const made = await inT(w, () =>
      bills.create({ supplierId: w.supplierId, billDate: BILL_DATE, items } as any),
    );
    await inT(w, () => bills.receive(made.id, undefined, w.userId));
    w.bills.push(made.id);
    return made;
  }
  const stated = (w: World, pieces: number, cost: number, packSize = 5) =>
    receive(w, { qty: pieces / packSize, unitCost: cost * packSize, packSize });
  /** First received in boxes (`first`: the same money unless given), put back to draft, received again in pieces. */
  async function rewritten(w: World, pieces: number, cost: number, first = cost * 5) {
    const made = await receive(w, { qty: pieces / 5, unitCost: first });
    const items = [
      { productId: w.productId, description: "Widget", qty: pieces, unitCost: cost },
    ] as any;
    await inT(w, () => bills.revertToDraft(made.id, w.userId));
    await inT(w, () => bills.update(made.id, { items }, w.userId));
    await inT(w, () => bills.receive(made.id, undefined, w.userId));
  }

  /** An order line that left the shelf, booked by the one stock writer a sale uses. */
  async function sell(w: World, qty: number) {
    const n = ++seq;
    const money = { subtotal: qty * 75, total: qty * 75 };
    const base = { tenantId: w.tenantId, productId: w.productId, qty, unitPrice: 75 };
    const order = await prisma.order.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        orderNumber: `ORD-${RUN}-${n}`,
        tax: 0,
        status: "CONFIRMED",
        ...money,
      },
    });
    const [line] = await prisma.orderItem.createManyAndReturn({
      data: [{ ...base, orderId: order.id, name: "Widget", invoicedQty: qty, subtotal: qty * 75 }],
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        orderId: order.id,
        invoiceNumber: `INV-${RUN}-${n}`,
        status: "SENT",
        taxAmount: 0,
        ...money,
      },
    });
    await prisma.invoiceItem.create({
      data: {
        ...base,
        invoiceId: invoice.id,
        orderItemId: line.id,
        description: "Widget",
        subtotal: qty * 75,
      },
    });
    await inT(w, () =>
      prisma.tenantTransaction((tx) =>
        decrementStockForSale({ logger: console, tenantId: w.tenantId }, tx, [line as any], true, {
          orderId: order.id,
          notes: "CREATE",
          performedById: w.userId,
        }),
      ),
    );
    w.orders.push(order.id);
  }

  const move = (w: World, row: Partial<StockMovementRow>) =>
    prisma.$transaction((tx) =>
      applyStockMovements(tx, w.tenantId, [{ productId: w.productId, ...row } as StockMovementRow]),
    );
  /** Five days pass: everything stored so far moves back. */
  const days = (w: World) =>
    prisma.$executeRaw`UPDATE "StockMovement" SET "effectiveAt" = "effectiveAt" - interval '5 days',
      "createdAt" = "createdAt" - interval '5 days' WHERE "productId" = ${w.productId}`;

  const shelf = async (w: World) => {
    const p = await prisma.product.findUniqueOrThrow({ where: { id: w.productId } });
    return [Number(p.currentStock), Number(p.averageCost)];
  };
  /** The save of the first pack: "saved", or the body of the refusal. */
  const save = (w: World, reading?: string, costAnswer?: string, mayPinCost = true) =>
    inT(w, () =>
      prisma.tenantTransaction(async (tx) => {
        const data: Record<string, unknown> = { unitsPerBox: 5 };
        await applyPackIntroduction(tx as any, {
          tenantId: w.tenantId,
          productId: w.productId,
          from: null,
          to: 5,
          reading: reading as any,
          costAnswer: costAnswer as any,
          mayPinCost,
          data,
          actorId: w.userId,
        });
        await tx.product.update({ where: { id: w.productId }, data });
      }),
    ).then(
      () => "saved" as const,
      (e) => {
        if (!e?.response) throw e;
        const { message: _message, ...body } = e.response;
        return body;
      },
    );
  const cancel = (w: World) =>
    inT(w, () => orders.changeStatus(w.orders[0], { status: "CANCELLED" } as any, jwt(w)));

  const oneStated = async () => {
    const w = await world();
    await stated(w, 100, 10);
    await sell(w, 8);
    return w;
  };
  const twoBills = async () => {
    const w = await world();
    await rewritten(w, 100, 10);
    await sell(w, 8);
    await days(w);
    await stated(w, 100, 12);
    return w;
  };

  it("T1 stated bill, 8 out: the question says 100 came in and 8 went out", async () => {
    expect(await save(await oneStated())).toEqual({ code: ASKED, cameIn: 100, wentOut: 8 });
  });

  it("T2 rewritten bill, 8 out: the same", async () => {
    const w = await world();
    await rewritten(w, 100, 10);
    await sell(w, 8);
    expect(await save(w)).toEqual({ code: ASKED, cameIn: 100, wentOut: 8 });
  });

  it("T3 two bills with a sale between: 200 and 8; three bills: 250 and 18", async () => {
    expect(await save(await twoBills())).toEqual({ code: ASKED, cameIn: 200, wentOut: 8 });

    const w = await world();
    await stated(w, 100, 10);
    await sell(w, 8);
    await rewritten(w, 50, 13);
    await sell(w, 4);
    await stated(w, 100, 11.5);
    await sell(w, 6);
    expect(await save(w)).toEqual({ code: ASKED, cameIn: 250, wentOut: 18 });
  });

  it("T4 nothing out: 100 and 0, also when the order was cancelled", async () => {
    const w = await world();
    await stated(w, 100, 10);
    expect(await save(w)).toEqual({ code: ASKED, cameIn: 100, wentOut: 0 });

    const back = await oneStated();
    await cancel(back);
    expect(await save(back)).toEqual({ code: ASKED, cameIn: 100, wentOut: 0 });
  });

  // The rows can't tell these two from cases counted as pieces, so the question only says "If you bought ...".
  it("a bill corrected from 1 at 50 to 5 boxes at 10: 5 and 0, and Boxes still gives 25 at 2", async () => {
    // On screen: "If you bought 1 case of 5, your bills already counted it as 5."
    const w = await world();
    await rewritten(w, 5, 10);
    expect(await save(w)).toEqual({ code: ASKED, cameIn: 5, wentOut: 0 });
    expect(await save(w, "box", "box")).toBe("saved");
    expect(await shelf(w)).toEqual([25, 2]);
  });

  it("free goods corrected from 20 to 100 boxes: 100 and 0, and Boxes still gives 500 at 0", async () => {
    // On screen: "If you bought 20 cases of 5, your bills already counted them as 100."
    const w = await world();
    await rewritten(w, 100, 0);
    expect(await save(w)).toEqual({ code: ASKED, cameIn: 100, wentOut: 0 });
    expect(await save(w, "box")).toBe("saved");
    expect(await shelf(w)).toEqual([500, 0]);
  });

  describe("T5 guards: when the bills do not say it, the question is as it was, with no numbers", () => {
    const plain = (w: World, qty: number, unitCost: number) => receive(w, { qty, unitCost });
    const OFF: [string, (w: World) => Promise<unknown>][] = [
      ["a plain bill", (w) => plain(w, 100, 10)],
      ["one bill plain, one stated", (w) => plain(w, 20, 50).then(() => stated(w, 100, 10))],
      [
        "20 boxes and 100 pieces on two bills",
        (w) => plain(w, 20, 50).then(() => plain(w, 100, 10)),
      ],
      ["a pack of 12 on the bill", (w) => stated(w, 120, 10, 12)],
      ["a rewritten bill at different money", (w) => rewritten(w, 100, 10, 49)],
      [
        "a hand-typed purchase that quotes a bill number",
        async (w) => {
          const bill = await stated(w, 100, 10);
          await move(w, {
            type: MovementType.PURCHASE,
            quantity: 100,
            unitCost: new Prisma.Decimal(10),
            reference: bill.billNumber,
            notes: "Typed by hand",
            average: { receive: new Prisma.Decimal(10) },
          });
        },
      ],
      [
        "a stock count",
        (w) =>
          stated(w, 100, 10).then(() => move(w, { type: MovementType.ADJUSTMENT, quantity: 3 })),
      ],
      [
        "a cost set by hand",
        (w) =>
          stated(w, 100, 10).then(() =>
            inT(w, () => inventory.setCostBasis(w.productId, { unitCost: 11 } as any, w.userId)),
          ),
      ],
      [
        "a purchase-order receipt",
        (w) =>
          stated(w, 100, 10).then(() =>
            move(w, {
              type: MovementType.PURCHASE,
              quantity: 50,
              unitCost: new Prisma.Decimal(10),
              reference: `PO-${RUN}`,
              average: { receive: new Prisma.Decimal(10) },
            }),
          ),
      ],
      [
        "another business's bill with the same number",
        async (w) => {
          const mine = await plain(w, 100, 10);
          const other = await world();
          const theirs = await stated(other, 100, 10);
          await prisma.vendorBill.update({
            where: { id: theirs.id },
            data: { billNumber: mine.billNumber },
          });
          await prisma.vendorBillItem.updateMany({
            where: { vendorBillId: theirs.id },
            data: { productId: w.productId },
          });
          await prisma.vendorBillItem.updateMany({
            where: { vendorBillId: mine.id },
            data: { productId: null },
          });
        },
      ],
    ];
    it.each(OFF)("%s", async (_name, story) => {
      const w = await world();
      await story(w);
      await sell(w, 8);
      expect(await save(w)).toEqual({ code: ASKED });
    });
  });

  describe("T6 guard: every answer keeps the figures it had, now and after every later step", () => {
    const STEPS: Record<string, (w: World) => Promise<unknown>> = {
      "no step": async () => undefined,
      "next bill": (w) => days(w).then(() => stated(w, 100, 14)),
      "box returned": async (w) => {
        await prisma.order.update({ where: { id: w.orders[0] }, data: { status: "DELIVERED" } });
        const items = [{ productId: w.productId, qty: 5, boxes: 1, pieces: 0, restock: true }];
        const returnKey = `w3356-${RUN}-${++seq}`;
        const dto = { customerId: w.customerId, orderId: w.orders[0], items, returnKey } as any;
        await inT(w, () => returns.capture(dto, jwt(w)));
      },
      "order cancelled": cancel,
      "first bill voided": (w) => inT(w, () => bills.voidBill(w.bills[0], w.userId)),
      "back to draft, received again": (w) =>
        inT(w, () => bills.revertToDraft(w.bills[0], w.userId)).then(() =>
          inT(w, () => bills.receive(w.bills[0], undefined, w.userId)),
        ),
      "shelf counted at 60": async (w) => {
        const quantity = 60 - (await shelf(w))[0];
        const dto = { productId: w.productId, quantity, reason: "OTHER", notes: "Shelf count" };
        await inT(w, () => inventory.recordAdjustment(dto as any, w.userId));
      },
    };
    // [stock answer, cost answer (none: no right to see cost)], then count@cost after each step above, in order.
    // prettier-ignore
    const STATED: [string[], ...string[]][] = [
      [["box", "box"], "460@2", "560@4.1429", "465@2", "500@2", "-40@2", "RECEIVED_BEFORE_PACK 460@2", "60@2"],
      [["box", "piece"], "460@10", "560@10.7143", "465@10", "500@10", "-40@10", "RECEIVED_BEFORE_PACK 460@10", "60@10"],
      [["piece", "box"], "92@2", "192@8.25", "97@2", "100@2", "-8@2", "92@2", "60@2"],
      [["piece", "piece"], "92@10", "192@12.0833", "97@10", "100@10", "-8@10", "92@10", "60@10"],
      [["box"], "460@2", "560@4.1429", "465@2", "500@2", "-40@2", "RECEIVED_BEFORE_PACK 460@2", "60@2"],
      [["piece"], "92@10", "192@12.0833", "97@10", "100@10", "-8@10", "92@10", "60@10"],
    ];
    // Known gap, back to draft and received again: the average stays where the put-back set it. "box + box" and "box" are
    // 960@2.4347 (right 960@2.2083), "box + piece" is 960@12.174 (right 960@11.0417). Own item.
    // prettier-ignore
    const TWO_PRICES: [string[], ...string[]][] = [
      [["box", "box"], "960@2.2083", "1060@3.3207", "965@2.2083", "1000@2.2083", "460@2.4347", "960@2.4347", "60@2.2083"],
      [["box", "piece"], "960@11.0417", "1060@11.3208", "965@11.0417", "1000@11.0417", "460@12.174", "960@12.174", "60@11.0417"],
      [["piece", "box"], "192@2.2083", "292@6.2466", "197@2.2083", "200@2.2083", "92@2.2083", "192@2.2083", "60@2.2083"],
      [["piece", "piece"], "192@11.0417", "292@12.0548", "197@11.0417", "200@11.0417", "92@12", "192@10.9583", "60@11.0417"],
      [["box"], "960@2.2083", "1060@3.3207", "965@2.2083", "1000@2.2083", "460@2.4347", "960@2.4347", "60@2.2083"],
      [["piece"], "192@11.0417", "292@12.0548", "197@11.0417", "200@11.0417", "92@12", "192@10.9583", "60@11.0417"],
    ];
    const rows = [
      ...STATED.map(([a, ...f]) => [`stated bill, ${a.join(" + ")}`, oneStated, a, f] as const),
      ...TWO_PRICES.map(([a, ...f]) => [`two prices, ${a.join(" + ")}`, twoBills, a, f] as const),
    ];
    it.each(rows)(
      "%s",
      async (_name, story, [stock, cost], expected) => {
        const got: string[] = [];
        for (const step of Object.values(STEPS)) {
          const w = await story();
          expect(await save(w, stock, cost, cost !== undefined)).toBe("saved");
          const refused = await step(w).then(
            () => "",
            (e) => {
              if (!e?.response?.code) throw e;
              return `${e.response.code} `;
            },
          );
          got.push(`${refused}${(await shelf(w)).join("@")}`);
        }
        expect(got).toEqual(expected);
      },
      120_000,
    );
  });

  it("T7 guard: a box sold while the question is open, then Pieces: 91 at 10", async () => {
    const w = await oneStated();
    await save(w);
    await sell(w, 1);
    expect(await save(w, "piece")).toBe("saved");
    expect(await shelf(w)).toEqual([91, 10]);
  });

  it("T8 the product save by staff without cost rights: the two numbers, and no cost", async () => {
    const w = await oneStated();
    const refusal = await inT(w, () =>
      products.update(
        w.productId,
        { unitsPerBox: 5, expectedUnitsPerBox: null } as any,
        {
          packPrecondition: "client",
          costVia: "STAFF",
          actorId: w.userId,
          viewer: jwt(w),
        } as any,
      ),
    ).then(
      () => null,
      (e) => e.response,
    );
    expect(refusal).toEqual({
      code: ASKED,
      message: "This product holds stock or cost. Say whether its stock number is boxes or pieces.",
      cameIn: 100,
      wentOut: 8,
    });
  });
});
