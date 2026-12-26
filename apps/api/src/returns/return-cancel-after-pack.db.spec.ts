/**
 * SA-1093 Rule 4, rows C-1..3: a return's cancel after a Boxes answer takes out the restock in today's pieces. The factor
 * comes from the return's own movement, so a return made after the answer cancels at its own quantity.
 * SA-1093 A-1, rows C-4: a standard return received after the answer restocks in today's pieces.
 *
 * Throwaway `qa-retpack-<run>-<n>` tenants (approved by `assertTestTenant`). Runs only under jest.db.config.js.
 */
jest.mock("../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { roundMoney } from "@routeflow/pricing";
import { Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EncryptionService } from "../common/encryption.service";
import { IdempotencyService } from "../common/idempotency.service";
import {
  describeDb,
  requireLocalDatabaseUrl,
  waitForBlockedSession,
} from "../common/testing/db-spec";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { assertNoCutBelowCredit } from "../orders/edit-overpay-judge";
import { OrdersService } from "../orders/orders.service";
import { INVOICE_EDIT_STUBS } from "../orders/testing/invoice-edit-stubs";
import { PrismaService } from "../prisma/prisma.service";
import { recordPackChange } from "../products/pack-history";
import { applyPackIntroduction } from "../products/pack-intro-apply";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { fetchAccrualNetSales } from "../common/invoiced-sales";
import { SalesFactsService } from "../sales-facts/sales-facts.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { InlineReturnsService } from "./inline-returns.service";
import { bookRestockMovement } from "./returns-restock.util";
import { ReturnUndoService } from "./return-undo";
import { ReturnsController } from "./returns.controller";
import { ReturnsService } from "./returns.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("SA-1093 Rule 4: a return's cancel after a Boxes answer", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let returns: any;
  let inline: any;
  let door: ReturnsController;
  let orders: any;
  const tenantIds: string[] = [];
  let seq = 0;
  let numSeq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const numbering = {
      reserveNext: jest.fn().mockImplementation(async () => `N-RETPACK-${RUN}-${++numSeq}`),
    };
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        ReturnsService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: RouteFlowGateway, useValue: anyMethod },
        { provide: NumberingService, useValue: numbering },
      ],
    }).compile();
    returns = mod.get(ReturnsService);
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway: anyMethod,
      ledger: mod.get(RegulatedLedgerService),
      creditNotes: mod.get(CreditNotesService),
      numbering,
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(
        prisma,
        new SystemConfigService(prisma, new EncryptionService({ get: () => undefined } as any)),
      ),
      idempotency: new IdempotencyService(),
    });
    door = new ReturnsController(returns, inline, {} as any, {} as any);
    // C-6 writes its lines through the real merge and edit paths, built as b1050-delivered-edit.db.spec.ts does.
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      gateway: { emitOrderStatusChanged: jest.fn(), emitOrderCreated: jest.fn() },
      systemConfig: new SystemConfigService(
        prisma,
        new EncryptionService({ get: () => undefined } as any),
      ),
      entitlements: { hasFlag: async () => true },
      sellingRestrictions: {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      promotionsService: { activeForCatalog: async () => [] },
      tenantCtx,
      invoicesService: {
        revertLinkedInvoicesForOrderEdit: async () => undefined,
        resyncOrderInvoicesForEdit: async () => [],
        ...INVOICE_EDIT_STUBS,
        reconcileOrderDraftInvoice: async () => undefined,
      },
      logger: new Logger(OrdersService.name),
      inlineReturns: {},
      creditNotes: { settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }) },
    });
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    const tenantId = { in: tenantIds }; // at once: one tenant per case adds up
    const where = { where: { tenantId } };
    await prisma.returnParkedRestock.deleteMany(where).catch(swallow);
    await prisma.returnItem.deleteMany(where).catch(swallow);
    await prisma.return.deleteMany(where).catch(swallow);
    await prisma.orderCreditNote.deleteMany(where).catch(swallow);
    await prisma.creditNoteItem.deleteMany(where).catch(swallow);
    await prisma.creditNote.deleteMany(where).catch(swallow);
    await prisma.invoicePayment.deleteMany(where).catch(swallow);
    await prisma.invoiceItem.deleteMany(where).catch(swallow);
    await prisma.invoice.deleteMany(where).catch(swallow);
    await prisma.orderRevision.deleteMany({ where: { order: { tenantId } } }).catch(swallow);
    await prisma.orderItem.deleteMany(where).catch(swallow);
    await prisma.order.deleteMany(where).catch(swallow);
    await prisma.stockMovement.deleteMany({ where: { product: { tenantId } } }).catch(swallow);
    await prisma.product.deleteMany(where).catch(swallow);
    await prisma.customer.deleteMany(where).catch(swallow);
    await prisma.user.deleteMany(where).catch(swallow);
    await prisma.auditLog.deleteMany(where).catch(swallow);
    await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(swallow);
    await prisma?.$disconnect();
  }, 120_000);

  /** One delivered sale of 10 pieces of a product with no pack and no stock. */
  async function seed(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-retpack-${RUN}-${seq}-${label}`,
      "return-cancel-after-pack.db.spec.ts",
    );
    const { id: tenantId } = await prisma.tenant.create({ data: { slug, name: `ret ${slug}` } });
    tenantIds.push(tenantId);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: label, contactName: label, tenantId } as any,
    });
    const product = await prisma.product.create({
      data: {
        tenantId,
        name: `Widget ${slug}`,
        unit: "each",
        pricePerUnit: 10,
        currentStock: 0,
      } as any,
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-RETPACK-${RUN}-${seq}`,
        subtotal: 100,
        tax: 0,
        total: 100,
        status: "DELIVERED",
      } as any,
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        name: product.name,
        qty: 10,
        invoicedQty: 10, // B1659: a billed line carries its count, and its invoice line is linked (below)
        unitPrice: 10,
        subtotal: 100,
      } as any,
    });
    // The invoice is what makes the pieces "sold": without it the capture restocks nothing (SA-1060).
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-RETPACK-${RUN}-${seq}`,
        status: "SENT",
        subtotal: 100,
        taxAmount: 0,
        total: 100,
      },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        orderItemId: line.id,
        productId: product.id,
        description: "Widget",
        qty: 10,
        unitPrice: 10,
        subtotal: 100,
      },
    });
    return {
      tenantId,
      userId: user.id,
      customerId: customer.id,
      productId: product.id,
      orderId: order.id,
    };
  }
  type World = Awaited<ReturnType<typeof seed>>;

  const inTenant = (w: World, fn: () => Promise<any>): Promise<any> =>
    tenantCtx.run(w.tenantId, fn) as Promise<any>;
  const staff = (w: World) => ({
    sub: w.userId,
    username: "operator",
    role: "OPERATOR" as any,
    status: "ACTIVE" as any,
    forcePasswordChange: false,
    tenantId: w.tenantId,
    tenantSlug: "x",
  });
  const boxes = (w: World, to: number, whileOpen?: () => Promise<void>) =>
    inTenant(w, () =>
      prisma.tenantTransaction(async (tx) => {
        const data: Record<string, unknown> = { unitsPerBox: to };
        await applyPackIntroduction(tx as any, {
          tenantId: w.tenantId,
          productId: w.productId,
          from: null,
          to,
          reading: "box",
          data,
          actorId: null,
        });
        await tx.product.update({ where: { id: w.productId }, data });
        await whileOpen?.();
      }),
    );
  const stock = async (w: World) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id: w.productId } })).currentStock);
  const cancelRow = async (w: World) => {
    const rows = await prisma.stockMovement.findMany({
      where: { productId: w.productId, type: "RETURN", quantity: { lt: 0 } },
    });
    expect(rows).toHaveLength(1);
    return Number(rows[0].quantity);
  };

  let keySeq = 0;
  const inlineReturn = (w: World, pieces: number) =>
    inTenant(w, () =>
      inline.capture(
        {
          customerId: w.customerId,
          orderId: w.orderId,
          items: [{ productId: w.productId, qty: pieces, boxes: 0, pieces, restock: true }],
          returnKey: `retpack-${RUN}-${++keySeq}`,
        },
        staff(w),
      ),
    );
  const standardReturn = (w: World, qty: number) =>
    inTenant(w, async () => {
      const created = await returns.create(
        {
          orderId: w.orderId,
          reason: "EXCESS_ORDER",
          items: [{ productId: w.productId, qty, restock: true }],
        },
        w.userId,
        "CUSTOMER",
      );
      await returns.approve(created.id);
      await returns.receive(created.id, w.userId, { restock: true });
      return created;
    });

  it("C-1: an inline return of 3, then Boxes x24: the cancel takes out 72", async () => {
    const w = await seed("c1");
    const ret = await inlineReturn(w, 3);
    expect(await stock(w)).toBe(3);
    await boxes(w, 24);
    expect(await stock(w)).toBe(72);

    await inTenant(w, () => inline.cancel(ret.id, staff(w)));

    expect(await cancelRow(w)).toBe(-72);
    expect(await stock(w)).toBe(0);
  }, 60_000);

  it("C-1: two answers multiply", async () => {
    const w = await seed("c1two");
    const ret = await inlineReturn(w, 3);
    await boxes(w, 2);
    await boxes(w, 3);
    expect(await stock(w)).toBe(18);

    await inTenant(w, () => inline.cancel(ret.id, staff(w)));

    expect(await cancelRow(w)).toBe(-18);
  }, 60_000);

  it("C-2: a standard return of 3, then Boxes x24: the cancel takes out 72", async () => {
    const w = await seed("c2");
    const ret = await standardReturn(w, 3);
    expect(await stock(w)).toBe(3);
    await boxes(w, 24);

    await inTenant(w, () => returns.cancel(ret.id, staff(w)));

    expect(await cancelRow(w)).toBe(-72);
    expect(await stock(w)).toBe(0);
  }, 60_000);

  it("C-2: each restock row counts from its own day", async () => {
    const w = await seed("c2rows");
    const ret = await standardReturn(w, 3);
    await boxes(w, 24);
    await inTenant(w, () =>
      prisma.tenantTransaction((tx) =>
        bookRestockMovement(tx as any, {
          returnId: ret.id,
          productId: w.productId,
          pieces: 5 as any,
          userId: null,
        }),
      ),
    );
    expect(await stock(w)).toBe(77);

    await inTenant(w, () => returns.cancel(ret.id, staff(w)));

    expect(await cancelRow(w)).toBe(-77);
    expect(await stock(w)).toBe(0);
  }, 60_000);

  describe("C-5 (SA-1093 G5): a cancel that arrives while the answer is open waits for it", () => {
    const answerWhile = async (w: World, cancel: () => Promise<unknown>) => {
      let cancelling: Promise<unknown> | undefined;
      await boxes(w, 24, async () => {
        cancelling = cancel();
        await waitForBlockedSession(prisma);
      });
      await cancelling;
    };

    it("C-5a: a standard return of 3 takes out 72, back to 0", async () => {
      const w = await seed("c5a");
      const ret = await standardReturn(w, 3);

      await answerWhile(w, () => inTenant(w, () => returns.cancel(ret.id, staff(w))));

      expect(await cancelRow(w)).toBe(-72);
      expect(await stock(w)).toBe(0);
    }, 60_000);

    it("C-5b: an inline return of 3 takes out 72, back to 0", async () => {
      const w = await seed("c5b");
      const ret = await inlineReturn(w, 3);

      await answerWhile(w, () => inTenant(w, () => inline.cancel(ret.id, staff(w))));

      expect(await cancelRow(w)).toBe(-72);
      expect(await stock(w)).toBe(0);
    }, 60_000);
  });

  it("C-3: a return made after Boxes cancels at its own quantity", async () => {
    const inlineWorld = await seed("c3inline");
    await boxes(inlineWorld, 24);
    const made = await inlineReturn(inlineWorld, 3);
    expect(await stock(inlineWorld)).toBe(3);
    await inTenant(inlineWorld, () => inline.cancel(made.id, staff(inlineWorld)));
    expect(await cancelRow(inlineWorld)).toBe(-3);

    const standardWorld = await seed("c3standard");
    await boxes(standardWorld, 24);
    const ret = await standardReturn(standardWorld, 3);
    await inTenant(standardWorld, () => returns.cancel(ret.id, staff(standardWorld)));
    expect(await stock(standardWorld)).toBe(0);
  }, 60_000);

  describe("Record return, one sale billed in two sizes (W-3008)", () => {
    /** 4 old packs for 20.00, then 1 pack of today's size for 5.00. */
    const twoSizes = async (oldPack: number, pack: number) => {
      const w = await seed(`two${oldPack}`);
      const t = { tenantId: w.tenantId, productId: w.productId, unitPrice: 5 };
      const invoice = await prisma.invoice.findFirstOrThrow({ where: { orderId: w.orderId } });
      await prisma.product.update({ where: { id: w.productId }, data: { unitsPerBox: oldPack } });
      await inTenant(w, () =>
        prisma.tenantTransaction((tx: any) =>
          oldPack === 1
            ? applyPackIntroduction(tx, {
                tenantId: w.tenantId,
                productId: w.productId,
                from: null,
                to: pack,
                reading: "piece",
                data: {},
                actorId: null,
              })
            : recordPackChange(tx, { ...t, to: pack }),
        ),
      );
      await prisma.product.update({
        where: { id: w.productId },
        data: { unitsPerBox: pack, currentStock: 1000 },
      });
      const old = await prisma.orderItem.findFirstOrThrow({ where: { orderId: w.orderId } });
      const was = { qty: 4, unitPrice: 5, subtotal: 20 };
      await prisma.orderItem.update({ where: { id: old.id }, data: { ...was, invoicedQty: 4 } });
      await prisma.invoiceItem.updateMany({
        where: { invoiceId: invoice.id },
        data: { ...was, unitsPerBox: oldPack },
      });
      const box = { ...t, qty: pack, boxes: 1, pieces: 0, unitsPerBox: pack, subtotal: 5 };
      const added = await prisma.orderItem.create({
        data: { ...box, orderId: w.orderId, name: "Widget", invoicedQty: pack } as any,
      });
      await prisma.invoiceItem.create({
        data: { ...box, invoiceId: invoice.id, orderItemId: added.id, description: "Widget" },
      });
      const money = { subtotal: 25, total: 25 };
      await prisma.order.update({ where: { id: w.orderId }, data: money });
      await prisma.invoice.update({ where: { id: invoice.id }, data: money });
      return { ...w, invoiceId: invoice.id, names: { [old.id]: "old", [added.id]: "new" } };
    };
    type Two = Awaited<ReturnType<typeof twoSizes>>;
    /** Records the return as the dialog does (no line named): each row as [line, pieces, credit]. */
    const record = async (w: Two, count: { boxes: number; pieces: number }) => {
      await inTenant(w, () =>
        inline.capture(
          {
            customerId: w.customerId,
            orderId: w.orderId,
            items: [{ productId: w.productId, qty: 1, ...count, restock: true }],
            returnKey: `rettwo-${RUN}-${++keySeq}`,
          },
          staff(w),
        ),
      );
      const last = await prisma.return.findFirstOrThrow({
        where: { orderId: w.orderId },
        orderBy: { createdAt: "desc" },
        include: { items: { orderBy: { id: "asc" } } },
      });
      return last.items
        .map((i) => [w.names[i.sourceOrderItemId ?? ""] ?? null, Number(i.qty), Number(i.subtotal)])
        .sort((x, y) => String(y[0]).localeCompare(String(x[0])));
    };
    const pcs = (pieces: number) => ({ boxes: 0, pieces });

    it.each([
      [12, 24, [0.83, 0.84, 0.83]],
      [24, 12, [0.42, 0.41, 0.42]],
    ])(
      "sold in %i, then %i: 2 pieces come off the older line",
      async (was, now, [first, second, third]) => {
        const w = await twoSizes(was, now);
        expect(await record(w, pcs(2))).toEqual([["old", 2, first]]);
        expect(await record(w, pcs(2))).toEqual([["old", 2, second]]); // together 4 pieces, to the cent
        await prisma.invoice.update({ where: { id: w.invoiceId }, data: { status: "PAID" } });
        expect(await record(w, pcs(2))).toEqual([["old", 2, third]]);
      },
    );

    it("a box is a box of the line it comes off", async () => {
      const w = await twoSizes(12, 24);
      expect(await record(w, { boxes: 1, pieces: 0 })).toEqual([["old", 12, 5]]);
      expect(await record(w, pcs(36))).toEqual([["old", 36, 15]]);
      expect(await record(w, { boxes: 1, pieces: 0 })).toEqual([["new", 24, 5]]);
    });

    it("more boxes than one line holds: each is a box of the line it comes off", async () => {
      const w = await twoSizes(12, 24);
      expect(await record(w, { boxes: 5, pieces: 0 })).toEqual([
        ["old", 48, 20],
        ["new", 24, 5],
      ]);
    });

    it("a box never comes off a line sold loose", async () => {
      const w = await twoSizes(12, 24);
      const at = { createdAt: new Date(Date.now() - 86_400_000) }; // the oldest line: 4 singles at 5.00
      const one = { qty: 4, unitPrice: 5, subtotal: 20, tenantId: w.tenantId, ...at };
      const loose = await prisma.orderItem.create({
        data: { ...one, orderId: w.orderId, productId: w.productId, name: "Widget" } as any,
      });
      await prisma.invoiceItem.create({
        data: {
          ...one,
          unitsPerBox: 1,
          invoiceId: w.invoiceId,
          productId: w.productId,
          orderItemId: loose.id,
          description: "Widget",
        },
      });
      expect(await record(w, { boxes: 1, pieces: 0 })).toEqual([["old", 12, 5]]);
      expect(await record(w, { boxes: 4, pieces: 0 })).toEqual([
        ["old", 36, 15],
        ["new", 24, 5],
      ]);
    });

    it.each([
      ["before", 1],
      ["after", 24],
    ])(
      "4 singles billed %s the pack of 24, and a new box: the box is 5.00, a single is 5.00",
      async (_, unitsPerBox) => {
        const w = await twoSizes(1, 24);
        const old = Object.keys(w.names).find((id) => w.names[id] === "old")!;
        await prisma.invoiceItem.updateMany({ where: { orderItemId: old }, data: { unitsPerBox } });
        expect(await record(w, { boxes: 1, pieces: 0 })).toEqual([["new", 24, 5]]); // was the 4 singles first: 24.17
        expect(await record(w, pcs(1))).toEqual([["old", 1, 5]]);
        const other = await twoSizes(1, 24);
        expect(await record(other, pcs(24))).toEqual([["new", 24, 5]]);
      },
    );

    it("more than the older line has left: the other line if it holds them all, else the older one first", async () => {
      const w = await twoSizes(12, 24);
      expect(await record(w, pcs(40))).toEqual([["old", 40, 16.67]]);
      expect(await record(w, pcs(10))).toEqual([["new", 10, 2.08]]);
      expect(await record(w, pcs(20))).toEqual([
        ["old", 8, 3.33],
        ["new", 12, 2.5],
      ]);
    });

    it("never more back than was sold, on a line or in all", async () => {
      const w = await twoSizes(12, 24);
      expect(await record(w, pcs(72))).toEqual([
        ["old", 48, 20],
        ["new", 24, 5],
      ]);
      await expect(record(w, pcs(1))).rejects.toThrow("already returned"); // today's answer
    });

    it("rows written in one save: the older sale line first, not the lower id", async () => {
      const w = await twoSizes(12, 24);
      const [old] = Object.keys(w.names);
      const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: w.invoiceId } });
      const same = { unitsPerBox: 12, createdAt: new Date() };
      for (const r of rows) {
        const isOld = r.orderItemId === old;
        const id = `${isOld ? "f" : "0"}${r.id.slice(1)}`; // the newer line sorts first by id
        const piece = isOld ? {} : { qty: 1, boxes: 0, pieces: 1, subtotal: 0.42 };
        await prisma.invoiceItem.update({ where: { id: r.id }, data: { id, ...same, ...piece } });
      }
      expect(await record(w, pcs(2))).toEqual([["old", 2, 0.83]]);
    });

    it("the tax ledger takes back from the line the credit came off", async () => {
      const w = await twoSizes(12, 24);
      const { tenantId } = w;
      const { id: trackedCategoryId } = await prisma.trackedCategory.create({
        data: { tenantId, name: "Deposit", taxType: "EXCISE_PER_UNIT", rate: 0.1 } as any,
      });
      const at = new Date();
      const sold = await prisma.invoiceItem.findMany({ where: { invoiceId: w.invoiceId } });
      // booked in one save, so they share a date and only the random id orders them: the new line's comes first
      for (const li of sold) {
        const isNew = w.names[li.orderItemId!] === "new";
        await prisma.regulatedSalesLedger.create({
          data: {
            id: `${isNew ? "0" : "f"}${randomUUID().slice(1)}`,
            tenantId,
            trackedCategoryId,
            orderId: w.orderId,
            orderItemId: li.orderItemId,
            invoiceId: w.invoiceId,
            invoiceItemId: li.id,
            qty: li.qty,
            unitBasisQty: isNew ? 24 : 48,
            netSales: li.subtotal,
            soldAt: at,
            createdAt: at,
            periodBucket: at.toISOString().slice(0, 7),
          },
        });
      }
      expect(await record(w, { boxes: 0, pieces: 6 })).toEqual([["old", 6, 2.5]]);
      const back = await prisma.regulatedSalesLedger.findMany({
        where: { tenantId, entryType: "REVERSAL" },
      });
      expect(back.map((r) => [w.names[r.orderItemId!], Number(r.netSales)])).toEqual([
        ["old", -2.5],
      ]);
      await prisma.regulatedSalesLedger.deleteMany({ where: { tenantId } });
      await prisma.trackedCategory.deleteMany({ where: { tenantId } });
    });

    describe("Create Return, naming its line", () => {
      const lineOf = (w: Two, name: string) =>
        Object.keys(w.names).find((id) => w.names[id] === name)!;
      const shelf = async (w: Two) =>
        Number(
          (await prisma.product.findUniqueOrThrow({ where: { id: w.productId } })).currentStock,
        ) - 1000;
      /** What the form sends: a plain line's own count, or boxes and pieces on a line stored so. */
      const create = (w: Two, counts: Array<[string, object]>, role = "OPERATOR") =>
        inTenant(w, () =>
          returns.create(
            {
              orderId: w.orderId,
              reason: "CUSTOMER_REFUSED",
              items: counts.map(([line, count]) => ({
                productId: w.productId,
                orderItemId: lineOf(w, line),
                ...count,
              })),
            },
            w.userId,
            role,
          ),
        );
      /** Create, approve, receive, refund: [refund, pieces back on the shelf]. */
      const through = async (
        w: Two,
        counts: Array<[string, object]>,
        role?: string,
        dto?: { method: "EXTERNAL_REFUND" },
      ) => {
        const before = await shelf(w);
        const { id } = await create(w, counts, role);
        await inTenant(w, () => returns.approve(id));
        await inTenant(w, () => returns.receive(id, w.userId, { restock: true }));
        const { refundEstimate } = await inTenant(w, () => returns.findOne(id));
        await inTenant(w, () => returns.processRefund(id, dto, staff(w)));
        const done = await prisma.return.findUniqueOrThrow({ where: { id } });
        expect(refundEstimate).toBe(Number(done.refundAmount)); // the screen shows what is paid
        return [Number(done.refundAmount), (await shelf(w)) - before];
      };
      const box = { boxes: 1, pieces: 0 };
      /** The driver of a run that is at this customer's stop, with the order on it. */
      const onRun = async (w: World) => {
        const t = { tenantId: w.tenantId };
        const name = `driver-${randomUUID().slice(0, 8)}`;
        const login = { email: `${name}@example.invalid`, username: name, role: "DRIVER" };
        const user = await prisma.user.create({ data: { ...t, ...login } as any });
        const driver = await prisma.driver.create({ data: { ...t, userId: user.id } as any });
        const route = await prisma.route.create({ data: { ...t, name } as any });
        const at = { ...t, stopNumber: 1 };
        const stop = await prisma.routeStop.create({ data: { ...at, routeId: route.id } as any });
        const going = { ...t, scheduledDate: new Date(), status: "IN_PROGRESS" };
        const run = await prisma.routeRun.create({
          data: { ...going, routeId: route.id, driverId: driver.id } as any,
        });
        const here = { ...at, routeStopId: stop.id, customerId: w.customerId };
        const now = await prisma.routeRunStop.create({
          data: { ...here, routeRunId: run.id, status: "IN_PROGRESS", podPhotoUrls: [] } as any,
        });
        const data = { routeRunId: run.id, routeRunStopId: now.id };
        await prisma.order.update({ where: { id: w.orderId }, data });
        const actor = { ...staff(w), sub: user.id, username: name, role: "DRIVER" as any };
        return { actor, routeRunStopId: now.id };
      };

      it.each([
        [12, 24],
        [24, 12],
      ])("sold in %i, then %i: each line at its own size and price", async (was, now) => {
        const w = await twoSizes(was, now);
        expect(await through(w, [["old", { qty: 1 }]])).toEqual([5, was]);
        expect(await through(w, [["new", box]])).toEqual([5, now]);
        const both = await twoSizes(was, now);
        const count: Array<[string, object]> = [
          ["old", { qty: 2 }],
          ["new", box],
        ];
        expect(await through(both, count)).toEqual([15, 2 * was + now]);
      });

      it("never more than the line sold, less what came back on it", async () => {
        const w = await twoSizes(12, 24);
        await expect(create(w, [["old", { qty: 5 }]])).rejects.toMatchObject({ status: 400 });
        await expect(create(w, [["new", { boxes: 2, pieces: 0 }]])).rejects.toMatchObject({
          status: 400,
        });
        await create(w, [["old", { qty: 3 }]]);
        await expect(create(w, [["old", { qty: 2 }]])).rejects.toMatchObject({ status: 400 });
        await create(w, [["old", { qty: 1 }]]);
        await create(w, [["new", box]]);
        await expect(create(w, [["new", { boxes: 0, pieces: 1 }]])).rejects.toMatchObject({
          status: 400,
        });
      });

      it("counts what Record return took, and Record return counts it", async () => {
        const w = await twoSizes(12, 24);
        expect(await record(w, { boxes: 1, pieces: 0 })).toEqual([["old", 12, 5]]);
        await expect(create(w, [["old", { qty: 4 }]])).rejects.toMatchObject({ status: 400 });
        expect(await through(w, [["old", { qty: 3 }]])).toEqual([15, 36]);
        await expect(record(w, pcs(25))).rejects.toBeDefined(); // 24 are left, all on the new line
        expect(await record(w, pcs(24))).toEqual([["new", 24, 5]]);
        const other = await twoSizes(24, 12);
        expect(await through(other, [["new", box]])).toEqual([5, 12]);
        expect(await record(other, pcs(96))).toEqual([["old", 96, 20]]);
      });

      describe("4 packs of 24, then 2 boxes of 12: 48 of the 120 are back, both boxes among them", () => {
        /** Both boxes by Create Return, then `pieces` by Record return; the sale is then `days` old. */
        const partlyBack = async (days: number, pieces = 24) => {
          const w = await twoSizes(24, 12);
          const [id, two] = [lineOf(w, "new"), { qty: 24, boxes: 2, subtotal: 10 }];
          await prisma.orderItem.update({ where: { id }, data: { ...two, invoicedQty: 24 } });
          await prisma.invoiceItem.updateMany({ where: { orderItemId: id }, data: two });
          // billed after the pack became 12
          const bill = { where: { invoiceId: w.invoiceId }, data: { unitsPerBox: 12 } };
          await prisma.invoiceItem.updateMany(bill);
          const money = { subtotal: 30, total: 30 };
          await prisma.invoice.update({ where: { id: w.invoiceId }, data: money });
          expect(await through(w, [["new", { boxes: 2, pieces: 0 }]])).toEqual([10, 24]);
          expect(await record(w, pcs(pieces))).toEqual([["old", pieces, (pieces / 24) * 5]]);
          const at = new Date(Date.now() - days * 86_400_000);
          const [issueDate, createdAt] = [at, at];
          await prisma.invoice.update({
            where: { id: w.invoiceId },
            data: { issueDate, createdAt },
          });
          return w;
        };
        /** 24 more pieces: what holds the return, or the code it is refused with. */
        const more = async (w: Two, driver = false, sourceOrderId?: string) => {
          const { actor, ...stop } = driver ? await onRun(w) : { actor: staff(w) };
          return inTenant(w, () =>
            inline.capture(
              {
                customerId: w.customerId,
                orderId: w.orderId,
                items: [{ productId: w.productId, qty: 24, ...pcs(24), restock: true }],
                returnKey: `retmore-${RUN}-${++keySeq}`,
                ...{ ...stop, ...(sourceOrderId && { sourceOrderId }) },
              },
              actor,
            ),
          ).then(
            (r: any) => r.holdReason ?? "no question",
            (e: any) => e.getResponse?.().code ?? String(e),
          );
        };

        it.each([
          ["the office is asked for no reason", false],
          ["a driver's return isn't held", true],
        ])("sold 120 days ago, 24 more: %s", async (_t, driver) => {
          expect(await more(await partlyBack(120), driver)).toBe("no question");
        });

        it("sold this month, 24 more on another sale of 2 singles: the same", async () => {
          const w = await partlyBack(10);
          const t = { tenantId: w.tenantId, customerId: w.customerId };
          const line = {
            productId: w.productId,
            qty: 2,
            unitPrice: 1,
            subtotal: 2,
            unitsPerBox: 1,
          };
          const order = await prisma.order.create({
            data: { ...t, status: "DELIVERED", subtotal: 2, total: 2 } as any,
          });
          const { id: orderItemId } = await prisma.orderItem.create({
            data: { ...line, tenantId: w.tenantId, orderId: order.id, invoicedQty: 2 } as any,
          });
          const row = { ...line, tenantId: w.tenantId, orderItemId, description: "Widget" };
          await prisma.invoice.create({
            data: {
              ...{ ...t, orderId: order.id, invoiceNumber: `INV-TWOS-${order.id}` },
              ...{ status: "SENT", subtotal: 2, total: 2, items: { create: [row] } },
            } as any,
          });
          expect(await more(w, false, order.id)).toBe("no question");
        });

        it("all 120 back: 24 more still ask, and a driver's are held", async () => {
          expect(await more(await partlyBack(120, 96))).toBe(
            "INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED",
          );
          expect(await more(await partlyBack(120, 96), true)).toBe("ALREADY_RETURNED");
        });
      });

      it("the pack is cleared: each plain line still gives back only its own", async () => {
        const w = await twoSizes(24, 1);
        const plain = { qty: 3, unitsPerBox: null, boxes: null, pieces: null, subtotal: 15 };
        const id = lineOf(w, "new");
        await prisma.product.update({ where: { id: w.productId }, data: { unitsPerBox: null } });
        await prisma.orderItem.update({ where: { id }, data: { ...plain, invoicedQty: 3 } });
        await prisma.invoiceItem.updateMany({ where: { orderItemId: id }, data: plain });
        const money = { subtotal: 35, total: 35 };
        await prisma.invoice.update({ where: { id: w.invoiceId }, data: money });
        expect(await through(w, [["new", { qty: 3 }]])).toEqual([15, 3]);
        await expect(create(w, [["new", { qty: 1 }]])).rejects.toMatchObject({ status: 400 });
        expect(await through(w, [["old", { qty: 3 }]])).toEqual([15, 72]);
        await expect(create(w, [["old", { qty: 2 }]])).rejects.toMatchObject({ status: 400 });
        expect(await through(w, [["old", { qty: 1 }]])).toEqual([5, 24]);
      });

      const bookOut = (w: Two, pieces: number) =>
        prisma.stockMovement.create({
          data: {
            tenantId: w.tenantId,
            productId: w.productId,
            type: "SALE",
            quantity: -pieces,
            reference: `ORDER:${w.orderId}`,
          } as any,
        });

      /** Four boxes of 24 left, then the pack is cleared (or changed `to` another): one line, no other. */
      const onlyOld = async (pack = 24, to: number | null = null) => {
        const w = await twoSizes(pack, to ?? 1);
        await prisma.product.update({ where: { id: w.productId }, data: { unitsPerBox: to } });
        const added = { orderItemId: lineOf(w, "new") };
        await prisma.invoiceItem.deleteMany({ where: added });
        await prisma.orderItem.delete({ where: { id: added.orderItemId } });
        await bookOut(w, 4 * pack);
        return w;
      };

      describe.each([
        ["before", null, "SENT"],
        ["after", 24, "SENT"],
        ["after", 24, "PAID"],
      ])("4 singles at 5.00, billed %s the pack of 24 (row pack %s, %s)", (_when, pack, status) => {
        const singles = async () => {
          const w = await onlyOld(1, 24);
          const bill = { where: { invoiceId: w.invoiceId } };
          await prisma.invoiceItem.updateMany({ ...bill, data: { unitsPerBox: pack } });
          await prisma.invoice.update({
            where: { id: w.invoiceId },
            data: { status: status as "SENT" | "PAID" },
          });
          return w;
        };

        it.each([1, 2, 4])("%i back: its price and its pieces, at both doors", async (n) => {
          const w = await singles();
          expect(await record(w, pcs(n))).toEqual([["old", n, 5 * n]]); // was 0.21, 0.42, 0.83
          expect(await shelf(w)).toBe(n);
          const named = await singles();
          expect(await through(named, [["old", { qty: n }]])).toEqual([5 * n, n]); // the goods waited
        });

        it("in parts through both doors: 20.00 and 4 in all, never a fifth", async () => {
          const w = await singles();
          expect(await record(w, pcs(1))).toEqual([["old", 1, 5]]);
          expect(await through(w, [["old", { qty: 2 }]])).toEqual([10, 2]);
          await expect(create(w, [["old", { qty: 2 }]])).rejects.toMatchObject({ status: 400 });
          expect(await record(w, pcs(1))).toEqual([["old", 1, 5]]);
          expect(await shelf(w)).toBe(4);
        });
      });

      it("a pack of 12, billed after it became 24: 12 pieces are one of its packs", async () => {
        const w = await onlyOld(12, 24);
        await prisma.invoiceItem.updateMany({
          where: { invoiceId: w.invoiceId },
          data: { unitsPerBox: 24 },
        });
        expect(await record(w, pcs(12))).toEqual([["old", 12, 5]]);
        expect(await through(w, [["old", { qty: 3 }]])).toEqual([15, 36]);
      });

      it("the pack is cleared and nothing is added: the same", async () => {
        const w = await onlyOld();
        expect(await through(w, [["old", { qty: 1 }]])).toEqual([5, 24]);
        expect(await record(w, pcs(24))).toEqual([["old", 24, 5]]);
        await expect(create(w, [["old", { qty: 3 }]])).rejects.toMatchObject({ status: 400 });
        expect(await through(w, [["old", { qty: 2 }]])).toEqual([10, 48]);
        await expect(create(w, [["old", { qty: 1 }]])).rejects.toMatchObject({ status: 400 });
      });

      it("billed after the pack was cleared: pieces past the bill still come back at 0.00, up to what left", async () => {
        const w = await onlyOld();
        await prisma.invoiceItem.updateMany({
          where: { orderItemId: lineOf(w, "old") },
          data: { unitsPerBox: null },
        });
        expect(await record(w, pcs(1))).toEqual([["old", 1, 5]]);
        const six = await record(w, pcs(6));
        expect(six.map(([, qty, money]) => [qty, money])).toEqual(
          expect.arrayContaining([
            [3, 15],
            [3, 0],
          ]),
        );
        await expect(record(w, pcs(90))).rejects.toMatchObject({ status: 400 });
        expect((await record(w, pcs(89))).map(([, qty, money]) => [qty, money])).toEqual([[89, 0]]);
      });

      /** The same four boxes billed after the pack was cleared (the row reads 1 a box); `singles` added since. */
      const billedAfterClear = async (singles = 0, pack = 24, to: number | null = null) => {
        const w = await (singles ? twoSizes(pack, 1) : onlyOld());
        await prisma.product.update({ where: { id: w.productId }, data: { unitsPerBox: to } });
        const bare = { unitsPerBox: null, boxes: null, pieces: null };
        await prisma.invoiceItem.updateMany({ where: { invoiceId: w.invoiceId }, data: bare });
        if (!singles) return w;
        const id = lineOf(w, "new");
        const line = { ...bare, qty: singles, subtotal: 5 * singles };
        await prisma.orderItem.update({ where: { id }, data: { ...line, invoicedQty: singles } });
        await prisma.invoiceItem.updateMany({ where: { orderItemId: id }, data: line });
        const money = { subtotal: 20 + 5 * singles, total: 20 + 5 * singles };
        await prisma.invoice.update({ where: { id: w.invoiceId }, data: money });
        await bookOut(w, 4 * pack + singles);
        return w;
      };

      it("billed after the pack was cleared: Create Return first, Record return still credits the rest", async () => {
        const w = await billedAfterClear();
        expect(await through(w, [["old", { qty: 1 }]])).toEqual([5, 24]);
        expect(await record(w, pcs(3))).toEqual([["old", 3, 15]]); // was 0.00
        const two = await billedAfterClear(2);
        expect(await through(two, [["old", { qty: 4 }]])).toEqual([20, 96]);
        expect(await record(two, pcs(1))).toEqual([["new", 1, 5]]); // was 0.00
        expect(await through(two, [["new", { qty: 1 }]])).toEqual([5, 1]);
      });

      it("billed after the pack was cleared: Record return first, Create Return gives back only the rest", async () => {
        const w = await billedAfterClear();
        expect(await record(w, pcs(2))).toEqual([["old", 2, 10]]);
        await expect(create(w, [["old", { qty: 5 }]])).rejects.toMatchObject({ status: 400 });
        expect(await through(w, [["old", { qty: 2 }]])).toEqual([10, 48]);
      });

      it("billed after the pack was cleared: one box counted as 24 pieces, the other 3 boxes still come in", async () => {
        const one = await billedAfterClear();
        await record(one, pcs(24)); // the bill's 20.00 and 20 pieces at 0.00, as on master
        expect(await through(one, [["old", { qty: 3 }]])).toEqual([0, 72]); // was refused: "Already returned: 4 of 4"
        await expect(create(one, [["old", { qty: 1 }]])).rejects.toMatchObject({ status: 400 });
        const two = await billedAfterClear(2);
        await record(two, pcs(96));
        expect(await through(two, [["new", { qty: 2 }]])).toEqual([0, 2]); // was refused
        await expect(create(two, [["new", { qty: 1 }]])).rejects.toMatchObject({ status: 400 });
      });

      it("Record return never uses up a line of a cleared product: all that left comes back", async () => {
        const w = await billedAfterClear(2);
        await record(w, pcs(24));
        const rest: Array<[string, object]> = [
          ["old", { qty: 3 }],
          ["new", { qty: 2 }],
        ];
        await expect(
          create(w, [...rest, ["new", { qty: 1 }] as [string, object]]),
        ).rejects.toMatchObject({ status: 400 });
        expect(await through(w, rest)).toEqual([0, 74]); // the bill's 30.00 is all credited
      });

      it("2 singles by Record return, then more than the bill has left: refunded at what is left", async () => {
        const w = await billedAfterClear(2);
        expect(await record(w, pcs(2))).toEqual([["old", 2, 10]]);
        const rest: Array<[string, object]> = [
          ["old", { qty: 3 }],
          ["new", { qty: 2 }],
        ];
        expect(await through(w, rest)).toEqual([20, 74]); // 25.00 asked, 20.00 left; was refused, the goods in
      });

      it("billed before the pack was cleared: a box by Record return, the rest in one Create Return", async () => {
        const w = await billedAfterClear(2);
        const held = { qty: 2, subtotal: 10 };
        const id = lineOf(w, "old");
        await prisma.orderItem.update({ where: { id }, data: { ...held, invoicedQty: 2 } });
        const row = { ...held, unitsPerBox: 24 };
        await prisma.invoiceItem.updateMany({ where: { orderItemId: id }, data: row });
        const money = { subtotal: 20, total: 20 };
        await prisma.invoice.update({ where: { id: w.invoiceId }, data: money });
        const sale = { productId: w.productId, reference: `ORDER:${w.orderId}` };
        await prisma.stockMovement.updateMany({ where: sale, data: { quantity: -50 } });
        expect(await record(w, pcs(24))).toEqual([["old", 24, 5]]);
        const rest: Array<[string, object]> = [
          ["old", { qty: 1 }],
          ["new", { qty: 2 }],
        ];
        expect(await through(w, rest)).toEqual([15, 26]); // 20.00 of 20.00, 50 pieces of 50
        expect(await shelf(w)).toBe(50);
      });

      /** 4 packs for 20.00 on one invoice, 2 singles for 10.00 on a newer one. */
      const onTwoBills = async (pack = 24, to: number | null = null) => {
        const w = await billedAfterClear(2, pack, to);
        const old = { where: { orderItemId: lineOf(w, "old") } };
        await prisma.invoiceItem.updateMany({ ...old, data: { unitsPerBox: pack } });
        const { id: _id, ...bill } = await prisma.invoice.findUniqueOrThrow({
          where: { id: w.invoiceId },
        });
        const own = { invoiceNumber: `${bill.invoiceNumber}-2`, subtotal: 10, total: 10 };
        const { id: secondId } = await prisma.invoice.create({
          data: { ...bill, ...own, createdAt: new Date() } as any,
        });
        const added = { where: { orderItemId: lineOf(w, "new") } };
        await prisma.invoiceItem.updateMany({ ...added, data: { invoiceId: secondId } });
        const rest = { subtotal: 20, total: 20 };
        await prisma.invoice.update({ where: { id: w.invoiceId }, data: rest });
        return { ...w, secondId };
      };

      describe("one return over two invoices (W-3008)", () => {
        type Bills = Awaited<ReturnType<typeof onTwoBills>>;
        const both: Array<[string, object]> = [
          ["old", { qty: 4 }],
          ["new", { qty: 2 }],
        ];
        /** What the return's memo paid on the older and the newer invoice, and the memos: [amount, left, status]. */
        const paid = async (w: Bills) => {
          const live = { method: "CREDIT_NOTE" as const, status: { not: "VOID" as const } };
          const on = async (invoiceId: string) =>
            (await prisma.invoicePayment.findMany({ where: { invoiceId, ...live } })).reduce(
              (sum, p) => sum + Number(p.amount),
              0,
            );
          const memos = await prisma.creditNote.findMany({
            where: { tenantId: w.tenantId },
            orderBy: { createdAt: "asc" },
          });
          return [
            await on(w.invoiceId),
            await on(w.secondId),
            ...memos.map((m) => [
              Number(m.amount),
              Number(m.amount) - Number(m.amountUsed),
              m.status,
            ]),
          ];
        };
        const used = (amount: number) => [amount, 0, "APPLIED"];

        it.each([
          ["its lines named", 24, both, 98],
          ["no line named", 24, [["", { qty: 6 }]], 98],
          ["no pack at any time", 1, both, 6],
          ["no pack at any time, no line named", 1, [["", { qty: 6 }]], 6],
        ])("%s: each invoice is credited for its own goods", async (_, pack, counts, back) => {
          const w = await onTwoBills(pack as number);
          expect(await through(w, counts as typeof both)).toEqual([30, back]); // was refused
          expect(await paid(w)).toEqual([20, 10, used(30)]);
          const more = { customerId: w.customerId, invoiceId: w.invoiceId, amount: 1 };
          await expect(inTenant(w, () => inline.creditNotes.create(more))).rejects.toMatchObject({
            status: 400, // 30.00 billed, 30.00 credited: nothing more on either invoice
          });
        });

        it("counts once: on the memo's page and in the sales figures", async () => {
          const w = await onTwoBills();
          await through(w, both);
          const memo = await prisma.creditNote.findFirstOrThrow({
            where: { tenantId: w.tenantId },
          });
          const page = await inTenant(w, () =>
            inline.creditNotes.findOneForUser(memo.id, staff(w)),
          );
          expect([page.amountApplied, page.paidOut]).toEqual([30, 0]);
          expect(page.uses.map((u: { amount: number }) => Number(u.amount)).sort()).toEqual([
            10, 20,
          ]);
          const window = { gte: new Date(Date.now() - 864e5), lte: new Date(Date.now() + 864e5) };
          const sales = await inTenant(w, () =>
            fetchAccrualNetSales(prisma as any, w.tenantId, window),
          );
          expect(sales).toMatchObject({ creditNotes: 30, externalRefunds: 0 });
        });

        it("in two parts, 20.00 then 10.00", async () => {
          const w = await onTwoBills();
          expect(await through(w, [both[0]])).toEqual([20, 96]);
          expect(await through(w, [both[1]])).toEqual([10, 2]);
          expect(await paid(w)).toEqual([20, 10, used(20), used(10)]);
        });

        const old1: typeof both = [["old", { qty: 1 }]];
        const old4: typeof both = [["old", { qty: 4 }]];
        const new1: typeof both = [["new", { qty: 1 }]];
        describe.each(["WRITTEN_OFF", "VOID", "not billed yet"])("one of the two: %s", (state) => {
          const without = async (w: Bills, which: "old" | "new") => {
            const id = which === "old" ? w.invoiceId : w.secondId;
            if (state !== "not billed yet")
              return prisma.invoice.update({ where: { id }, data: { status: state as any } });
            await prisma.orderItem.update({
              where: { id: lineOf(w, which) },
              data: { invoicedQty: 0 },
            });
            await prisma.invoiceItem.deleteMany({ where: { invoiceId: id } });
            return prisma.invoice.delete({ where: { id } });
          };

          // W-3157 (owner 12-26): goods never billed credit nothing; a bill written off or voided was billed once
          const never = state === "not billed yet";
          const mix: typeof both = [
            ["old", { qty: 2 }],
            ["new", { qty: 1 }],
          ];
          it.each([
            ["1 pack of the older", 24, 12, "old", old1, 5, 0],
            ["all 4 of the older", 24, 12, "old", old4, 10, 0],
            ["all 6 without the older", 24, 12, "old", both, 10, 10],
            ["2 of the older and 1 billed", 24, 12, "old", mix, 10, 5],
            ["1 of the newer", 24, 12, "new", new1, 5, 0],
            ["1 single from before a pack of 24", 1, 24, "old", old1, 5, 0],
          ] as const)("%s is paid as billed", async (_, pack, to, which, counts, due, unbilled) => {
            const w = await onTwoBills(pack, to);
            await without(w, which);
            const before = await shelf(w);
            const [credit, after] = await through(w, [...counts]); // was refused, the goods already in
            expect(credit).toBe(never ? unbilled : due);
            // the newer line with its bill dead has no pack to read: restock parked, not this rule
            expect(after > before).toBe(which === "old");
            expect(after).toBe(await shelf(w));
          });

          it("the pack since cleared, no line named: it comes off the invoice that can pay", async () => {
            const w = await onTwoBills(24, null);
            await without(w, "old");
            const one: typeof both = [["", { qty: 1 }]];
            expect(await through(w, one)).toEqual([5, 1]); // was refused, the goods already in
            expect(await through(w, one)).toEqual([5, 1]);
          });

          it("refused as before: the pack since cleared, or neither on a live invoice", async () => {
            const cleared = await onTwoBills(24, null);
            await without(cleared, "old");
            await expect(through(cleared, old1)).rejects.toMatchObject({ status: 400 });
            const none = await onTwoBills(24, 12);
            await without(none, "old");
            await prisma.invoiceItem.updateMany({
              where: { invoiceId: none.secondId },
              data: { qty: 0 },
            });
            await expect(through(none, old1)).rejects.toMatchObject({ status: 400 });
          });
        });

        // W-3157: never billed pieces over two returns, the first one kept or cancelled
        const notBilled = async (w: Bills) => {
          await prisma.orderItem.update({
            where: { id: lineOf(w, "old") },
            data: { invoicedQty: 0 },
          });
          await prisma.invoiceItem.deleteMany({ where: { invoiceId: w.invoiceId } });
          await prisma.invoice.delete({ where: { id: w.invoiceId } });
        };
        it("never billed first over two returns", async () => {
          const w = await onTwoBills(24, 12);
          await notBilled(w);
          expect((await through(w, old1))[0]).toBe(0);
          const two: typeof both = [
            ["old", { qty: 1 }],
            ["new", { qty: 1 }],
          ];
          expect((await through(w, two))[0]).toBe(5);
          // a driver never gets here: this order's pack is not known, as on master
          await expect(create(w, old1, "DRIVER")).rejects.toMatchObject({ status: 409 });
        });
        it("a cancelled return frees its never billed pieces", async () => {
          const w = await onTwoBills(24, 12);
          await notBilled(w);
          const { id } = await create(w, old4);
          await inTenant(w, () => returns.approve(id));
          await inTenant(w, () => returns.receive(id, w.userId, { restock: true }));
          await inTenant(w, () => returns.cancel(id, staff(w)));
          expect((await through(w, old4))[0]).toBe(0);
        });
        it("one line billed for 2 of its 4: the billed ones first, then the never billed", async () => {
          const w = await onTwoBills(24, 12);
          const id = lineOf(w, "old");
          await prisma.orderItem.update({ where: { id }, data: { invoicedQty: 2 } });
          await prisma.invoiceItem.updateMany({
            where: { orderItemId: id },
            data: { qty: 2, subtotal: 10 },
          });
          await prisma.invoice.update({
            where: { id: w.invoiceId },
            data: { subtotal: 10, total: 10 },
          });
          expect((await through(w, old1))[0]).toBe(5);
          expect((await through(w, [["old", { qty: 2 }]]))[0]).toBe(0);
        });

        it("with 10% tax", async () => {
          const w = await onTwoBills();
          const taxed = (id: string, net: number) =>
            prisma.invoice.update({
              where: { id },
              data: { taxAmount: net / 10, total: net * 1.1 },
            });
          await taxed(w.invoiceId, 20);
          await taxed(w.secondId, 10);
          expect(await through(w, both)).toEqual([33, 98]);
          expect(await paid(w)).toEqual([22, 11, used(33)]);
        });

        it.each([
          ["older", 0, 10, 20],
          ["newer", 20, 0, 10],
        ])("the %s invoice paid: its part stays as credit", async (which, first, second, left) => {
          const w = await onTwoBills();
          const id = which === "older" ? w.invoiceId : w.secondId;
          const { total: amount } = await prisma.invoice.update({
            where: { id },
            data: { status: "PAID" },
          });
          await prisma.invoicePayment.create({
            data: {
              invoiceId: id,
              tenantId: w.tenantId,
              amount,
              method: "CASH",
              status: "PAID",
            } as any,
          });
          expect(await through(w, both)).toEqual([30, 98]);
          expect(await paid(w)).toEqual([first, second, [30, left, "ISSUED"]]);
        });

        it("undone: both invoices owe again, the memo is void, the goods are off the shelf", async () => {
          const w = await onTwoBills();
          await through(w, both);
          const { id } = await prisma.return.findFirstOrThrow({ where: { orderId: w.orderId } });
          const undo = new ReturnUndoService(prisma, returns, inline.creditNotes, inline.gateway);
          await inTenant(w, () => undo.undo(id, staff(w)));
          expect(await paid(w)).toEqual([0, 0, [30, 30, "VOID"]]);
          expect(await shelf(w)).toBe(0);
          expect(await through(w, both)).toEqual([30, 98]);
        });

        it("cancelled before its refund: nothing was credited, and the next return pays in full", async () => {
          const w = await onTwoBills();
          const { id } = await create(w, both);
          await inTenant(w, () => returns.approve(id));
          await inTenant(w, () => returns.receive(id, w.userId, { restock: true }));
          await inTenant(w, () => returns.cancel(id, staff(w)));
          expect(await paid(w)).toEqual([0, 0]);
          expect(await through(w, both)).toEqual([30, 98]);
        });

        /** Record return of `pieces`: [line, pieces, credit] by row; what it showed first is what it saved. */
        const recordAsShown = async (w: Bills, pieces: number, driver = false, sale?: object) => {
          const { actor, ...stop } = driver ? await onRun(w) : { actor: staff(w) };
          const items = [{ productId: w.productId, qty: 1, ...pcs(pieces), restock: true }];
          const dto = { customerId: w.customerId, items, ...stop, ...sale };
          const shown = await inTenant(w, () => door.quoteInline(dto as any, actor));
          const returnKey = `retbills-${RUN}-${++keySeq}`;
          await inTenant(w, () =>
            inline.capture({ ...dto, orderId: w.orderId, returnKey } as any, actor),
          );
          const last = await prisma.return.findFirstOrThrow({
            where: { orderId: w.orderId },
            orderBy: { createdAt: "desc" },
            include: { items: true },
          });
          expect(shown.total).toBe(last.items.reduce((sum, i) => sum + Number(i.subtotal), 0));
          // the line it names first: the database gives the rows in no set order
          const rows = last.items.map((i) => [
            w.names[i.sourceOrderItemId ?? ""] ?? null,
            Number(i.qty),
            Number(i.subtotal),
          ]);
          return rows.sort((a, b) => Number(a[0] === null) - Number(b[0] === null));
        };
        it.each(["older", "newer"])(
          "a pack of 1, then none, the %s bill written off: all 6 back are 30.00",
          async (which) => {
            const w = await onTwoBills(1, null);
            const id = which === "older" ? w.invoiceId : w.secondId;
            const [status, data] = ["WRITTEN_OFF" as const, { pricePerUnit: 5 }];
            await prisma.product.update({ where: { id: w.productId }, data });
            await prisma.invoice.update({ where: { id }, data: { status } });
            const rows = (await recordAsShown(w, 6)).map(([, qty, credit]) => [qty, credit]);
            expect(rows.sort()).toEqual([
              [2, 10],
              [4, 20],
            ]);
          },
        );

        const asked = { response: { code: "INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED" } };
        describe("the pack emptied, a bill void or written off", () => {
          const emptied = async (dead: Array<"VOID" | "WRITTEN_OFF" | null>) => {
            const w = await onTwoBills(24, null);
            const where = { orderItemId: lineOf(w, "new") };
            const stored = { boxes: 0, pieces: 2, unitsPerBox: 24 };
            await prisma.orderItem.update({ where: { id: where.orderItemId }, data: stored });
            await prisma.invoiceItem.updateMany({ where, data: stored });
            await prisma.order.update({ where: { id: w.orderId }, data: { total: 30 } });
            for (const [n, id] of [w.invoiceId, w.secondId].entries())
              if (dead[n])
                await prisma.invoice.update({ where: { id }, data: { status: dead[n] } });
            return w;
          };
          const credit = (rows: any[][]) => rows.reduce((n, [, , paid]) => n + paid, 0);

          // As on master: with the pack gone, the dead bill's goods credit nothing. Was 30.00 in all.
          describe.each([
            ["the older void", ["VOID", null], 10],
            ["the older written off", ["WRITTEN_OFF", null], 10],
            ["the newer void", [null, "VOID"], 20],
            ["the newer written off", [null, "WRITTEN_OFF"], 20],
          ] as Array<[string, Array<"VOID" | "WRITTEN_OFF" | null>, number]>)(
            "%s",
            (_, dead, live) => {
              it.each([
                [false, [96, 2]], // the last step asked for a reason, a driver's was held
                [false, [24, 24, 50]],
                [false, [2, 96]],
                [true, [96, 2]],
                [true, [24, 24, 50]],
                [true, [2, 96]],
              ])(
                "by a driver %s, %j back: no reason asked, the live bill's money in all",
                async (by, parts) => {
                  const w = await emptied(dead);
                  let all = 0;
                  for (const n of parts) all += credit(await recordAsShown(w, n, by));
                  expect(roundMoney(all)).toBe(live);
                  const held = { orderId: w.orderId, holdReason: { not: null } };
                  expect(await prisma.return.count({ where: held })).toBe(0);
                  expect(await shelf(w)).toBe(98);
                  // all of it is back; two more, as on master: at 0.00 beside the live 4 packs [asked], else asked
                  const more = recordAsShown(w, 2);
                  if (live === 20) expect(await more).toEqual([[null, 2, 0]]);
                  else await expect(more).rejects.toMatchObject(asked);
                },
              );
            },
          );

          it.each(["VOID", "WRITTEN_OFF"] as const)(
            "the older %s, 24 back, then rows of 74 and 2: asked, 2 are too many",
            async (status) => {
              const w = await emptied([status, null]);
              await recordAsShown(w, 24);
              const row = (n: number) => ({ productId: w.productId, qty: 1, ...pcs(n) });
              const dto = { customerId: w.customerId, items: [row(74), row(2)] };
              const returnKey = `retrows-${RUN}-${++keySeq}`;
              const more = { ...dto, orderId: w.orderId, returnKey } as any;
              await expect(inTenant(w, () => inline.capture(more, staff(w)))).rejects.toMatchObject(
                asked,
              );
            },
          );

          // 98 pieces sold for 30.00, 20.00 of it live: 39.58 before, master 30.00
          it.each([null, 24])(
            "the older void, half of it billed again (its row stores %s), all 98 back: 20.00",
            async (unitsPerBox) => {
              const w = await emptied(["VOID", null]);
              const { id: _id, ...bill } = await prisma.invoice.findUniqueOrThrow({
                where: { id: w.secondId },
              });
              const again = await prisma.invoice.create({
                data: { ...bill, invoiceNumber: `${bill.invoiceNumber}-3` } as any,
              });
              const { id: _row, ...row } = await prisma.invoiceItem.findFirstOrThrow({
                where: { invoiceId: w.invoiceId, orderItemId: lineOf(w, "old") },
              });
              const half = { invoiceId: again.id, qty: 2, subtotal: 10, unitsPerBox };
              await prisma.invoiceItem.create({ data: { ...row, ...half } as any });
              expect(credit(await recordAsShown(w, 98))).toBe(20);
              expect(await shelf(w)).toBe(98);
            },
          );

          it.each([24, 96])("every bill void, %i back: no credit, on the shelf", async (n) => {
            const w = await emptied(["VOID", "VOID"]); // 24: 7.35 and nothing on the shelf before
            const rows = await recordAsShown(w, n, false, { sourceOrderId: w.orderId });
            expect([credit(rows), await shelf(w)]).toEqual([0, n]);
          });
        });

        describe.each([
          ["written off, nothing paid", "WRITTEN_OFF", 0],
          ["written off after 5.00 was paid", "WRITTEN_OFF", 5],
          ["void", "VOID", 0],
        ] as const)("the older bill %s", (_state, status, amount) => {
          /** The product still has its pack of 24, at 5.00, or it was emptied; a single is 5.00 then. */
          const dead = async (pack: number | null) => {
            const w = await onTwoBills(24, pack);
            const { tenantId, invoiceId } = w;
            await prisma.product.update({
              where: { id: w.productId },
              data: { pricePerUnit: 5 },
            });
            const where = { orderItemId: lineOf(w, "new") };
            const stored = { boxes: 0, pieces: 2, unitsPerBox: 24 };
            await prisma.orderItem.update({ where: { id: where.orderItemId }, data: stored });
            await prisma.invoiceItem.updateMany({ where, data: stored });
            const cash = { tenantId, invoiceId, amount, method: "CASH", status: "PAID" };
            if (amount) await prisma.invoicePayment.create({ data: cash as any });
            await prisma.invoice.update({ where: { id: invoiceId }, data: { status } });
            return w;
          };
          const newer = ["new", 2, 10];

          // The pack gone: as on master, nothing for the older bill's goods. Were 4.58, 19.58 and 20.00.
          it.each([
            [24, false, [newer, [null, 22, 4.58]], [newer, [null, 22, 0]]],
            [96, false, [newer, [null, 94, 19.58]], [newer, [null, 94, 0]]],
            [98, false, [newer, [null, 96, 20]], [newer, [null, 96, 0]]],
            [24, true, [newer, [null, 22, 4.58]], [[null, 24, 0]]], // a driver's come off the unbilled first
            [98, true, [newer, [null, 96, 20]], [newer, [null, 96, 0]]],
          ])(
            "Record return of %i, by a driver %s, the pack kept or gone",
            async (n, by, kept, gone) => {
              expect(await recordAsShown(await dead(24), n, by)).toEqual(kept);
              expect(await recordAsShown(await dead(null), n, by)).toEqual(gone);
            },
          );

          it("the pack gone, a single now 9.00: no credit for the older bill's goods", async () => {
            const w = await dead(null);
            const data = { pricePerUnit: 9 };
            await prisma.product.update({ where: { id: w.productId }, data });
            expect(await recordAsShown(w, 98)).toEqual([newer, [null, 96, 0]]); // was 20.00
          });

          it("96 back, then 2 more: with the pack kept it asks for the reason, as before", async () => {
            const w = await dead(24);
            expect(await recordAsShown(w, 96)).toEqual([newer, [null, 94, 19.58]]);
            await expect(recordAsShown(w, 2)).rejects.toMatchObject(asked);
          });

          it("Create Return of all 6: the same", async () => {
            const all: Array<[string, object]> = [
              ["old", { qty: 4 }],
              ["new", { boxes: 0, pieces: 2 }],
            ];
            for (const pack of [24, null])
              expect(await through(await dead(pack), all)).toEqual([10, 98]);
          });
        });

        /** The 2 singles on a bill each: three invoices. */
        const onThreeBills = async (pack: number) => {
          const w = await onTwoBills(pack);
          const { id: _id, ...bill } = await prisma.invoice.findUniqueOrThrow({
            where: { id: w.secondId },
          });
          const { id: _row, ...row } = await prisma.invoiceItem.findFirstOrThrow({
            where: { invoiceId: w.secondId },
          });
          const five = { subtotal: 5, total: 5 };
          const own = { ...five, invoiceNumber: `${bill.invoiceNumber}-3`, createdAt: new Date() };
          const third = await prisma.invoice.create({ data: { ...bill, ...own } as any });
          const one = { qty: 1, subtotal: 5 };
          await prisma.invoiceItem.create({
            data: { ...row, ...one, invoiceId: third.id } as any,
          });
          await prisma.invoiceItem.updateMany({ where: { invoiceId: w.secondId }, data: one });
          await prisma.invoice.update({ where: { id: w.secondId }, data: five });
          return w;
        };
        const packsAnd1: Array<[string, object]> = [
          ["old", { qty: 4 }],
          ["new", { qty: 1 }],
        ];
        const packs3And2: Array<[string, object]> = [
          ["old", { qty: 3 }],
          ["new", { qty: 2 }],
        ];

        /** 6 packs on one order line, billed as 4 (20.00) and 2 (10.00); the pack then set to `to`. */
        const billedAs4And2 = async (pack: number, to: number | null) => {
          const w = await onTwoBills(pack, to);
          const [old, added] = [lineOf(w, "old"), lineOf(w, "new")];
          const unitsPerBox = pack === 1 ? null : pack;
          await prisma.invoiceItem.updateMany({
            where: { orderItemId: { in: [old, added] } },
            data: { orderItemId: old, unitsPerBox },
          });
          await prisma.orderItem.delete({ where: { id: added } });
          const six = { qty: 6, invoicedQty: 6, subtotal: 30 };
          await prisma.orderItem.update({ where: { id: old }, data: six });
          const sale = { productId: w.productId, reference: `ORDER:${w.orderId}` };
          await prisma.stockMovement.updateMany({ where: sale, data: { quantity: -6 * pack } });
          return w;
        };

        it.each([
          ["singles", 1, null, [5], false],
          ["singles, 3 then 2", 1, null, [3, 2], false], // master refuses the last one too
          ["the pack gone since", 24, null, [5], false],
          ["the pack 12 since", 24, 12, [5], false],
          ["a driver, singles", 1, null, [5], true],
          ["a driver, the pack gone since", 24, null, [5], true],
        ] as Array<[string, number, number | null, number[], boolean]>)(
          "6 billed as 4 and 2, 5 back, the last one by Record return (%s): 5.00, 30.00 in all",
          async (_, pack, to, steps, driver) => {
            const w = await billedAs4And2(pack, to);
            for (const qty of steps)
              expect(await through(w, [["old", { qty }]])).toEqual([qty * 5, qty * pack]);
            // was refused: "part of it was already credited"
            expect(await recordAsShown(w, pack, driver)).toEqual([["old", pack, 5]]);
            await expect(create(w, [["old", { qty: 1 }]])).rejects.toMatchObject({ status: 400 });
          },
        );

        it("the last one by Record return, in steps: 3 packs, then 1 and a single, then the single", async () => {
          const w = await onTwoBills();
          expect((await through(w, [["old", { qty: 3 }]]))[0]).toBe(15);
          const next: Array<[string, object]> = [
            ["old", { qty: 1 }],
            ["new", { qty: 1 }],
          ];
          expect((await through(w, next))[0]).toBe(10);
          expect(await recordAsShown(w, 1)).toEqual([["new", 1, 5]]);
        });

        it.each([1, 24])(
          "three invoices, pack of %i: 5 back in one return, the last by Record return",
          async (pack) => {
            for (const [counts, left] of [
              [packs3And2, "old"],
              [packsAnd1, "new"],
            ] as const) {
              const w = await onThreeBills(pack);
              expect((await through(w, [...counts]))[0]).toBe(25);
              const pieces = left === "old" ? pack : 1;
              expect(await recordAsShown(w, pieces)).toEqual([[left, pieces, 5]]);
            }
          },
        );

        it.each([
          // the rows store the pack: 92 more come at 0.00, as on master; were 37.04 and 61.22
          ["on two bills", () => onTwoBills(), 30, 33.06],
          // the row stores none: 98 pieces for 30.00, the rest at 0.3061 each, never 5.00
          ["on one bill", () => billedAfterClear(2), 37.04, 61.22],
        ] as Array<[string, () => Promise<unknown>, number, number]>)(
          "more back than sold after the pack is gone, %s",
          async (_, make, a, b) => {
            for (const [pieces, credit] of [
              [121, a],
              [200, b],
            ]) {
              const rows = await recordAsShown((await make()) as Bills, pieces);
              expect(rows.reduce((sum, row) => sum + Number(row[2]), 0)).toBeCloseTo(credit, 5);
            }
          },
        );

        it("more back than sold: a size only ever lowers the credit, and singles keep their price", async () => {
          const w = await onlyOld(1, 24); // 4 singles billed at a pack of 24, the pack gone since
          await prisma.invoiceItem.updateMany({
            where: { invoiceId: w.invoiceId },
            data: { unitsPerBox: 24 },
          });
          const cleared = { tenantId: w.tenantId, productId: w.productId, to: null };
          await inTenant(w, () =>
            prisma.tenantTransaction((tx: any) => recordPackChange(tx, cleared)),
          );
          await prisma.product.update({ where: { id: w.productId }, data: { unitsPerBox: null } });
          const rows = await recordAsShown(w as unknown as Bills, 96);
          const all = rows.reduce((sum, row) => sum + Number(row[2]), 0);
          expect(all).toBeCloseTo(20, 5); // 92 past the sale at 0.00, were 19.17; not 480.00
          expect(await recordAsShown(await onTwoBills(1), 7)).toContainEqual([null, 1, 5]);
        });

        /** Another product on the older bill: 100.00, and 60.00 off that bill. */
        const withAnotherProduct = async (w: Bills) => {
          const other = { tenantId: w.tenantId, name: "Other", unit: "each", pricePerUnit: 100 };
          const { id: productId } = await prisma.product.create({ data: other as any });
          const row = { tenantId: w.tenantId, invoiceId: w.invoiceId, productId };
          const price = { description: "Other", qty: 1, unitPrice: 100, subtotal: 100 };
          await prisma.invoiceItem.create({ data: { ...row, ...price } as any });
          const money = { subtotal: 120, discount: 60, total: 60 };
          await prisma.invoice.update({ where: { id: w.invoiceId }, data: money });
          return w;
        };
        const unsold = async (w: Bills, pieces: number) =>
          (await recordAsShown(w, pieces)).filter(([line]) => line == null);

        it("one more than sold, never sold by the pack: the newest invoice's price", async () => {
          const w = await withAnotherProduct(await onTwoBills(1));
          expect(await unsold(w, 7)).toEqual([[null, 1, 5]]); // was 2.69
        });

        it("one box more than sold, the pack 24 then 12: the newest invoice's price", async () => {
          const w = (await twoSizes(24, 12)) as unknown as Bills;
          const { id: _id, ...bill } = await prisma.invoice.findUniqueOrThrow({
            where: { id: w.invoiceId },
          });
          const own = { invoiceNumber: `${bill.invoiceNumber}-2`, subtotal: 5, total: 5 };
          const second = await prisma.invoice.create({
            data: { ...bill, ...own, createdAt: new Date() } as any,
          });
          const added = { where: { orderItemId: lineOf(w, "new") } };
          await prisma.invoiceItem.updateMany({ ...added, data: { invoiceId: second.id } });
          expect(await unsold(w, 4 * 24 + 12 + 12)).toEqual([[null, 12, 5]]); // was 2.78
        });

        it.each([
          ["changed to 12", "before", 12, 24],
          ["changed to 12", "after", 12, 24],
          ["cleared, then 12 answered Boxes", "before", null, 288],
          ["cleared, then 12 answered Boxes", "after", null, 288],
        ])("one box of 24 more than sold, the pack %s, billed %s", async (_, when, to, size) => {
          const w = await onlyOld(24, to); // 4 boxes at 5.00
          if (to == null) await boxes(w, 12);
          const bill = { where: { invoiceId: w.invoiceId } };
          if (when === "after")
            await prisma.invoiceItem.updateMany({ ...bill, data: { unitsPerBox: 12 } });
          await prisma.invoiceItem.updateMany({ ...bill, data: { taxRate: 0.1 } });
          await prisma.invoice.update({
            where: { id: w.invoiceId },
            data: { taxAmount: 2, total: 22 },
          });
          expect(await record(w, { boxes: 5, pieces: 0 })).toEqual([
            ["old", 4 * size, 20],
            [null, size, 5],
          ]);
        });

        it.each([
          ["changed to 12", 12, 12],
          ["cleared, then 12 answered Boxes", null, 24],
          ["cleared, then 12 answered Boxes", null, 12],
        ])(
          "one of 4 boxes back, the pack %s: a driver may lower the line to 1, not to 0.5",
          async (_, to, billed) => {
            const w = await onlyOld(24, to);
            if (to == null) await boxes(w, 12);
            const bill = { where: { invoiceId: w.invoiceId } };
            await prisma.invoiceItem.updateMany({ ...bill, data: { unitsPerBox: billed } });
            await record(w, { boxes: 1, pieces: 0 });
            await prisma.invoice.update({ where: { id: w.invoiceId }, data: { status: "DRAFT" } });
            const lowered = async (qty: number) => {
              const held = await prisma.orderItem.findMany({ where: { orderId: w.orderId } });
              const at = {
                projected: [],
                held,
                postDelivery: false,
                locked: false,
                staffEdit: false,
              };
              const data = { qty, subtotal: 5 }; // the returned box's own money stays on the line
              return inTenant(w, () =>
                prisma.tenantTransaction(async (tx: any) => {
                  await tx.orderItem.updateMany({ where: { orderId: w.orderId }, data });
                  await assertNoCutBelowCredit(tx, w.tenantId, w.orderId, at as any);
                }),
              );
            };
            await expect(lowered(0.5)).rejects.toMatchObject({ response: { by: "qty" } });
            await expect(lowered(1)).resolves.toBeUndefined();
          },
        );

        it("more back than sold after the pack is gone: another product's discount stays on its own invoice", async () => {
          const w = await withAnotherProduct(await onTwoBills());
          expect(await unsold(w, 190)).toEqual([[null, 92, 0]]); // 23 were 4.69
          expect(await unsold(await withAnotherProduct(await onTwoBills()), 200)).toContainEqual([
            null,
            10,
            2.04,
          ]); // 10.00 + 10.00 for 98
        });

        it.each([
          ["12 since", 12, 30], // was 10.00
          ["the same", 24, 30],
          ["gone since", null, 10], // as on master; was 30.00
        ])("the older invoice written off, the pack %s: all of it back", async (_, to, credit) => {
          const w = await billedAs4And2(24, to);
          const status = { status: "WRITTEN_OFF" as const };
          await prisma.invoice.update({ where: { id: w.invoiceId }, data: status });
          const rows = await recordAsShown(w, 144);
          expect(rows.reduce((sum, row) => sum + Number(row[2]), 0)).toBe(credit);
        });

        it("a single credited by a staff memo: Record return of the other 5 gives back 25.00", async () => {
          const w = await onTwoBills(1);
          const { id } = await prisma.invoiceItem.findFirstOrThrow({
            where: { invoiceId: w.secondId },
          });
          const items = [{ invoiceItemId: id, qty: 1, amount: 5 }];
          const memo = { customerId: w.customerId, invoiceId: w.secondId, amount: 5, items };
          await inTenant(w, () => inline.creditNotes.create(memo as any));
          const rows = await recordAsShown(w, 5); // was refused
          expect(rows.reduce((sum, [, , credit]) => sum + Number(credit), 0)).toBe(25);
        });

        it("refunded twice, cancelled or gone: each refusal has the code the page reads, and nothing is paid again", async () => {
          const w = await onTwoBills();
          const ready = async (counts: Array<[string, object]>) => {
            const { id } = await create(w, counts);
            await inTenant(w, () => returns.approve(id));
            await inTenant(w, () => returns.receive(id, w.userId, { restock: true }));
            return id;
          };
          const refund = (id: string) =>
            inTenant(w, () => returns.processRefund(id, undefined, staff(w)));
          const code = "RETURN_ALREADY_RESOLVED";
          const refused = (status: number) => ({ status, response: { code } });
          const id = await ready([["old", { qty: 1 }]]);
          await refund(id);
          await expect(refund(id)).rejects.toMatchObject(refused(400));
          const other = await ready([["old", { qty: 1 }]]);
          const both2 = await Promise.allSettled([refund(other), refund(other)]);
          expect(both2.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
          expect(both2.find((r) => r.status === "rejected")).toMatchObject({
            reason: { response: { code } },
          });
          const gone = await ready([["old", { qty: 1 }]]);
          await inTenant(w, () => returns.cancel(gone, staff(w)));
          await expect(refund(gone)).rejects.toMatchObject(refused(400));
          await expect(refund(randomUUID())).rejects.toMatchObject(refused(404));
          expect((await paid(w)).slice(2)).toEqual([used(5), used(5)]);
        });

        it("5.00 already credited by staff: the refund is the 25.00 that is left", async () => {
          const w = await onTwoBills();
          const memo = { customerId: w.customerId, invoiceId: w.invoiceId, amount: 5 };
          await inTenant(w, () => inline.creditNotes.create(memo));
          expect(await through(w, both)).toEqual([25, 98]);
        });

        it("the form refuses nobody the price engine lets through, but without the add-on: as the save does", async () => {
          for (const who of ["OPERATOR", "TENANT_ADMIN", "own stop", "another stop", "no stop"])
            for (const on of [true, false]) {
              const w = await onTwoBills();
              const driver = who.endsWith("stop") && (await onRun(w));
              const other = who === "another stop" ? await onRun(await onTwoBills()) : driver;
              const actor = driver ? driver.actor : { ...staff(w), role: who as any };
              const at = other && who !== "no stop" && { routeRunStopId: other.routeRunStopId };
              const items = [{ productId: w.productId, qty: 1, ...pcs(1), restock: true }];
              const ask = { customerId: w.customerId, items, ...at };
              const key = { orderId: w.orderId, returnKey: `retwho-${RUN}-${++keySeq}` };
              const granted = jest.spyOn(inline.addonService, "hasAddon").mockResolvedValue(on);
              const said = (call: () => Promise<any>) =>
                inTenant(w, call).then(
                  () => "goes through",
                  (e) => [e.getStatus(), e.message],
                );
              const form = await said(() => door.quoteInline(ask as any, actor));
              const save = await said(() => door.captureInline({ ...ask, ...key } as any, actor));
              const priced = await said(() => inline.quoteService.quote(ask, actor));
              granted.mockRestore();
              expect([who, on, form]).toEqual([who, on, on ? priced : save]);
              const allowed = on && !["another stop", "no stop"].includes(who);
              expect([who, on, form, save].filter((x) => x === "goes through")).toHaveLength(
                allowed ? 2 : 0,
              );
            }
        });

        describe("Record return after a credit memo: what is left is credited, never refused (W-3008)", () => {
          /** Two bills of 4 and 2 packs at 5.00, less a discount, plus tax; `paid`: in cash, in full. */
          const billed = async (
            opts: {
              tax?: number;
              off?: number;
              paid?: boolean;
              pack?: number;
              to?: number | null;
            } = {},
          ) => {
            const w = await onTwoBills(1);
            for (const [id, net] of [
              [w.invoiceId, 20],
              [w.secondId, 10],
            ] as const) {
              const discount = net * (opts.off ?? 0);
              const taxAmount = roundMoney((net - discount) * (opts.tax ?? 0));
              const total = roundMoney(net - discount + taxAmount);
              const taxRate = opts.tax ?? 0;
              await prisma.invoiceItem.updateMany({ where: { invoiceId: id }, data: { taxRate } });
              const status = opts.paid ? { status: "PAID" as const } : {};
              const data = { discount, taxAmount, total, ...status };
              await prisma.invoice.update({ where: { id }, data });
              const cash = { method: "CASH" as const, status: "PAID" as const, amount: total };
              if (opts.paid)
                await prisma.invoicePayment.create({
                  data: { tenantId: w.tenantId, invoiceId: id, ...cash },
                });
            }
            return w;
          };
          /** A staff memo on the older bill (or `on`): by amount, naming its line, or naming one unit of it. */
          type Kind = "amount" | "line" | "unit";
          const kinds: Kind[] = ["amount", "line", "unit"];
          const memo = async (
            w: Bills,
            amount: number,
            kind: Kind = "amount",
            on = w.invoiceId,
          ) => {
            const line = await prisma.invoiceItem.findFirstOrThrow({ where: { invoiceId: on } });
            const items = [{ invoiceItemId: line.id, amount, ...(kind === "unit" && { qty: 1 }) }];
            const named = kind === "amount" ? {} : { items };
            const dto = { customerId: w.customerId, invoiceId: on, amount, ...named };
            return inTenant(w, () => inline.creditNotes.create(dto)) as Promise<{ id: string }>;
          };
          const ask = (w: Bills, pieces: number) => ({
            customerId: w.customerId,
            items: [{ productId: w.productId, qty: 1, boxes: 0, pieces, restock: true }],
          });
          /** What the form shows: the route's own answer, not the service's. */
          const quote = (w: Bills, pieces: number) =>
            inTenant(w, () => door.quoteInline(ask(w, pieces), staff(w))) as Promise<any>;
          const save = (w: Bills, pieces: number, resolution = "STORE_CREDIT") =>
            inTenant(w, () =>
              inline.capture(
                {
                  ...ask(w, pieces),
                  orderId: w.orderId,
                  resolution,
                  returnKey: `retmemo-${RUN}-${++keySeq}`,
                },
                staff(w),
              ),
            ) as Promise<any>;
          /** Quotes, saves, and answers the amount; the form and the save say the same. */
          const back = async (w: Bills, pieces: number) => {
            const shown = await quote(w, pieces);
            const saved = await save(w, pieces);
            expect(Number(saved.refundAmount)).toBe(shown.total);
            expect(saved.alreadyCredited).toBe(shown.alreadyCredited);
            const parts = shown.subtotal + shown.taxAmount + shown.categoryTax;
            expect(roundMoney(parts)).toBe(shown.total);
            expect(shown.productBreakdown[w.productId].total).toBe(shown.total);
            return shown.total as number;
          };
          /** Everything the customer was credited, tax included. */
          const given = async (w: Bills) => {
            const memos = await prisma.creditNote.findMany({
              where: { tenantId: w.tenantId, status: { not: "VOID" } },
            });
            return roundMoney(memos.reduce((sum, m) => sum + Number(m.amount), 0));
          };

          it.each([
            ["no pack at any time", 1, null, null],
            ["the pack cleared", 24, null, null],
            ["the pack changed", 24, 12, null],
            ["a first pack since, on the bills too", 1, 24, 24], // naming a unit was refused, or 1.25
          ])(
            "%s: 5.00 by amount, on a line or on one unit, then all 6 back: 25.00",
            async (_, pack, to, on) => {
              for (const kind of kinds) {
                const w = await billedAs4And2(pack, to);
                const bills = { invoiceId: { in: [w.invoiceId, w.secondId] } };
                if (on)
                  await prisma.invoiceItem.updateMany({ where: bills, data: { unitsPerBox: on } });
                await memo(w, 5, kind);
                expect(await quote(w, 6 * pack)).toMatchObject({ total: 25, alreadyCredited: 5 });
                expect(await back(w, 6 * pack)).toBe(25);
                expect([await given(w), await shelf(w)]).toEqual([30, 6 * pack]);
              }
            },
          );

          it.each([
            ["tax", 0.0825, 0],
            ["a discount", 0, 0.1],
            ["tax and a discount", 0.0825, 0.1],
          ])("%s: at once or in three parts, all credits are the bill", async (_, tax, off) => {
            for (const kind of kinds)
              for (const parts of [[6], [2, 2, 2], [1, 2, 3]]) {
                const w = await billed({ tax, off });
                await memo(w, 7.77, kind);
                for (const part of parts) await back(w, part);
                const bills = await prisma.invoice.findMany({ where: { orderId: w.orderId } });
                const total = roundMoney(bills.reduce((sum, b) => sum + Number(b.total), 0));
                expect([kind, parts, await given(w)]).toEqual([kind, parts, total]);
              }
          });

          it.each([
            [6, [0.667]],
            [6, [0.167, 0.167, 0.167, 0.167]],
            [24, Array(8).fill(0.042)], // each is stored as 1.008 pieces
          ])(
            "part boxes of %d by Create Return, the pack cleared, then the rest: no reason asked, 30.00 in all",
            async (pack, parts) => {
              for (const before of [0, 1]) {
                const w = await billedAs4And2(pack, null);
                if (before) await memo(w, before);
                for (const qty of parts) await through(w, [["old", { qty }]]);
                const gone = parts.reduce((n: number, qty) => n + Math.round(qty * pack), 0);
                await back(w, 6 * pack - gone);
                const shelved = Math.round((await shelf(w)) * 10) / 10;
                expect([before, await given(w), shelved]).toEqual([before, 30, 6 * pack]);
              }
            },
          );

          it("a refund in cash after a memo: with it, no more than was paid in", async () => {
            for (const tax of [0, 0.0825]) {
              const w = await billed({ tax, paid: true });
              await memo(w, 5);
              const { total } = await quote(w, 6);
              const { id } = await save(w, 6, "REFUND");
              const dto = { tender: "CASH", expectedAmount: total };
              await inTenant(w, () => inline.refund(id, dto, staff(w)));
              const done = await prisma.return.findUniqueOrThrow({ where: { id } });
              const cash = await prisma.invoicePayment.findMany({
                where: { method: "CASH", tenantId: w.tenantId },
              });
              const paidIn = roundMoney(cash.reduce((sum, p) => sum + Number(p.amount), 0));
              expect(roundMoney(Number(done.refundAmount) + 5)).toBe(paidIn);
            }
          });

          it("a memo after a part return, two memos, and a voided one", async () => {
            const after = await billed();
            expect(await back(after, 2)).toBe(10);
            await memo(after, 5);
            expect([await back(after, 4), await given(after)]).toEqual([15, 30]);

            const two = await billed();
            await memo(two, 5);
            await memo(two, 3, "unit", two.secondId);
            expect([await back(two, 6), await given(two)]).toEqual([22, 30]);

            const gone = await billed();
            const { id } = await memo(gone, 5, "unit");
            await inTenant(gone, () => inline.creditNotes.voidWithReversal(id, gone.userId));
            expect(await quote(gone, 6)).not.toHaveProperty("alreadyCredited");
            expect([await back(gone, 6), await given(gone)]).toEqual([30, 30]);
          });

          it("a memo made while the form shows 30.00: the save credits 25.00 and says 5.00 was before", async () => {
            const w = await billed();
            expect((await quote(w, 6)).total).toBe(30);
            await memo(w, 5);
            const saved = await save(w, 6);
            expect([Number(saved.refundAmount), saved.alreadyCredited]).toEqual([25, 5]);
          });

          it("the whole bill credited before: nothing is left, as before", async () => {
            const w = await billed();
            await memo(w, 20);
            await memo(w, 10, "amount", w.secondId);
            await expect(save(w, 6)).rejects.toMatchObject({
              response: { code: "RETURN_REFUND_OVER_LINE_HEADROOM", remaining: 0 },
            });
            expect([await given(w), await shelf(w)]).toEqual([30, 0]);
          });
        });
      });

      it.each([
        ["all that is left", 24, null, 24, 5, 25, 74, "OPERATOR"],
        ["one less", 24, null, 24, 4, 20, 73, "OPERATOR"],
        ["a driver", 24, null, 24, 5, 25, 74, "DRIVER"],
        ["2 packs recorded", 24, null, 48, 4, 20, 50, "OPERATOR"],
        ["5 pieces recorded", 24, null, 5, 5, 15.41, 74, "OPERATOR"],
        ["a pack of 12", 12, null, 12, 5, 25, 38, "OPERATOR"],
        ["the pack set to 1", 24, 1, 24, 5, 25, 74, "OPERATOR"],
        ["its lines named", 24, null, 24, 0, 25, 74, "OPERATOR"],
        ["the 2 singles recorded", 24, null, 2, 4, 20, 96, "OPERATOR"],
        ["the 2 singles recorded, lines named", 24, null, 2, 0, 15.42, 74, "OPERATOR"], // 25.00 asked
        ["the 2 singles recorded, a driver", 24, null, 2, 0, 15.42, 74, "DRIVER"],
      ])(
        "no line named after a Record return, %s: all of it comes in, credited up to what is still billed",
        async (_, pack, to, first, qty, credit, back, role) => {
          const w = await onTwoBills(pack, to);
          await record(w, pcs(first));
          const named: Array<[string, object]> = [
            ["old", { qty: 3 }],
            ["new", { qty: 2 }],
          ];
          // 24 pieces are a pack; once the singles' bill is used up, their pieces are credited on the old line's
          expect(await through(w, qty ? [["", { qty }]] : named, role)).toEqual([credit, back]);
        },
      );

      it.each([
        ["15.42 left for them on two bills", 15.42, 2, () => onTwoBills()],
        ["nothing left on one bill", 0, 24, () => billedAfterClear(2)],
      ])(
        "a driver's return with %s: saved at that, as a credit memo or in cash",
        async (_, left, first, sale) => {
          const rest: Array<[string, object]> = [
            ["old", { qty: 3 }],
            ["new", { qty: 2 }],
          ];
          for (const dto of [undefined, { method: "EXTERNAL_REFUND" as const }]) {
            const w = await sale();
            if (dto)
              for (const bill of await prisma.invoice.findMany({ where: { orderId: w.orderId } })) {
                const cash = { tenantId: w.tenantId, invoiceId: bill.id, method: "CASH" as const };
                await prisma.invoicePayment.create({ data: { ...cash, amount: bill.total } });
                await prisma.invoice.update({ where: { id: bill.id }, data: { status: "PAID" } });
              }
            await record(w, pcs(first));
            expect(await through(w, rest, "DRIVER", dto)).toEqual([left, 74]);
          }
        },
      );

      it("the older boxes back through Create Return, their bill row without a pack: a new box is still credited", async () => {
        const w = await twoSizes(12, 24);
        const own = { where: { orderItemId: lineOf(w, "old") } };
        await prisma.invoiceItem.updateMany({ ...own, data: { unitsPerBox: null } });
        await prisma.product.update({ where: { id: w.productId }, data: { unitsPerBox: null } });
        expect(await through(w, [["old", { qty: 4 }]])).toEqual([20, 48]);
        expect(await record(w, box)).toEqual([["new", 24, 5]]); // was refused
      });

      it("a return that names no line: the oldest line that holds the count, else oldest first", async () => {
        const unnamed = async (w: Two, qty: number) => {
          const dto = { orderId: w.orderId, reason: "CUSTOMER_REFUSED" };
          const items = [{ productId: w.productId, qty }];
          const { id } = await inTenant(w, () => returns.create({ ...dto, items }, w.userId));
          const rows = await prisma.returnItem.findMany({ where: { returnId: id } });
          return rows.map((i) => [w.names[i.sourceOrderItemId!], Number(i.qty)]).sort();
        };
        const w = await twoSizes(12, 24); // 4 old boxes, 1 new box stored as 24 pieces
        expect(await unnamed(w, 1)).toEqual([["old", 1]]); // was 409
        expect(await unnamed(w, 24)).toEqual([["new", 24]]);
        await expect(unnamed(w, 4)).rejects.toMatchObject({ status: 400 });
        expect(await unnamed(w, 3)).toEqual([["old", 3]]);
        const all = await twoSizes(12, 24);
        expect(await unnamed(all, 28)).toEqual([
          ["new", 24],
          ["old", 4],
        ]);
      });
    });
  });

  it("a Pieces answer changes nothing", async () => {
    const w = await seed("pieces");
    const ret = await inlineReturn(w, 3);
    await inTenant(w, () =>
      prisma.tenantTransaction(async (tx) => {
        const data: Record<string, unknown> = { unitsPerBox: 24 };
        await applyPackIntroduction(tx as any, {
          tenantId: w.tenantId,
          productId: w.productId,
          from: null,
          to: 24,
          reading: "piece",
          data,
          actorId: null,
        });
        await tx.product.update({ where: { id: w.productId }, data });
      }),
    );
    expect(await stock(w)).toBe(3);

    await inTenant(w, () => inline.cancel(ret.id, staff(w)));

    expect(await cancelRow(w)).toBe(-3);
  }, 60_000);

  describe("C-4 (SA-1093 A-1): a standard return of 3 received after the answer", () => {
    const SPLIT = { boxes: 0, pieces: 10 };
    const LABEL = { unitLabel: "Case", unitsPerBox: 1 };

    const sold = (w: World, shape: Record<string, unknown>) =>
      prisma.orderItem.updateMany({ where: { orderId: w.orderId }, data: shape as any });
    const stocked = (w: World, data: Record<string, unknown>) =>
      prisma.product.update({ where: { id: w.productId }, data: data as any });
    const newLine = async (w: World, shape: Record<string, unknown>) => {
      const product = await prisma.product.findUniqueOrThrow({ where: { id: w.productId } });
      await prisma.orderItem.create({
        data: {
          tenantId: w.tenantId,
          orderId: w.orderId,
          productId: w.productId,
          name: product.name,
          qty: 10,
          unitPrice: 10,
          subtotal: 100,
          ...shape,
        } as any,
      });
    };
    const parks = (w: World) =>
      prisma.returnParkedRestock.findMany({ where: { productId: w.productId } });
    const restockRow = async (w: World) => {
      const rows = await prisma.stockMovement.findMany({
        where: { productId: w.productId, type: "RETURN", quantity: { gt: 0 } },
      });
      expect(rows).toHaveLength(1);
      return [Number(rows[0].quantity), Number(rows[0].unitCost)];
    };
    /** Stock 5 goes to 120 at x24, on a line sold before the answer. */
    const beforeBoxes = async (label: string, shape: Record<string, unknown>) => {
      const w = await seed(label);
      await sold(w, shape);
      await stocked(w, { currentStock: 5, averageCost: 2.4 });
      await boxes(w, 24);
      expect(await stock(w)).toBe(120);
      return w;
    };

    it("C-4a: a box-split line sold before goes 120 to 192, at the converted average", async () => {
      const w = await beforeBoxes("c4a", SPLIT);

      await standardReturn(w, 3);

      expect(await stock(w)).toBe(192);
      expect(await restockRow(w)).toEqual([72, 0.1]);
      expect(await parks(w)).toHaveLength(0);
    }, 60_000);

    it("C-4b: a labelled line with a snapshot of 1, sold before, goes 120 to 192", async () => {
      const w = await beforeBoxes("c4b", LABEL);

      await standardReturn(w, 3);

      expect(await stock(w)).toBe(192);
      expect(await parks(w)).toHaveLength(0);
    }, 60_000);

    it("C-4c: two answers multiply: 30 goes to 48", async () => {
      const w = await seed("c4c");
      await sold(w, SPLIT);
      await stocked(w, { currentStock: 5 });
      await boxes(w, 2);
      await boxes(w, 3);
      expect(await stock(w)).toBe(30);

      await standardReturn(w, 3);

      expect(await stock(w)).toBe(48);
    }, 60_000);

    it("C-4d: one line before and one after on the same order park, and stock doesn't move", async () => {
      const w = await beforeBoxes("c4d", SPLIT);
      await newLine(w, SPLIT);

      await standardReturn(w, 3);

      expect(await stock(w)).toBe(120);
      const parked = await parks(w);
      expect(parked).toHaveLength(1);
      expect(parked[0].reason).toBe("the product is on order lines with different packs");
    }, 60_000);

    it("C-4e: a line sold after the answer adds its own 3", async () => {
      const w = await seed("c4e");
      await prisma.orderItem.deleteMany({ where: { orderId: w.orderId } });
      await stocked(w, { currentStock: 5 });
      await boxes(w, 24);
      await newLine(w, SPLIT);

      await standardReturn(w, 3);

      expect(await stock(w)).toBe(123);
      expect(await parks(w)).toHaveLength(0);
    }, 60_000);

    it("C-4f: a Pieces answer adds 3", async () => {
      const w = await seed("c4f");
      await sold(w, SPLIT);
      await stocked(w, { currentStock: 120 });
      await inTenant(w, () =>
        prisma.tenantTransaction(async (tx) => {
          const data: Record<string, unknown> = { unitsPerBox: 24 };
          await applyPackIntroduction(tx as any, {
            tenantId: w.tenantId,
            productId: w.productId,
            from: null,
            to: 24,
            reading: "piece",
            data,
            actorId: null,
          });
          await tx.product.update({ where: { id: w.productId }, data });
        }),
      );
      expect(await stock(w)).toBe(120);

      await standardReturn(w, 3);

      expect(await stock(w)).toBe(123);
    }, 60_000);

    it("C-4g: its cancel goes back to 120, because the row is dated after the answer", async () => {
      const w = await beforeBoxes("c4g", SPLIT);
      const ret = await standardReturn(w, 3);
      const [restocked] = await restockRow(w);

      await inTenant(w, () => returns.cancel(ret.id, staff(w)));

      expect(await cancelRow(w)).toBe(-restocked);
      expect(await stock(w)).toBe(120);
    }, 60_000);

    it("C-4h: sales facts still read the return's 3", async () => {
      const w = await beforeBoxes("c4h", SPLIT);
      const ret = await standardReturn(w, 3);
      const refundedAt = new Date();
      await prisma.return.update({
        where: { id: ret.id },
        data: { refundMethod: "EXTERNAL_REFUND", refundedAt } as any,
      });

      const events = await inTenant(w, () =>
        new SalesFactsService(prisma).productCreditEvents(w.tenantId, w.productId, {
          gte: new Date(refundedAt.getTime() - 60_000),
          lt: new Date(refundedAt.getTime() + 60_000),
        }),
      );

      expect(events.returned.map((r: { qty: number | null }) => r.qty)).toEqual([3]);
    }, 60_000);

    // A return's create blocks behind the answer too, so these rows run it first.
    it("C-4i: a receive that arrives while the answer is open waits for it: 120 goes to 192", async () => {
      const w = await seed("c4i");
      await sold(w, SPLIT);
      await stocked(w, { currentStock: 5, averageCost: 2.4 });
      const ret = await inTenant(w, async () => {
        const created = await returns.create(
          {
            orderId: w.orderId,
            reason: "EXCESS_ORDER",
            items: [{ productId: w.productId, qty: 3, restock: true }],
          },
          w.userId,
          "CUSTOMER",
        );
        await returns.approve(created.id);
        return created;
      });

      let receiving: Promise<unknown> | undefined;
      await boxes(w, 24, async () => {
        receiving = inTenant(w, () => returns.receive(ret.id, w.userId, { restock: true }));
        await waitForBlockedSession(prisma);
      });
      await receiving;

      expect(await stock(w)).toBe(192);
      expect(await restockRow(w)).toEqual([72, 0.1]);
      expect(await parks(w)).toHaveLength(0);
    }, 60_000);

    it("guard: a second product's line dated after the answer has no vote", async () => {
      const w = await beforeBoxes("c4other", SPLIT);
      const other = await prisma.product.create({
        data: { tenantId: w.tenantId, name: `Other ${w.tenantId}`, unit: "each", pricePerUnit: 10 },
      });
      await prisma.orderItem.create({
        data: {
          tenantId: w.tenantId,
          orderId: w.orderId,
          productId: other.id,
          name: other.name,
          qty: 10,
          unitPrice: 10,
          subtotal: 100,
          ...SPLIT,
        } as any,
      });

      await standardReturn(w, 3);

      expect(await stock(w)).toBe(192);
      expect(await parks(w)).toHaveLength(0);
    }, 60_000);

    it("guard: a cancelled line dated after the answer has no vote", async () => {
      const w = await beforeBoxes("c4cancelled", SPLIT);
      await newLine(w, { ...SPLIT, status: "CANCELLED" });

      await standardReturn(w, 3);

      expect(await stock(w)).toBe(192);
      expect(await parks(w)).toHaveLength(0);
    }, 60_000);

    it("guard: a line dated at the answer's own instant counts as after it", async () => {
      const w = await beforeBoxes("c4instant", SPLIT);
      const intro = await prisma.auditLog.findFirstOrThrow({
        where: { entityType: "Product", entityId: w.productId },
        orderBy: { createdAt: "desc" },
      });
      await prisma.orderItem.updateMany({
        where: { orderId: w.orderId },
        data: { createdAt: intro.createdAt },
      });

      await standardReturn(w, 3);

      expect(await stock(w)).toBe(123);
      expect(await parks(w)).toHaveLength(0);
    }, 60_000);

    it("W-3008: a plain line sold before adds 3 of today's 24, it no longer parks", async () => {
      const w = await beforeBoxes("c4plain", {});

      await standardReturn(w, 3);

      expect(await stock(w)).toBe(192);
      expect(await parks(w)).toHaveLength(0);
    }, 60_000);

    it.each([
      ["cleared", null],
      ["cleared, then 24", 24],
    ])(
      "W-3008: 2 back of a line of 12-packs, pack %s: 24, not 2",
      async (_name, to) => {
        const w = await seed("c4own");
        await stocked(w, { currentStock: 100, unitsPerBox: 12 });
        const change = (pack: number | null) =>
          inTenant(w, () =>
            prisma.tenantTransaction(async (tx) => {
              await recordPackChange(tx, {
                tenantId: w.tenantId,
                productId: w.productId,
                to: pack,
              });
              await tx.product.update({ where: { id: w.productId }, data: { unitsPerBox: pack } });
            }),
          );
        await change(null);
        if (to) await change(to);

        await standardReturn(w, 2);

        expect(await stock(w)).toBe(124);
        expect(await parks(w)).toHaveLength(0);
      },
      60_000,
    );

    it("guard: a line's own pack multiplies with the answer: 1 box of 3 at x8 is 24", async () => {
      const w = await seed("c4basis");
      await sold(w, { qty: 2, unitsPerBox: 3 });
      const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId: w.orderId } });
      await prisma.invoiceItem.updateMany({
        where: { tenantId: w.tenantId, productId: w.productId },
        data: { orderItemId: line.id, qty: 6, boxes: 2, pieces: 0, unitsPerBox: 3 } as any,
      });
      await stocked(w, { currentStock: 5 });
      await boxes(w, 8);
      expect(await stock(w)).toBe(40);

      await standardReturn(w, 1);

      expect(await parks(w)).toHaveLength(0);
      expect(await stock(w)).toBe(64);
    }, 60_000);

    // C-6h is C-4a, C-4b and the own-pack row above: none of them moves.
    describe("C-6 (SA-1093 A-3): a line rewritten after the answer reads by its stored unit", () => {
      const liveLine = (w: World) =>
        prisma.orderItem.findFirstOrThrow({
          where: { orderId: w.orderId, status: { not: "CANCELLED" } },
        });
      /** A plain line still open when Boxes x24 passes; its invoice comes with the delivery. */
      const openAtAnswer = async (label: string) => {
        const w = await seed(label);
        await prisma.invoiceItem.deleteMany({ where: { tenantId: w.tenantId } });
        await prisma.invoice.deleteMany({ where: { tenantId: w.tenantId } });
        await prisma.order.update({ where: { id: w.orderId }, data: { status: "PENDING" } });
        await stocked(w, { currentStock: 5 });
        await boxes(w, 24);
        return { w, line: await liveLine(w) };
      };
      /** The rewrite kept the line's old date and stamped today's pack, which is what makes it this shape. */
      const expectRewritten = async (w: World, soldAt: Date) => {
        const line = await liveLine(w);
        expect(line.createdAt).toEqual(soldAt);
        expect(line.unitsPerBox).toBe(24);
      };
      /** From stock 120 on the delivered order, so only the return moves it. */
      const returnOfThreeAddsThree = async (w: World) => {
        await prisma.order.update({ where: { id: w.orderId }, data: { status: "DELIVERED" } });
        await stocked(w, { currentStock: 120 });

        await standardReturn(w, 3);

        expect(await stock(w)).toBe(123);
        expect((await restockRow(w))[0]).toBe(3);
        expect(await parks(w)).toHaveLength(0);
      };
      const oneBoxSixPieces = (w: World) => ({
        productId: w.productId,
        qty: 30,
        boxes: 1,
        pieces: 6,
      });

      it("C-6a: a second order with boxes merges onto the line: adds 3", async () => {
        const { w, line } = await openAtAnswer("c6a");
        await prisma.order.create({
          data: {
            tenantId: w.tenantId,
            customerId: w.customerId,
            orderNumber: `ORD-RETPACK-${RUN}-${++seq}`,
            subtotal: 240,
            tax: 0,
            total: 240,
            status: "PENDING",
            lineItems: {
              create: {
                tenantId: w.tenantId,
                productId: w.productId,
                name: "Widget",
                qty: 24,
                boxes: 1,
                pieces: 0,
                unitsPerBox: 24,
                unitPrice: 240,
                subtotal: 240,
              },
            },
          } as any,
        });
        // The order touched last is the one a merge keeps, so it updates this line in place.
        await prisma.order.update({ where: { id: w.orderId }, data: { updatedAt: new Date() } });

        await inTenant(w, () => orders.mergeAllPendingForCustomer(w.customerId));

        await expectRewritten(w, line.createdAt);
        await returnOfThreeAddsThree(w);
      }, 60_000);

      it("C-6b: a staff replace names the line with a split: adds 3", async () => {
        const { w, line } = await openAtAnswer("c6b");

        await inTenant(w, () =>
          orders.updateOrderItems(
            w.orderId,
            { replaceAll: true, items: [{ ...oneBoxSixPieces(w), id: line.id, unitPrice: 240 }] },
            staff(w),
          ),
        );

        await expectRewritten(w, line.createdAt);
        await returnOfThreeAddsThree(w);
      }, 60_000);

      it("C-6c (SA-1161 B4): a buyer edit names the line by orderItemId in the screens' shape: rewritten at today's pack, adds 3", async () => {
        // SA-1161-F1: a line with its own split, sold before the answer (a box-unaware line parks, B665).
        const w = await beforeBoxes("c6c", SPLIT);
        await prisma.invoiceItem.deleteMany({ where: { tenantId: w.tenantId } });
        await prisma.invoice.deleteMany({ where: { tenantId: w.tenantId } });
        await prisma.order.update({ where: { id: w.orderId }, data: { status: "PENDING" } });
        // A buyer is held to stock (staff are warned), so the line is stocked for the buyer's qty 30.
        await stocked(w, { currentStock: 720 });
        const line = await liveLine(w);

        await inTenant(w, () =>
          orders.updateOrderItems(
            w.orderId,
            {
              items: [{ productId: w.productId, qty: 30, orderItemId: line.id }],
              namesLines: true,
            },
            { ...staff(w), role: "CUSTOMER" },
            { buyerLineIds: true },
          ),
        );

        // 30 pieces at pack 24 is 1 box and 6 pieces; the held line is 10 pieces, so 720 - 20 = 700.
        await expectRewritten(w, line.createdAt);
        const edited = await liveLine(w);
        expect([Number(edited.qty), edited.boxes, edited.pieces]).toEqual([30, 1, 6]);
        expect(await stock(w)).toBe(700);
        await returnOfThreeAddsThree(w);
      }, 60_000);

      /** The per-line edit C-6d and C-6i share: the line stays on the order, delivered. */
      const editToEleven = (w: World, id: string) =>
        inTenant(w, () =>
          orders.updateOrderItems(
            w.orderId,
            { replaceAll: false, items: [{ id, qty: 11, boxes: 0, pieces: 11 }] },
            staff(w),
          ),
        );

      // SA-1093 A-5. Stock is reset to 120 before the return, so this row says nothing about what the edit moved.
      it("C-6d (A2-14): a no-pack line edited per line stays null; a return of 3 is 3 old units, 72", async () => {
        const w = await beforeBoxes("c6d", SPLIT);
        const line = await liveLine(w);

        await editToEleven(w, line.id);

        const edited = await liveLine(w);
        expect(edited.createdAt).toEqual(line.createdAt);
        expect(edited.unitsPerBox).toBeNull();
        expect([Number(edited.qty), edited.boxes, edited.pieces]).toEqual([11, 11, 0]);
        expect(Number(edited.subtotal)).toBe(110);

        await prisma.order.update({ where: { id: w.orderId }, data: { status: "DELIVERED" } });
        await stocked(w, { currentStock: 120 });
        await standardReturn(w, 3);

        expect(await stock(w)).toBe(192);
        expect((await restockRow(w))[0]).toBe(72);
        expect(await parks(w)).toHaveLength(0);
      }, 60_000);

      // A fixture row: a line priced at 24 before 24 was answered needs a pack cleared and answered again (A-3).
      it("C-6i: the same edit on stored money that fits 24 only takes 24: adds 3", async () => {
        const w = await beforeBoxes("c6i", { ...SPLIT, subtotal: 4.17 });
        const line = await liveLine(w);

        await editToEleven(w, line.id);

        await expectRewritten(w, line.createdAt);
        const edited = await liveLine(w);
        expect([Number(edited.qty), edited.boxes, edited.pieces]).toEqual([11, 0, 11]);
        expect(Number(edited.subtotal)).toBe(4.58);
        await returnOfThreeAddsThree(w);
      }, 60_000);

      // SA-1097 A2-15. The line names its own pack of 12 and the answer is 24, so 12 is not today's pack.
      it("A2-15: an own-pack line with no snapshot, edited, takes the line's factor on a return of 3", async () => {
        const w = await beforeBoxes("a215", { qty: 30, boxes: 2, pieces: 6, subtotal: 25 });
        const line = await liveLine(w);

        await inTenant(w, () =>
          orders.updateOrderItems(
            w.orderId,
            { replaceAll: false, items: [{ id: line.id, qty: 31, boxes: 2, pieces: 7 }] },
            staff(w),
          ),
        );

        const edited = await liveLine(w);
        expect(edited.createdAt).toEqual(line.createdAt);
        expect(edited.unitsPerBox).toBe(12);
        expect([Number(edited.qty), edited.boxes, edited.pieces]).toEqual([31, 2, 7]);
        expect(Number(edited.subtotal)).toBe(25.83);

        await prisma.order.update({ where: { id: w.orderId }, data: { status: "DELIVERED" } });
        await stocked(w, { currentStock: 120 });
        await standardReturn(w, 3);

        expect(await stock(w)).toBe(192);
        expect((await restockRow(w))[0]).toBe(72);
        expect(await parks(w)).toHaveLength(0);
      }, 60_000);

      it("C-6e: a snapshot of 24 with a second answer after it multiplies by that answer", async () => {
        const w = await seed("c6e");
        await prisma.orderItem.deleteMany({ where: { orderId: w.orderId } });
        await stocked(w, { currentStock: 5 });
        await boxes(w, 24);
        await newLine(w, { ...SPLIT, unitsPerBox: 24 });
        await boxes(w, 2);
        expect(await stock(w)).toBe(240);

        await standardReturn(w, 3);

        expect(await stock(w)).toBe(246);
        expect((await restockRow(w))[0]).toBe(6);
        expect(await parks(w)).toHaveLength(0);
      }, 60_000);

      it("C-6f: one rewritten line and one old line on the order park, and stock doesn't move", async () => {
        const w = await beforeBoxes("c6f", SPLIT);
        const old = await liveLine(w);
        await newLine(w, { ...SPLIT, unitsPerBox: 24, createdAt: old.createdAt });

        await standardReturn(w, 3);

        expect(await stock(w)).toBe(120);
        const parked = await parks(w);
        expect(parked).toHaveLength(1);
        expect(parked[0].reason).toBe("the product is on order lines with different packs");
        expect(
          await prisma.stockMovement.count({ where: { productId: w.productId, type: "RETURN" } }),
        ).toBe(0);
      }, 60_000);

      it("C-6g: a second product's rewritten line has no vote", async () => {
        const w = await beforeBoxes("c6g", SPLIT);
        const old = await liveLine(w);
        const other = await prisma.product.create({
          data: {
            tenantId: w.tenantId,
            name: `Other ${w.tenantId}`,
            unit: "each",
            pricePerUnit: 10,
            unitsPerBox: 24,
          },
        });
        await prisma.orderItem.create({
          data: {
            tenantId: w.tenantId,
            orderId: w.orderId,
            productId: other.id,
            name: other.name,
            qty: 10,
            unitPrice: 10,
            subtotal: 100,
            createdAt: old.createdAt,
            ...SPLIT,
            unitsPerBox: 24,
          } as any,
        });

        await standardReturn(w, 3);

        expect(await stock(w)).toBe(192);
        expect((await restockRow(w))[0]).toBe(72);
        expect(await parks(w)).toHaveLength(0);
      }, 60_000);

      it("guard: no snapshot isn't today's unit, even where the pack has since been cleared", async () => {
        const w = await beforeBoxes("c6cleared", SPLIT);
        await stocked(w, { unitsPerBox: null });

        await standardReturn(w, 3);

        expect(await stock(w)).toBe(192);
        expect((await restockRow(w))[0]).toBe(72);
        expect(await parks(w)).toHaveLength(0);
      }, 60_000);
    });

    describe("C-7 (SA-1093 A-4): a snapshot says which answers the line is past", () => {
      const SNAPSHOT_24 = { ...SPLIT, unitsPerBox: 24 };
      const again = async (w: World, to: number) => {
        await stocked(w, { unitsPerBox: null });
        await boxes(w, to);
      };
      const returnOfThreeAdds = async (w: World, from: number, added: number) => {
        await stocked(w, { currentStock: from });

        await standardReturn(w, 3);

        expect(await stock(w)).toBe(from + added);
        expect((await restockRow(w))[0]).toBe(added);
        expect(await parks(w)).toHaveLength(0);
      };

      it("C-7a: snapshot 24, old date, cleared and answered x2: adds 6", async () => {
        const w = await beforeBoxes("c7a", SNAPSHOT_24);
        await again(w, 2);
        expect(await stock(w)).toBe(240);

        await returnOfThreeAdds(w, 240, 6);
      }, 60_000);

      it("C-7b: snapshot 24, old date, pack edited 24 to 12 with no answer: adds 3", async () => {
        const w = await beforeBoxes("c7b", SNAPSHOT_24);
        await stocked(w, { unitsPerBox: 12 });

        await returnOfThreeAdds(w, 120, 3);
      }, 60_000);

      it("C-7c: answers x24, x2, x24, x3: only what follows the last x24 counts, so adds 9", async () => {
        const w = await beforeBoxes("c7c", SNAPSHOT_24);
        await again(w, 2);
        await again(w, 24);
        await again(w, 3);

        await returnOfThreeAdds(w, 120, 9);
      }, 60_000);

      it("C-7d: a snapshot of 1 on a product cleared back to 1 keeps the answer's factor", async () => {
        const w = await beforeBoxes("c7d", { ...SPLIT, unitsPerBox: 1 });
        await stocked(w, { unitsPerBox: 1 });

        await returnOfThreeAdds(w, 120, 72);
      }, 60_000);

      it("C-7e: an own-pack line never rewritten, a later answer at another number, multiplies by it", async () => {
        const w = await beforeBoxes("c7e", { ...SPLIT, unitsPerBox: 12 });

        await returnOfThreeAdds(w, 120, 72);
      }, 60_000);

      it("C-7f: a snapshot equal to today's pack, which no answer set, adds 3", async () => {
        const w = await seed("c7f");
        await sold(w, SNAPSHOT_24);
        await stocked(w, { currentStock: 5 });
        await boxes(w, 2);
        await stocked(w, { unitsPerBox: 24 });

        await returnOfThreeAdds(w, 120, 3);
      }, 60_000);
    });
  });
});
