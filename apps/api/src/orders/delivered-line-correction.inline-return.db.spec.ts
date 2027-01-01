/**
 * SA-1506 PR-1a (SA-1536 (ac), §8.4): once a take-off or a cut of a delivered line is committed, no invoice bills those pieces,
 * so an inline return cannot restock them. A REAL OrdersService corrects the line (its REAL InvoicesService restates the
 * invoice in the same transaction), then the REAL inline quote and the REAL capture (a second order's edit carrying the return)
 * read the invoices that are left. Harness of inline-returns-never-sold.capture.a4.db.spec.ts with the routing spec's invoices.
 *
 * Test tenant only (qa-sa1506q-*); acme placeholders. Run via `npm run local:test:db`.
 */
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { AsyncLocalStorage } from "async_hooks";
import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { ConflictException, Logger } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { NumberingService } from "../import/numbering.service";
import { IdempotencyService } from "../common/idempotency.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../returns/inline-returns.service";
import { InvoicesService } from "../invoices/invoices.service";
import { UpdateFromOrderService } from "../invoices/update-from-order";
import { EditDryRun } from "./edit-dry-run";
import { pricesMoved } from "./edit-return-price";
import { askEditTotal } from "./order-edit-total";
import { OrdersService } from "./orders.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb(
  "SA-1536 (ac): an inline return cannot restock pieces a correction stopped billing",
  () => {
    let pool: Pool;
    let raw: PrismaClient;
    let prisma: PrismaService;
    let tenantCtx: TenantContextService;
    let quoteService: InlineReturnsQuoteService;
    let orders: any;
    const run = randomUUID().slice(0, 8);
    const slug = assertTestTenant(
      `qa-sa1506q-${run}`,
      "delivered-line-correction.inline-return.db.spec.ts",
    );
    let tenantId = "";
    let adminId = "";
    const orderIds: string[] = [];
    const customerIds: string[] = [];
    const productIds: string[] = [];
    const userIds: string[] = [];
    const invoiceIds: string[] = [];
    let seq = 0;

    const principal = (role: string, sub: string): JwtPayload =>
      ({
        sub,
        username: `${role.toLowerCase()}-${run}`,
        role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      }) as JwtPayload;
    const admin = () => principal("TENANT_ADMIN", adminId);

    /** A customer with a delivered order of X (10 at 10.00, an office row) and Y (5), both billed on one SENT invoice. */
    async function fixture(tag: string) {
      const mk = async (name: string) => {
        const p = await raw.product.create({
          data: {
            name: `${tag} ${name} ${run} ${++seq}`,
            unit: "each",
            pricePerUnit: "10.00",
            currentStock: "1000",
            tenantId,
          },
        });
        productIds.push(p.id);
        return p.id;
      };
      const x = await mk("x");
      const y = await mk("y");
      const u = await raw.user.create({
        data: {
          email: `${tag}-${run}-${++seq}@example.test`,
          username: `${tag}-${run}-${seq}`,
          role: "CUSTOMER",
          tenantId,
        },
      });
      userIds.push(u.id);
      const c = await raw.customer.create({
        data: { userId: u.id, businessName: `${tag} Acme`, contactName: "Tester", tenantId },
      });
      customerIds.push(c.id);
      const order = await raw.order.create({
        data: {
          customerId: c.id,
          tenantId,
          status: "CONFIRMED",
          subtotal: "150.00",
          total: "150.00",
          lineItems: {
            create: [
              {
                tenantId,
                productId: x,
                qty: 10,
                deliveredQty: 10,
                unitPrice: "10.00",
                subtotal: "100.00",
              },
              {
                tenantId,
                productId: y,
                qty: 5,
                deliveredQty: 5,
                unitPrice: "10.00",
                subtotal: "50.00",
              },
            ],
          },
        },
        include: { lineItems: true },
      });
      orderIds.push(order.id);
      const lx = order.lineItems.find((l) => l.productId === x)!;
      const ly = order.lineItems.find((l) => l.productId === y)!;
      for (const [li, p, q] of [
        [lx, x, 10],
        [ly, y, 5],
      ] as const)
        await raw.deliveryMutation.create({
          data: {
            orderId: order.id,
            orderItemId: li.id,
            productId: p,
            routeRunStopId: null,
            driverId: null,
            type: "DELIVERED",
            quantityDelivered: q,
            note: "OFFICE_MARKED",
            tenantId,
          },
        });
      const inv = await raw.invoice.create({
        data: {
          tenantId,
          customerId: c.id,
          orderId: order.id,
          invoiceNumber: `INV-Q-${run}-${++seq}`,
          status: "SENT",
          subtotal: "150.00",
          total: "150.00",
          issueDate: new Date(Date.now() - 10 * 86_400_000),
          items: {
            create: [
              {
                tenantId,
                orderItemId: lx.id,
                productId: x,
                description: "x",
                qty: 10,
                unitPrice: "10.00",
                subtotal: "100.00",
              },
              {
                tenantId,
                orderItemId: ly.id,
                productId: y,
                description: "y",
                qty: 5,
                unitPrice: "10.00",
                subtotal: "50.00",
              },
            ],
          } as any,
        },
      });
      invoiceIds.push(inv.id);
      // the carrying order: an open PENDING order of the same customer, one line of Y; the return rides its edit
      const carrier = await raw.order.create({
        data: {
          customerId: c.id,
          tenantId,
          status: "PENDING",
          subtotal: "20.00",
          total: "20.00",
          lineItems: {
            create: [{ tenantId, productId: y, qty: 2, unitPrice: "10.00", subtotal: "20.00" }],
          },
        },
      });
      orderIds.push(carrier.id);
      return {
        customerId: c.id,
        x,
        y,
        orderId: order.id,
        lineX: lx.id,
        invoiceId: inv.id,
        carrierId: carrier.id,
      };
    }
    type F = Awaited<ReturnType<typeof fixture>>;

    const quote = (f: F, pieces: number) =>
      tenantCtx.run(tenantId, () =>
        quoteService.quote(
          {
            customerId: f.customerId,
            editingOrderId: f.carrierId,
            items: [{ productId: f.x, boxes: 0, pieces }],
          } as any,
          admin(),
        ),
      );
    const correct = (f: F, item: any) =>
      tenantCtx.run(tenantId, () =>
        orders.updateOrderItems(f.orderId, { replaceAll: false, items: [item] }, admin()),
      );
    const capture = (f: F, pieces: number, key: string) =>
      tenantCtx.run(tenantId, () =>
        orders.updateOrderItems(
          f.carrierId,
          {
            items: [{ productId: f.y, qty: 2 }],
            inlineReturn: { items: [{ productId: f.x, boxes: 0, pieces }], returnKey: key },
          },
          admin(),
        ),
      );
    const returnMovements = (f: F) =>
      raw.stockMovement.count({ where: { productId: f.x, type: "RETURN" } });

    beforeAll(async () => {
      pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
      raw = new PrismaClient({ adapter: new PrismaPg(pool) });
      tenantCtx = new TenantContextService();
      prisma = new PrismaService(tenantCtx);
      await prisma.$connect();
      const idempotency = new IdempotencyService();
      const numbering = new NumberingService(prisma);
      const ledger = new RegulatedLedgerService(prisma);
      const systemConfig = new SystemConfigService(
        prisma,
        new EncryptionService({ get: () => undefined } as any),
      );
      const featureConfig = { getEffectiveMode: async () => "ship" };
      quoteService = new (InlineReturnsQuoteService as any)(
        prisma,
        systemConfig,
        undefined,
        featureConfig,
      );
      const creditNotes = Object.assign(Object.create(CreditNotesService.prototype), {
        prisma,
        gateway: { emitCreditNoteCreated: jest.fn() },
        ledger,
        commissionEngine: {
          syncInvoiceCommissionSafe: async () => undefined,
          syncOrderInvoices: async () => undefined,
          removeInvoiceCommission: async () => undefined,
        },
        numbering,
        logger: new Logger(CreditNotesService.name),
      });
      const inlineSvc: any = Object.assign(Object.create(InlineReturnsService.prototype), {
        prisma,
        gateway: { emitCreditNoteCreated: jest.fn() },
        ledger,
        creditNotes,
        numbering,
        addonService: { hasAddon: async () => true },
        quoteService,
        idempotency,
      });
      const anyMethod = new Proxy(
        {},
        {
          get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()),
        },
      );
      const invoices: any = Object.assign(Object.create(InvoicesService.prototype), {
        prisma,
        creditNotes: { settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }) },
        authority: { can: async () => false },
        ledger: anyMethod,
        gateway: anyMethod,
        commissionEngine: { syncInvoiceCommissionSafe: async () => undefined },
        logger: new Logger("sa1506q-invoices"),
      });
      orders = Object.assign(Object.create(OrdersService.prototype), {
        prisma,
        gateway: {
          emitOrderStatusChanged: jest.fn(),
          emitOrderCreated: jest.fn(),
          emitUrgentOrder: jest.fn(),
        },
        systemConfig,
        featureConfig,
        entitlements: { hasFlag: async () => true },
        sellingRestrictions: {
          assertLinesSellable: async () => undefined,
          getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        },
        authGuard: { assertAuthorizedOrThrow: async () => undefined },
        promotionsService: { activeForCatalog: async () => [] },
        creditNotes,
        ledger,
        tenantCtx,
        invoicesService: invoices,
        logger: new Logger(OrdersService.name),
        inlineReturns: inlineSvc,
        oversellReader: { read: async () => false },
      });
      tenantId = (await raw.tenant.create({ data: { slug, name: `SA1506Q ${slug}` } })).id;
      const op = await raw.user.create({
        data: {
          email: `q-ad-${run}@example.test`,
          username: `q-ad-${run}`,
          role: "TENANT_ADMIN",
          tenantId,
        },
      });
      userIds.push(op.id);
      adminId = op.id;
      await raw.systemConfig.create({ data: { tenantId, key: "settings.taxRate", value: "0" } });
    }, 120_000);

    afterAll(async () => {
      await raw.orderCreditNote.deleteMany({ where: { orderId: { in: orderIds } } });
      await raw.returnItem.deleteMany({ where: { return: { customerId: { in: customerIds } } } });
      await raw.return.deleteMany({ where: { customerId: { in: customerIds } } });
      await raw.creditNoteItem.deleteMany({ where: { creditNote: { tenantId } } });
      await raw.creditNote.deleteMany({ where: { tenantId } });
      await raw.auditLog.deleteMany({ where: { tenantId } });
      await raw.deliveryMutation.deleteMany({ where: { orderId: { in: orderIds } } });
      await raw.stockMovement.deleteMany({ where: { productId: { in: productIds } } });
      await raw.invoicePayment.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
      await raw.invoiceItem.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
      await raw.invoice.deleteMany({ where: { orderId: { in: orderIds } } });
      await raw.orderRevision?.deleteMany?.({ where: { orderId: { in: orderIds } } });
      await raw.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
      await raw.order.deleteMany({ where: { id: { in: orderIds } } });
      await raw.advancePayment.deleteMany({ where: { customerId: { in: customerIds } } });
      await raw.customer.deleteMany({ where: { id: { in: customerIds } } });
      await raw.user.deleteMany({ where: { id: { in: userIds } } });
      await raw.product.deleteMany({ where: { id: { in: productIds } } });
      await raw.systemConfig.deleteMany({ where: { tenantId } });
      await raw.routeRun.deleteMany({ where: { tenantId } });
      await raw.regulatedFiling.deleteMany({ where: { tenantId } });
      await raw.regulatedSalesLedger.deleteMany({ where: { tenantId } });
      await raw.trackedCategory.deleteMany({ where: { tenantId } });
      await raw.route.deleteMany({ where: { tenantId } });
      await raw.tenant.deleteMany({ where: { id: tenantId } });
      await prisma?.$disconnect();
      await raw?.$disconnect();
      await pool?.end();
    }, 120_000);

    it("(ac) after a committed take-off the quote offers nothing from that order (never sold) and a capture writes 0 RETURN movements", async () => {
      const f = await fixture("ac-off");
      // before: the sale is on the invoice, so 3 pieces come back against it
      expect((await quote(f, 3)).chunks.map((c: any) => c.neverSold)).toEqual([false]);

      await correct(f, { id: f.lineX, action: "CANCEL", deliveredTo: 0 });
      expect(
        (
          await raw.invoiceItem.findMany({ where: { invoiceId: f.invoiceId, productId: f.x } })
        ).reduce((s, i) => s + Number(i.qty), 0),
      ).toBe(0);

      const q = await quote(f, 3);
      expect(q.chunks.map((c: any) => c.neverSold)).toEqual([true]); // wrong value: [false] (the order still offers it)
      await capture(f, 3, `ac-off-${run}`);
      expect(await returnMovements(f)).toBe(0); // wrong value: 1 (the 3 restocked a second time)
      const items = await raw.returnItem.findMany({
        where: { return: { customerId: f.customerId } },
      });
      expect(items.map((i) => i.restock)).toEqual([false]);
    }, 120_000);

    it("(ac) after a cut 10 to 8: the invoice bills 8 and the quote offers 8 sold, a 9th is never sold", async () => {
      const f = await fixture("ac-cut");
      await correct(f, { id: f.lineX, qty: 8, correctDelivered: true });
      const billed = (
        await raw.invoiceItem.findMany({ where: { invoiceId: f.invoiceId, productId: f.x } })
      ).reduce((s, i) => s + Number(i.qty), 0);
      const q9 = await quote(f, 9);
      const q8 = await quote(f, 8);
      const shape = (q: any) => q.chunks.map((c: any) => [c.neverSold, c.qty ?? c.pieces ?? null]);
      expect(shape(q9)).toEqual([
        [false, 8],
        [false, 1],
      ]); // observed baseline: the 9th is offered as a plain chunk (the lead files the follow-up)
      expect(shape(q8)).toEqual([[false, 8]]);
      expect(billed).toBe(8);
    }, 120_000);

    /** W-3747: the same order on the shelf's way back: DELIVERED, X at 50.00 (500.00) and Y (50.00), one unpaid invoice. */
    async function delivered(tag: string) {
      const f = await fixture(tag);
      const x = { unitPrice: "50.00", subtotal: "500.00" };
      const sums = { subtotal: "550.00", total: "550.00" };
      await raw.orderItem.update({ where: { id: f.lineX }, data: x });
      await raw.order.update({ where: { id: f.orderId }, data: { ...sums, status: "DELIVERED" } });
      await raw.invoiceItem.updateMany({ where: { orderItemId: f.lineX }, data: x });
      await raw.invoice.update({ where: { id: f.invoiceId }, data: sums });
      return f;
    }
    const save = (f: F, body: object) =>
      tenantCtx.run(tenantId, () =>
        orders.updateOrderItems(f.orderId, { replaceAll: false, ...body }, admin()),
      );
    const twoBack = (f: F) => ({
      items: [{ productId: f.x, boxes: 0, pieces: 2 }],
      returnKey: `k-${f.orderId}`,
    });
    /** The figure on the edit screen: the save itself, asked with `previewReturn` and rolled back. */
    const screen = (f: F, items: object[], back: object[]): Promise<number> =>
      save(f, {
        items: items.map((i) => ({ ...i })), // the save rewrites the entries it is given
        inlineReturn: { items: back, returnKey: `pv-${f.orderId}` },
        previewReturn: true,
      }).then(
        () => Promise.reject(new Error("the preview saved")),
        (e: unknown) => (e instanceof EditDryRun ? (e.result as any).total : Promise.reject(e)),
      );
    const preview = (f: F, items: object[] = []) => screen(f, items, twoBack(f).items);
    /** Order, invoice, credit given, what the customer still owes, X on the shelf. */
    async function figures(f: F) {
      const order = await raw.order.findUniqueOrThrow({ where: { id: f.orderId } });
      const invs = await raw.invoice.findMany({ where: { orderId: f.orderId } });
      const credits = await raw.creditNote.findMany({ where: { customerId: f.customerId } });
      const used = await raw.invoicePayment.findMany({
        where: { invoice: { orderId: f.orderId }, status: "PAID" },
      });
      const x = await raw.product.findUniqueOrThrow({ where: { id: f.x } });
      const sum = (rows: any[], key: string) => rows.reduce((t, r) => t + Number(r[key]), 0);
      const invoiced = sum(invs, "total");
      return {
        order: Number(order.total),
        invoiced,
        credit: sum(credits, "amount"),
        owes: invoiced - sum(used, "amount"),
        shelf: Number(x.currentStock),
      };
    }

    /** W-3647: X at 50.00 less 20.00, and less 600.00 that gave way at 500.00; the invoice records its own part. */
    describe.each([
      ["less 20.00", 45, 20, 20, 86],
      ["less 20.00", 55, 20, 20, 106],
      ["less 520.00, not all of it used at 50.00", 55, 520, 500, 6],
      ["less 520.00, all of it off at 45.00", 45, 520, 500, 0],
    ])(
      "W-3647: 10 at 50.00 %s become %s.00 and 2 come back",
      (_name, unitPrice, full, taken, credit) => {
        const discounted = async (tag: string) => {
          const f = await delivered(`w3647-${tag}-${unitPrice}-${full}`);
          const subtotal = 500 - taken;
          const sums = { subtotal: subtotal + 50, total: subtotal + 50 };
          await raw.orderItem.update({
            where: { id: f.lineX },
            data: { subtotal, lineDiscount: full },
          });
          await raw.order.update({ where: { id: f.orderId }, data: sums });
          await raw.invoiceItem.updateMany({ where: { orderItemId: f.lineX }, data: { subtotal, discount: taken, lineDiscount: full } }); // prettier-ignore
          await raw.invoice.update({ where: { id: f.invoiceId }, data: sums });
          return f;
        };
        const total = Math.max(0, 10 * unitPrice - full) + 50;
        const right = { order: total, invoiced: total, credit, owes: total - credit, shelf: 1002 };
        it("in one save: 2 of 10 of what the goods now cost, and the screen says so", async () => {
          const f = await discounted("one");
          const items = [{ id: f.lineX, unitPrice }];
          if (credit) expect(await preview(f, items)).toBe(credit);
          const saved = save(f, { items, inlineReturn: twoBack(f) });
          await saved;
          expect(await figures(f)).toEqual(right);
        }, 120_000);
        it("the price first, then the return: the same", async () => {
          const f = await discounted("two");
          await save(f, { items: [{ id: f.lineX, unitPrice }] });
          const back = save(f, { items: [], inlineReturn: twoBack(f) });
          await back;
          expect(await figures(f)).toEqual(right);
        }, 120_000);
      },
    );
    it("W-3647: a new quantity alone moves no price: 10 at 50.00 less 20.00 to 8 is not a new price", async () => {
      const f = await delivered("w3647-qty");
      const was = await raw.orderItem.update({ where: { id: f.lineX }, data: { subtotal: 480, lineDiscount: 20 } }); // prettier-ignore
      await raw.orderItem.update({ where: { id: f.lineX }, data: { qty: 8, subtotal: 380 } });
      expect(await pricesMoved(raw, f.orderId, [was])).toBe(false);
      for (const data of [
        { lineDiscount: 10, subtotal: 390 },
        { subtotal: 340, lineDiscount: 20 },
      ]) {
        await raw.orderItem.update({ where: { id: f.lineX }, data });
        expect(await pricesMoved(raw, f.orderId, [was])).toBe(true);
      }
    }, 120_000);

    describe.each([
      [45, { order: 500, invoiced: 500, credit: 90, owes: 410, shelf: 1002 }],
      [55, { order: 600, invoiced: 600, credit: 110, owes: 490, shelf: 1002 }],
    ])("W-3747: 10 at 50.00 become %s.00 and 2 come back", (unitPrice, right) => {
      it("in one save: the credit is at the new price", async () => {
        const f = await delivered(`w3747-one-${unitPrice}`);
        expect(await preview(f, [{ id: f.lineX, unitPrice }])).toBe(right.credit);
        expect(await preview(f)).toBe(100); // nothing typed: today's price
        await save(f, { items: [{ id: f.lineX, unitPrice }], inlineReturn: twoBack(f) });
        expect(await figures(f)).toEqual(right);
      }, 120_000);
      it("with tax and an order discount, the preview is the credit the save gives", async () => {
        const rate = { tenantId, key: "settings.taxRate" };
        await raw.systemConfig.updateMany({ where: rate, data: { value: "8.25" } });
        try {
          const f = await delivered(`w3747-tax-${unitPrice}`);
          const sums = { discount: "20.00", taxAmount: "45.38", total: "575.38" };
          await raw.order.update({
            where: { id: f.orderId },
            data: { discountAmount: "20.00", tax: "45.38", total: "575.38" },
          });
          await raw.invoice.update({ where: { id: f.invoiceId }, data: sums });
          await raw.invoiceItem.updateMany({
            where: { invoiceId: f.invoiceId },
            data: { taxRate: "0.0825" },
          });
          const shown = await preview(f, [{ id: f.lineX, unitPrice }]);
          await save(f, { items: [{ id: f.lineX, unitPrice }], inlineReturn: twoBack(f) });
          const got = await figures(f);
          expect(shown).toBe(got.credit);
          expect(got.order).toBe(got.invoiced);
          expect(got.credit).toBe(unitPrice === 45 ? 93.53 : 115.1);
        } finally {
          await raw.systemConfig.updateMany({ where: rate, data: { value: "0" } });
        }
      }, 120_000);
      it("the price first, then the return: the same figures", async () => {
        const f = await delivered(`w3747-two-${unitPrice}`);
        await save(f, { items: [{ id: f.lineX, unitPrice }] });
        await save(f, { items: [], inlineReturn: twoBack(f) });
        expect(await figures(f)).toEqual(right);
      }, 120_000);
      it("already paid: one save leaves the same money as two", async () => {
        const run = async (steps: "one" | "two") => {
          const f = await delivered(`w3747-paid-${steps}-${unitPrice}`);
          const amount = Math.min(550, right.invoiced); // more than the new total is refused, with a return or without
          const paid = { invoiceId: f.invoiceId, amount, method: "CASH", tenantId };
          await raw.invoicePayment.create({ data: { ...paid, status: "PAID" } as any });
          await raw.invoice.update({
            where: { id: f.invoiceId },
            data: { status: amount === 550 ? "PAID" : "PARTIAL" },
          });
          const items = [{ id: f.lineX, unitPrice }];
          if (steps === "two") await save(f, { items });
          await save(f, { items: steps === "one" ? items : [], inlineReturn: twoBack(f) });
          const kept = await raw.advancePayment.findMany({ where: { customerId: f.customerId } });
          const { status } = await raw.invoice.findUniqueOrThrow({ where: { id: f.invoiceId } });
          return { ...(await figures(f)), status, kept: kept.map((a: any) => Number(a.amount)) };
        };
        const one = await run("one");
        expect(one).toEqual(await run("two"));
        expect(one.credit).toBe(right.credit);
      }, 120_000);
      it("in one save, Y not billed yet: the draft and the credit are at the new price", async () => {
        const f = await delivered(`w3747-part-${unitPrice}`);
        await raw.invoiceItem.deleteMany({ where: { invoiceId: f.invoiceId, productId: f.y } });
        await raw.orderItem.update({ where: { id: f.lineX }, data: { invoicedQty: 10 } });
        await raw.invoice.update({
          where: { id: f.invoiceId },
          data: { status: "DRAFT", subtotal: "500.00", total: "500.00" },
        });
        expect(await preview(f, [{ id: f.lineX, unitPrice }])).toBe(right.credit);
        await save(f, { items: [{ id: f.lineX, unitPrice }], inlineReturn: twoBack(f) });
        const got = await figures(f);
        expect([got.order, got.invoiced, got.credit]).toEqual([
          right.order,
          right.invoiced - 50,
          right.credit,
        ]);
      }, 120_000);
    });

    describe("W-3747 round 2: the credit on the screen is the credit saved", () => {
      type Row = Record<string, unknown>;
      /** One X line as sold, on the order and on its invoice; Y stays 50.00. `rate` is the tax rate of the sale. */
      async function sold(
        tag: string,
        line: Row,
        o: { rate?: number; off?: number; invoiceLine?: Row } = {},
      ) {
        const f = await delivered(tag);
        const subtotal = Number(line.subtotal ?? 500) + 50;
        const tax = Math.round(subtotal * (o.rate ?? 0) * 100) / 100;
        const levy = Number(line.categoryTaxAmount ?? 0);
        const total = subtotal + tax + levy - (o.off ?? 0);
        const qty = line.qty ? { deliveredQty: line.qty } : {};
        await raw.orderItem.update({ where: { id: f.lineX }, data: { ...line, ...qty } as any });
        await raw.order.update({
          where: { id: f.orderId },
          data: { subtotal, tax, discountAmount: o.off ?? 0, total }, // an order keeps its levies on the lines
        });
        await raw.invoiceItem.updateMany({
          where: { orderItemId: f.lineX },
          data: { ...line, ...o.invoiceLine } as any,
        });
        await raw.invoiceItem.updateMany({
          where: { invoiceId: f.invoiceId },
          data: { taxRate: o.invoiceLine?.taxRate ?? o.rate ?? 0 } as any,
        });
        const sums = { subtotal, taxAmount: tax + levy, discount: o.off ?? 0, total };
        await raw.invoice.update({ where: { id: f.invoiceId }, data: sums });
        return f;
      }
      /** 5 of X came back and were refunded before the order was invoiced: the credit memo names no invoice. */
      async function earlier(f: F, tag: string, amount: number) {
        const own = { tenantId, customerId: f.customerId };
        const note = await raw.creditNote.create({
          data: {
            ...own,
            creditNoteNumber: `CN-R2-${run}-${tag}`,
            amount,
            status: "ISSUED",
          } as any,
        });
        const item = { tenantId, productId: f.x, qty: 5, sourceOrderItemId: f.lineX };
        const returned = {
          ...own,
          orderId: f.orderId,
          returnNumber: `R2-${run}-${tag}`,
          status: "REFUNDED",
          kind: "STANDARD",
          reason: "EXCESS_ORDER",
          creditNoteId: note.id,
          items: { create: [item] },
        };
        await raw.return.create({ data: returned as any });
      }
      /** The screen's credit, then the save: the two are one figure, and a second plain save moves nothing. */
      async function screenAndSave(
        f: F,
        back: Row | Row[],
        o: { typed?: number; items?: Row[] } = {},
      ) {
        const before = await figures(f);
        const backs = [back].flat().map((b) => ({ productId: f.x, ...b }));
        const typed = o.typed === undefined ? [] : [{ id: f.lineX, unitPrice: o.typed }];
        const items = [...typed, ...(o.items ?? [])];
        const shown = await screen(f, items, backs);
        expect(await figures(f)).toEqual(before);
        await save(f, {
          items: items.map((i) => ({ ...i })),
          inlineReturn: { items: backs, returnKey: `r2-${f.orderId}` },
        });
        const got = await figures(f);
        expect(shown).toBeCloseTo(got.credit - before.credit, 6);
        await save(f, { items: [], orderNotes: "nothing moves" });
        expect(await figures(f)).toEqual(got);
        return got;
      }
      const two = { boxes: 0, pieces: 2 };
      /** The business's tax rate while `run` runs; no tax before and after. */
      async function atRate<T>(percent: number, run: () => Promise<T>): Promise<T> {
        const where = { tenantId, key: "settings.taxRate" };
        await raw.systemConfig.updateMany({ where, data: { value: String(percent) } });
        try {
          return await run();
        } finally {
          await raw.systemConfig.updateMany({ where, data: { value: "0" } });
        }
      }

      it.each([
        ["5 at 40.00", 5, 40],
        ["2 free", 2, 0],
      ])(
        "1: X also on a second line, %s: the first line's new price",
        async (_t, qty, price) => {
          const f = await delivered(`r2-twice-${qty}`);
          const more = qty * price;
          const line = { tenantId, productId: f.x, qty, unitPrice: price, subtotal: more };
          const second = await raw.orderItem.create({
            data: { ...line, orderId: f.orderId, deliveredQty: qty },
          });
          await raw.invoiceItem.create({
            data: { ...line, invoiceId: f.invoiceId, orderItemId: second.id, description: "x" },
          });
          const sums = { subtotal: 550 + more, total: 550 + more };
          await raw.order.update({ where: { id: f.orderId }, data: sums });
          await raw.invoice.update({ where: { id: f.invoiceId }, data: sums });
          const got = await screenAndSave(f, two, { typed: 45 });
          expect(got).toMatchObject({ credit: 90, order: 500 + more, owes: 410 + more });
        },
        120_000,
      );
      it("1: the free line is added in the same save", async () => {
        const f = await delivered("r2-added");
        const items = [{ productId: f.x, qty: 2, unitPrice: 0 }];
        const got = await screenAndSave(f, two, { typed: 45, items });
        expect(got).toMatchObject({ credit: 90, order: 500, owes: 410 });
      }, 120_000);
      it("2: an old box back and a new box of another size in one save", async () => {
        const box = { qty: 24, boxes: 2, pieces: 0, unitsPerBox: 12, subtotal: 100 };
        const f = await sold("r2-exchange", box);
        await raw.product.update({ where: { id: f.x }, data: { unitsPerBox: 24 } });
        const items = [{ productId: f.x, boxes: 1, pieces: 0, unitPrice: 90 }];
        const got = await screenAndSave(f, { boxes: 1, pieces: 0 }, { items });
        expect(got).toMatchObject({ credit: 50, order: 240 });
      }, 120_000);
      it.each([
        ["a price of their own drops the free units", 60, 90, 590],
        ["the customer's own price keeps them", 45, 75, 500],
      ])(
        "3: 12 with 2 free, %s",
        async (_t, list, credit, order) => {
          const f = await sold(`r2-free-${list}`, { qty: 12, promoFreeUnits: 2, subtotal: 500 });
          await raw.product.update({ where: { id: f.x }, data: { pricePerUnit: list } });
          expect(await screenAndSave(f, two, { typed: 45 })).toMatchObject({ credit, order });
        },
        120_000,
      );
      it.each([
        ["no price typed: the rate of the sale", undefined, 107],
        ["45.00 typed: the rate the same save bills", 45, 97.43],
      ])(
        "4: the tax rate went up after the sale, %s",
        async (_t, typed, credit) => {
          const rate = { tenantId, key: "settings.taxRate" };
          await raw.systemConfig.updateMany({ where: rate, data: { value: "8.25" } });
          try {
            const f = await sold(`r2-rate-${credit}`, {}, { rate: 0.07 });
            expect((await screenAndSave(f, two, { typed })).credit).toBe(credit);
          } finally {
            await raw.systemConfig.updateMany({ where: rate, data: { value: "0" } });
          }
        },
        120_000,
      );
      it("4: no price typed, the other line names no pack and its product has one: the rate of the sale", async () => {
        const f = await sold("r3-packless", {}, { rate: 0.07 });
        await raw.product.update({ where: { id: f.y }, data: { unitsPerBox: 24 } });
        expect((await atRate(8.25, () => screenAndSave(f, two))).credit).toBe(107);
      }, 120_000);
      it.each([
        [0, 90],
        [10, 99],
      ])(
        "4: an old invoice with its tax on the total alone, 45.00 typed, the business at %s% now",
        async (now, credit) => {
          const f = await sold(
            `r2-on-total-${now}`,
            {},
            { rate: 0.1, invoiceLine: { taxRate: 0 } },
          );
          const got = await atRate(now, () => screenAndSave(f, two, { typed: 45 }));
          expect(got.credit).toBe(credit);
        },
        120_000,
      );
      it.each([
        ["a return refunded before the invoice", 45, 0, 250, 200],
        ["the same, with tax the business no longer charges", 45, 0.1, 275, 175],
        ["the same, and the new price is worth less than that", 20, 0, 250, 0],
      ])(
        "5: %s: the other 5 are credited what is left",
        async (_t, typed, rate, given, left) => {
          const f = await sold(`r2-left-${typed}-${rate}`, {}, { rate });
          await earlier(f, `${typed}-${rate}`, given);
          const got = await screenAndSave(f, { boxes: 0, pieces: 5 }, { typed });
          expect(got.credit).toBe(given + left);
          expect(got.order).toBe(typed * 10 + 50); // the business charges no tax today
        },
        120_000,
      );
      it("6: boxes on an invoice row with no pack of its own", async () => {
        const box = { qty: 24, boxes: 2, pieces: 0, unitsPerBox: 12, subtotal: 100 };
        const f = await sold("r2-nopack", box, { invoiceLine: { unitsPerBox: null } });
        const got = await screenAndSave(f, { boxes: 1, pieces: 0 }, { typed: 45 });
        expect(got).toMatchObject({ credit: 45, order: 140 });
      }, 120_000);
      it.each([
        [45, 48, 90], // master and the first build: 96, more than the goods cost
        [55, 52, 104],
      ])(
        "7: the new price is %s.00 and a person types a credit of %s.00",
        async (typed, own, credit) => {
          const f = await delivered(`r2-own-${own}`);
          const back = { ...two, creditUnitPrice: own, overrideReason: "agreed" };
          expect((await screenAndSave(f, back, { typed })).credit).toBe(credit);
        },
        120_000,
      );
      it("7: all 10 back at a typed 48.00 give back no more than the goods now cost", async () => {
        const f = await delivered("r2-own-all");
        const back = { boxes: 0, pieces: 10, creditUnitPrice: 48, overrideReason: "agreed" };
        const got = await screenAndSave(f, back, { typed: 45 });
        expect(got).toMatchObject({ credit: 450, order: 500, owes: 50 });
      }, 120_000);
      it("7: 5 came back before the invoice, a typed 48.00 credits only what is left", async () => {
        const f = await sold("r2-own-left", {});
        const back = { boxes: 0, pieces: 5, creditUnitPrice: 48, overrideReason: "agreed" };
        await earlier(f, "own", 250);
        const got = await screenAndSave(f, back, { typed: 45 });
        expect(got).toMatchObject({ credit: 450, order: 500 });
      }, 120_000);
      // Read on master's code first: a return saved without a new price leaves exactly what it left there, but for the
      // tax the goods were sold with: it stays (W-3928), though the business charges none today.
      const levy = {
        categoryTaxType: "PERCENT_OF_SALE",
        categoryTaxRate: 10,
        categoryTaxAmount: 50,
      };
      it.each([
        [
          "part",
          {},
          {},
          [3],
          "credit 150 order 550 owes 400 shelf 1003 | invoice 550 0 0 550 PARTIAL | line 10 50 500 0 | 3 150 0 0",
        ],
        [
          "full",
          {},
          {},
          [10],
          "credit 500 order 550 owes 50 shelf 1010 | invoice 550 0 0 550 PARTIAL | line 10 50 500 0 | 10 500 0 0",
        ],
        [
          "two returns",
          {},
          {},
          [3, 4],
          "credit 350 order 550 owes 200 shelf 1007 | invoice 550 0 0 550 PARTIAL | line 10 50 500 0 | 3 150 0 0 | 4 200 0 0",
        ],
        [
          "free units",
          { qty: 12, promoFreeUnits: 2, subtotal: 500 },
          {},
          [3],
          "credit 125 order 550 owes 425 shelf 1003 | invoice 550 0 0 550 PARTIAL | line 12 50 500 0 | 3 125 0 0",
        ],
        [
          "tax",
          {},
          { rate: 0.0825 },
          [3],
          "credit 162.38 order 595.38 owes 433 shelf 1003 | invoice 550 45.38 0 595.38 PARTIAL | line 10 50 500 0 | 3 150 12.38 0",
        ],
        [
          "category tax",
          levy,
          {},
          [3],
          "credit 165 order 600 owes 435 shelf 1003 | invoice 550 50 0 600 PARTIAL | line 10 50 500 50 | 3 150 0 15",
        ],
        [
          "discount",
          {},
          { off: 55 },
          [3],
          "credit 135 order 495 owes 360 shelf 1003 | invoice 550 0 55 495 PARTIAL | line 10 50 500 0 | 3 135 0 0",
        ],
        [
          "tax on the total alone",
          {},
          { rate: 0.1, invoiceLine: { taxRate: 0 } },
          [3],
          "credit 165 order 605 owes 440 shelf 1003 | invoice 550 55 0 605 PARTIAL | line 10 50 500 0 | 3 150 15 0",
        ],
      ] as Array<
        [string, Row, { rate?: number; off?: number; invoiceLine?: Row }, number[], string]
      >)(
        "no new price, %s: credit, stock and invoice as sold",
        async (tag, line, o, returns, right) => {
          const f = await sold(`r2-same-${tag.replace(/ /g, "-")}`, line, o);
          for (const pieces of returns) {
            const items = [{ productId: f.x, boxes: 0, pieces }];
            const returnKey = `r2-${pieces}-${f.orderId}`;
            await save(f, { items: [], inlineReturn: { items, returnKey } });
          }
          const inv = await raw.invoice.findUniqueOrThrow({
            where: { id: f.invoiceId },
            include: { items: { where: { orderItemId: f.lineX } } },
          });
          const rows = await raw.returnItem.findMany({
            where: { return: { orderId: f.orderId } },
            orderBy: { return: { createdAt: "asc" } },
          });
          const n = (o: any, keys: string[]) => keys.map((k) => Number(o[k])).join(" ");
          const back = rows.map((r: any) => n(r, ["qty", "subtotal", "taxAmount", "categoryTax"]));
          const { credit, owes, shelf, order } = await figures(f);
          expect(
            [
              `credit ${credit} order ${order} owes ${owes} shelf ${shelf}`,
              `invoice ${n(inv, ["subtotal", "taxAmount", "discount", "total"])} ${inv.status}`,
              `line ${n(inv.items[0], ["qty", "unitPrice", "subtotal", "categoryTaxAmount"])}`,
              ...back,
            ].join(" | "),
          ).toBe(right);
        },
        120_000,
      );
      it("8: all 10 come back at a higher price", async () => {
        const f = await delivered("r2-all");
        const got = await screenAndSave(f, { boxes: 0, pieces: 10 }, { typed: 55 });
        expect(got).toMatchObject({ credit: 550, order: 600, owes: 50 });
      }, 120_000);

      const unit = (f: F, label: string, factorToBase: number, price: number) =>
        raw.productUnit.create({ data: { tenantId, productId: f.x, label, factorToBase, price } });
      const inUnit = (f: F, unitLabel: string, qty: number, unitPrice: number): Row => ({
        id: f.lineX,
        action: "UPDATE",
        productId: f.x,
        correctDelivered: true,
        unitLabel,
        qty,
        unitPrice,
      });
      it("9: 10 boxes of 24 become 1 Pallet, 2 boxes come back: counted in pieces, and the order stays open to edits", async () => {
        const f = await sold("r3-pallet", { unitsPerBox: 24 });
        await raw.product.update({ where: { id: f.x }, data: { unitsPerBox: 24 } });
        await unit(f, "Pallet", 240, 480);
        const items = [inUnit(f, "Pallet", 1, 480)];
        const got = await screenAndSave(f, { boxes: 2, pieces: 0 }, { items });
        expect(got).toMatchObject({ credit: 96, order: 530, invoiced: 530 });
      }, 120_000);
      it("9: 1 Pallet becomes 20 Cases of 12, 120 pieces come back", async () => {
        const pallet = { qty: 240, boxes: 1, pieces: 0, unitsPerBox: 240, unitLabel: "Pallet" };
        const f = await sold("r3-cases", { ...pallet, unitPrice: 480, subtotal: 480 });
        await raw.product.update({ where: { id: f.x }, data: { unitsPerBox: 24 } });
        await unit(f, "Pallet", 240, 480);
        await unit(f, "Case", 12, 25);
        const items = [inUnit(f, "Case", 20, 25)];
        const got = await screenAndSave(f, { boxes: 0, pieces: 120 }, { items });
        expect(got).toMatchObject({ credit: 250, order: 550, invoiced: 550 });
      }, 120_000);
      it("9: tax on the invoice total alone and a levy of 5.00", async () => {
        const levy5 = { categoryTaxType: "PERCENT_OF_SALE", categoryTaxRate: 1 };
        const line = { ...levy5, categoryTaxAmount: 5 };
        const f = await sold("r3-levy", line, { rate: 0.1, invoiceLine: { taxRate: 0 } });
        const got = await atRate(10, () => screenAndSave(f, two, { typed: 45 }));
        expect(got.credit).toBe(100);
      }, 120_000);
      const all = { boxes: 0, pieces: 10 };
      const own48 = { creditUnitPrice: 48, overrideReason: "agreed" };
      const sixAndFour = [6, 4].map((pieces) => ({ boxes: 0, pieces, ...own48 }));
      it.each([
        [8.25, 7, 55, "all 10", all, 588.5],
        [10, 0, 55, "all 10", all, 550],
        [7, 8.25, 45, "2", two, 97.43],
        [8.25, 7, 45, "rows of 6 and 4 typed 48.00", sixAndFour, 481.5],
      ] as Array<[number, number, number, string, Row | Row[], number]>)(
        "9: the rate went from %s to %s, X to %s.00, %s back: never more than the goods cost now",
        async (was, now, typed, _t, back, credit) => {
          const f = await sold(`r3-rate-${was}-${typed}-${credit}`, {}, { rate: was / 100 });
          const got = await atRate(now, () => screenAndSave(f, back, { typed }));
          expect(got.credit).toBe(credit);
        },
        120_000,
      );
      /** X alone on its own bill, the sale taxed at 8.25% with a levy of 50.00 and 20.00 off the order. */
      async function everyTax(tag: string, bill: "whole" | "DRAFT" | "SENT") {
        const f = await sold(tag, levy, { rate: 0.0825, off: 20 });
        if (bill === "whole") return f;
        await raw.invoiceItem.deleteMany({ where: { invoiceId: f.invoiceId, productId: f.y } });
        await raw.orderItem.update({ where: { id: f.lineX }, data: { invoicedQty: 10 } });
        const sums = { subtotal: 500, discount: 18.18, taxAmount: 91.25, total: 573.07 };
        await raw.invoice.update({ where: { id: f.invoiceId }, data: { ...sums, status: bill } });
        return f;
      }
      it.each(
        (["whole", "DRAFT", "SENT"] as const).flatMap((bill) =>
          [45, 55].map((typed) => [bill, typed] as const),
        ),
      )(
        "10: tax, levy, order discount, X billed %s, to %s.00: one save leaves what two leave",
        async (bill, typed) => {
          await atRate(8.25, async () => {
            const one = await everyTax(`r3-one-${bill}-${typed}`, bill);
            const got = await screenAndSave(one, two, { typed });
            const f = await everyTax(`r3-two-${bill}-${typed}`, bill);
            await save(f, { items: [{ id: f.lineX, unitPrice: typed }] });
            await save(f, { items: [], inlineReturn: twoBack(f) });
            expect(got).toEqual(await figures(f));
          });
        },
        120_000,
      );
      it.each([45, 55])(
        "10: a line with 20.00 off, X to %s.00: one save leaves what two leave",
        async (typed) => {
          const off = { invoiceLine: { discount: 20 } };
          const one = await sold(`r3-off-one-${typed}`, { subtotal: 480 }, off);
          const got = await screenAndSave(one, two, { typed });
          const f = await sold(`r3-off-two-${typed}`, { subtotal: 480 }, off);
          await save(f, { items: [{ id: f.lineX, unitPrice: typed }] });
          await save(f, { items: [], inlineReturn: twoBack(f) });
          expect(got).toEqual(await figures(f));
        },
        120_000,
      );

      /** Everything a save could leave behind: the figures, and every row and counter of the tenant. */
      const everything = async (f: F) => ({
        ...(await figures(f)),
        lines: await raw.orderItem.findMany({
          where: { orderId: f.orderId },
          orderBy: { id: "asc" },
        }),
        order_: await raw.order.findUnique({ where: { id: f.orderId } }),
        invoice: await raw.invoice.findUnique({
          where: { id: f.invoiceId },
          include: { items: true },
        }),
        rows: await Promise.all([
          raw.auditLog.count({ where: { tenantId } }),
          raw.orderRevision.count({ where: { orderId: f.orderId } }),
          raw.stockMovement.count({ where: { productId: f.x } }),
          raw.return.count({ where: { customerId: f.customerId } }),
          raw.creditNote.count({ where: { tenantId } }),
          raw.numberingSequence.findMany({ where: { tenantId }, orderBy: { id: "asc" } }),
        ]),
      });
      const codeOf = (p: Promise<unknown>) =>
        p.then(
          () => "saved",
          (e: any) => e?.getResponse?.()?.code ?? e?.getStatus?.() ?? String(e?.message),
        );
      const as = (f: F, user: JwtPayload, body: object) =>
        tenantCtx.run(tenantId, () => orders.updateOrderItems(f.orderId, body, user));
      it("11: goods that already came back: the preview says so, the save asks why", async () => {
        const f = await delivered("r3-again");
        const all = {
          items: [{ productId: f.x, boxes: 0, pieces: 10 }],
          returnKey: `all-${f.orderId}`,
        };
        await save(f, { items: [], inlineReturn: all });
        const items = [{ id: f.lineX, notes: "again" }];
        const asked = { items: twoBack(f).items, returnKey: "preview" };
        const e: any = await save(f, { items, inlineReturn: asked, previewReturn: true }).catch(
          (err: unknown) => err,
        );
        expect(e).toBeInstanceOf(EditDryRun);
        expect(e.result.chunks).toEqual([expect.objectContaining({ alreadyReturned: true })]);
        await expect(save(f, { items, inlineReturn: twoBack(f) })).rejects.toMatchObject({
          response: { code: "INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED" },
        });
      }, 120_000);
      it("11: a preview leaves order, invoice, memos, stock, log and number counters as they were", async () => {
        const f = await delivered("r3-dry");
        const before = await everything(f);
        expect(await preview(f, [{ id: f.lineX, unitPrice: 45 }])).toBe(90);
        expect(await everything(f)).toEqual(before);
      }, 120_000);
      it("11: an earlier memo of 100.00 without lines and Y at half its price: refused, and the screen says so", async () => {
        const f = await sold("r3-memo", {});
        const y = { qty: 10, unitPrice: 10, subtotal: 100 };
        const lineY = await raw.orderItem.findFirstOrThrow({
          where: { orderId: f.orderId, productId: f.y },
        });
        await raw.orderItem.update({ where: { id: lineY.id }, data: { ...y, deliveredQty: 10 } });
        await raw.invoiceItem.updateMany({ where: { orderItemId: lineY.id }, data: y });
        const sums = { subtotal: 600, total: 600 };
        await raw.order.update({ where: { id: f.orderId }, data: sums });
        await raw.invoice.update({ where: { id: f.invoiceId }, data: sums });
        const memo = { creditNoteNumber: `CN-R3-${run}`, amount: 100, status: "ISSUED" };
        const own = { tenantId, customerId: f.customerId, invoiceId: f.invoiceId };
        await raw.creditNote.create({ data: { ...own, ...memo } as any });
        const before = await everything(f);
        const items = () => [
          { id: f.lineX, unitPrice: 55 },
          { id: lineY.id, unitPrice: 5 },
        ];
        const back = [{ productId: f.x, ...all }];
        const said = await codeOf(screen(f, items(), back));
        const inlineReturn = { items: back, returnKey: `r3-${f.orderId}` };
        expect(await codeOf(save(f, { items: items(), inlineReturn }))).toBe(said);
        expect(said).toBe("ORDER_EDIT_BELOW_CREDIT");
        const { rows, ...after } = await everything(f);
        expect(after).toEqual({ ...before, rows: undefined });
        expect(rows.slice(0, 5)).toEqual(before.rows.slice(0, 5)); // a refused save may burn a number, as on master
      }, 120_000);
      it("11: the whole list sent on a delivered order: refused, so new line ids cannot hide a price", async () => {
        const f = await delivered("r3-list");
        const items = [
          { productId: f.x, qty: 10, unitPrice: 45 },
          { productId: f.y, qty: 5, unitPrice: 10 },
        ];
        const body = { items, replaceAll: true, inlineReturn: twoBack(f) };
        expect(await codeOf(as(f, admin(), body))).toBe("LINES_REPLACE_AFTER_DELIVERY");
        expect((await figures(f)).credit).toBe(0);
      }, 120_000);
      it("11: invoice first, Delivered, price and return in one save: both are saved (W-3803)", async () => {
        const f = await delivered("r3-led");
        const ship = orders.featureConfig;
        const mode = async (_t: string, k: string) =>
          k === "invoice_edit_moves_stock" ? "on" : "ship";
        orders.featureConfig = (quoteService as any).featureConfig = { getEffectiveMode: mode };
        try {
          const items = [{ id: f.lineX, unitPrice: 45 }];
          expect(await codeOf(save(f, { items, inlineReturn: twoBack(f) }))).toBe("saved");
          const saved = { order: 500, invoiced: 500, credit: 90, shelf: 1002 };
          expect(await figures(f)).toMatchObject(saved);
        } finally {
          orders.featureConfig = (quoteService as any).featureConfig = ship;
        }
      }, 120_000);
      const Z = async (f: F) => {
        const own = { tenantId, unit: "each", pricePerUnit: "60.00", currentStock: 1000 };
        const z = await raw.product.create({ data: { ...own, name: `z ${run} ${++seq}` } as any });
        productIds.push(z.id);
        return { f, z: z.id, items: () => [{ productId: z.id, qty: 1, unitPrice: 60 }] };
      };
      type Row3803 = {
        led?: boolean; // the invoice is the sale (its switch), unless said otherwise
        status?: "DELIVERED" | "CONFIRMED" | "PARTIALLY_DELIVERED";
        bill?: "whole" | "part" | "short" | "two" | "each half"; // Y not billed; 6 of the 10 X; Y on its own invoice; X on both
        rate?: number; // sales tax of the sale and of the business, in %
        now?: number; // the business's rate today, when it changed
        off?: number; // X's line discount
        paid?: number;
        before?: "refund" | "return" | "memo" | "loose memo"; // 5 refunded before the invoice; 3 at 50.00 returned against it, or on a credit memo for the line, or on one that names no line
        stays?: true; // the price is not taken: the line and its invoice keep 50.00
        typed: number;
        back?: number;
        of?: "x" | "y" | "older"; // whose goods come back; "older": on another, earlier invoice at 20.00
        // what is right: order, invoices, credit memos, X on the shelf; or the refusal, and then nothing is written
        right: [number, number, number, number] | string;
        kept?: number; // paid past the new total, kept as the customer's credit
        billedAt?: number; // the price the invoice keeps, when it doesn't follow
        aloneIsDropped?: true; // the price saved alone is dropped here, as on master: two saves can't be compared
        by?: "check" | "run" | "till" | "walk-in"; // how `paid` came in: a check not cleared yet, cash on the run or at the till, a walk-in customer
        limit?: number; // the customer's credit limit, in block mode; 20.00 is owed elsewhere
        more?: true; // a third line, 1 at 60.00, that no invoice bills
        creditOnY?: true; // a credit memo of 20.00 for 2 of Y
        closed?: "written off" | "filed month"; // the invoice, or the tax month the line was sold in
        each?: number; // the credit typed for each piece that comes back
        y?: { typed: number; stays?: true }; // Y's new price, beside X's
      };
      const ROWS_3803: Array<[string, Row3803]> = [
        ["whole, down", { typed: 45, right: [500, 500, 90, 1002] }],
        ["whole, up", { typed: 55, right: [600, 600, 110, 1002] }],
        ["whole, same", { typed: 50, right: [550, 550, 100, 1002] }],
        ["whole, down, all of it back", { typed: 45, back: 10, right: [500, 500, 450, 1010] }],
        ["whole, up, all of it back", { typed: 55, back: 10, right: [600, 600, 550, 1010] }],
        ["whole, reopened, down", { status: "CONFIRMED", typed: 45, right: [500, 500, 90, 1002] }],
        [
          "whole, partly delivered, up",
          { status: "PARTIALLY_DELIVERED", typed: 55, right: [600, 600, 110, 1002] },
        ],
        ["part, down", { bill: "part", typed: 45, right: [500, 450, 90, 1002] }],
        ["part, up", { bill: "part", typed: 55, right: [600, 550, 110, 1002] }],
        ["part, same", { bill: "part", typed: 50, right: [550, 500, 100, 1002] }],
        [
          "part, down, all of it back",
          { bill: "part", typed: 45, back: 10, right: [500, 450, 450, 1010] },
        ],
        [
          "part, partly delivered, down",
          { bill: "part", status: "PARTIALLY_DELIVERED", typed: 45, right: [500, 450, 90, 1002] },
        ],
        ["6 of 10 billed, down", { bill: "short", typed: 45, right: [500, 270, 90, 1002] }],
        ["two invoices, down", { bill: "two", typed: 45, right: [500, 500, 90, 1002] }],
        ["two invoices, up", { bill: "two", typed: 55, right: [600, 600, 110, 1002] }],
        [
          "X on two invoices, down: as the price alone",
          { bill: "each half", typed: 45, right: "ORDER_INVOICES_NEED_REVIEW" },
        ],
        ["down, Y comes back", { typed: 45, of: "y", right: [500, 500, 20, 1000] }],
        [
          "part, down, Y comes back",
          { bill: "part", typed: 45, of: "y", right: [500, 450, 20, 1000] },
        ],
        [
          "down, goods of an older invoice",
          { typed: 45, of: "older", right: [500, 500, 40, 1000] },
        ],
        ["up, goods of an older invoice", { typed: 55, of: "older", right: [600, 600, 40, 1000] }],
        ["part paid, down", { paid: 200, typed: 45, right: [500, 500, 90, 1002] }],
        [
          "paid, down: the rest is kept as credit",
          { paid: 550, typed: 45, right: [500, 500, 90, 1002], kept: 50 },
        ],
        ["paid, up", { paid: 550, typed: 55, right: [600, 600, 110, 1002] }],
        [
          "part, paid, down: the rest is kept as credit",
          { bill: "part", paid: 500, typed: 45, right: [500, 450, 90, 1002], kept: 50 },
        ],
        [
          "5 refunded before the invoice, down, the other 5",
          {
            aloneIsDropped: true,
            before: "refund",
            typed: 45,
            back: 5,
            right: [500, 500, 450, 1005],
          },
        ],
        [
          "3 returned on it at 50.00, up",
          { before: "return", typed: 55, right: [600, 600, 260, 1005] },
        ],
        [
          "3 returned on it at 50.00, down: as the price alone",
          { before: "return", typed: 45, right: "ORDER_EDIT_BELOW_CREDIT" },
        ],
        [
          "part, 3 returned on it at 50.00, down: only the return counts",
          { bill: "part", before: "return", typed: 45, right: [550, 500, 250, 1005], stays: true },
        ],
        [
          "part, 3 on a memo for it, down: only the return counts",
          { bill: "part", before: "memo", typed: 45, right: [550, 500, 250, 1002], stays: true },
        ],
        [
          "part, 3 on a memo for it, up",
          { bill: "part", before: "memo", typed: 55, right: [600, 550, 260, 1002] },
        ],
        [
          "part, a memo that names no line, down: only the return counts",
          {
            bill: "part",
            before: "loose memo",
            typed: 45,
            right: [550, 500, 250, 1002],
            stays: true,
          },
        ],
        [
          "part, a memo that names no line, up",
          { bill: "part", before: "loose memo", typed: 55, right: [600, 550, 260, 1002] },
        ],
        [
          "part, reopened, 3 returned on it, down: only the return counts",
          {
            bill: "part",
            status: "CONFIRMED",
            before: "return",
            typed: 45,
            right: [550, 500, 250, 1005],
            stays: true,
          },
        ],
        [
          "switch off, part, 3 returned on it, down",
          {
            led: false,
            bill: "part",
            before: "return",
            typed: 45,
            right: [500, 500, 250, 1005],
            billedAt: 50,
          },
        ],
        [
          "two invoices, 3 returned on it, down: as the price alone",
          { bill: "two", before: "return", typed: 45, right: "ORDER_EDIT_BELOW_CREDIT" },
        ],
        [
          "switch off, 3 returned on it, down",
          { led: false, before: "return", typed: 45, right: "ORDER_EDIT_BELOW_CREDIT" },
        ],
        [
          "switch off, 3 on a memo for it, down",
          { led: false, before: "memo", typed: 45, right: "ORDER_EDIT_BELOW_CREDIT" },
        ],
        [
          "switch off, reopened, 3 returned on it, down",
          {
            led: false,
            status: "CONFIRMED",
            before: "return",
            typed: 45,
            right: [550, 550, 250, 1005],
            stays: true,
          },
        ],
        [
          "switch off, reopened, 3 on a memo for it, down",
          {
            led: false,
            status: "CONFIRMED",
            before: "memo",
            typed: 45,
            right: "ORDER_EDIT_BELOW_CREDIT",
          },
        ],
        [
          "switch off, partly delivered, 3 returned on it, down",
          {
            led: false,
            status: "PARTIALLY_DELIVERED",
            before: "return",
            typed: 45,
            right: "LINE_ALREADY_DELIVERED",
          },
        ],
        [
          "reopened, 3 returned on it, down",
          { status: "CONFIRMED", before: "return", typed: 45, right: "ORDER_EDIT_BELOW_CREDIT" },
        ],
        [
          "partly delivered, 3 returned on it, down",
          {
            status: "PARTIALLY_DELIVERED",
            before: "return",
            typed: 45,
            right: "ORDER_EDIT_BELOW_CREDIT",
          },
        ],
        [
          "part, partly delivered, 3 returned on it, down",
          {
            bill: "part",
            status: "PARTIALLY_DELIVERED",
            before: "return",
            typed: 45,
            right: "ORDER_EDIT_BELOW_CREDIT",
          },
        ],
        [
          "6 of 10 billed, 3 returned on it, down: only the return counts",
          { bill: "short", before: "return", typed: 45, right: [550, 300, 250, 1005], stays: true },
        ],
        [
          "switch off, part, reopened, 3 returned on it, down: the sent invoice keeps its price",
          {
            led: false,
            bill: "part",
            status: "CONFIRMED",
            before: "return",
            typed: 45,
            right: [500, 500, 250, 1005],
            billedAt: 50,
            aloneIsDropped: true,
          },
        ],
        [
          "3 on a memo for it, down: as the price alone",
          { before: "memo", typed: 45, right: "ORDER_EDIT_BELOW_CREDIT" },
        ],
        ["3 on a memo for it, up", { before: "memo", typed: 55, right: [600, 600, 260, 1002] }],
        [
          "part, 3 returned on it at 50.00, up",
          { bill: "part", before: "return", typed: 55, right: [600, 550, 260, 1005] },
        ],
        [
          "part, reopened, down",
          { bill: "part", status: "CONFIRMED", typed: 45, right: [500, 450, 90, 1002] },
        ],
        ["less 20.00, down", { off: 20, typed: 45, right: [480, 480, 86, 1002] }],
        [
          "part, less 20.00, up",
          { off: 20, bill: "part", typed: 55, right: [580, 530, 106, 1002] },
        ],
        ["8.25% tax, down", { rate: 8.25, typed: 45, right: [541.25, 541.25, 97.43, 1002] }],
        [
          "part, 8.25% tax, down",
          { bill: "part", rate: 8.25, typed: 45, right: [541.25, 487.13, 97.43, 1002] },
        ],
        [
          "less 20.00 and 8.25% tax, up",
          { off: 20, rate: 8.25, typed: 55, right: [627.85, 627.85, 114.75, 1002] },
        ],
        [
          "sold at 8.25%, 7% now, up, all of it back",
          { rate: 8.25, now: 7, typed: 55, back: 10, right: [642, 642, 588.5, 1010] },
        ],
        ["switch off, whole, down", { led: false, typed: 45, right: [500, 500, 90, 1002] }],
        [
          "switch off, reopened, down",
          { led: false, status: "CONFIRMED", typed: 45, right: [500, 500, 90, 1002] },
        ],
        [
          "switch off, partly delivered, up",
          { led: false, status: "PARTIALLY_DELIVERED", typed: 55, right: [600, 600, 110, 1002] },
        ],
        [
          "switch off, part, paid, down: the sent invoice keeps its price",
          {
            led: false,
            bill: "part",
            paid: 500,
            typed: 45,
            right: [500, 500, 100, 1002],
            billedAt: 50,
          },
        ],
        [
          "switch off, part, reopened, down: the same",
          {
            led: false,
            bill: "part",
            status: "CONFIRMED",
            typed: 45,
            right: [500, 500, 100, 1002],
            billedAt: 50,
            aloneIsDropped: true,
          },
        ],
        [
          "switch off, paid, down: refused as the price alone",
          { led: false, paid: 550, typed: 45, right: "ORDER_EDIT_WOULD_OVERPAY" },
        ],
        // W-3353: a return beside the price isn't the price alone, so nothing settles the money here
        [
          "switch off, reopened, paid, down: refused",
          {
            led: false,
            status: "CONFIRMED",
            paid: 550,
            typed: 45,
            right: "ORDER_EDIT_WOULD_OVERPAY",
          },
        ],
        // a refusal only the new price meets: the return is saved as before this rule, and the price stays
        ...(
          [
            ["a check not cleared, down", { by: "check" }],
            ["run cash, down", { by: "run" }],
            ["till cash, down", { by: "till" }],

            ["a check not cleared, reopened, down", { by: "check", status: "CONFIRMED" }],
            ["a check not cleared, down, all of it back", { by: "check", back: 10 }],
            [
              "a check not cleared, 6 of 10 billed, down",
              { by: "check", bill: "short", paid: 300, typed: 20 },
            ],
            ["over the credit limit, up", { limit: 580 }],
            ["over the credit limit, reopened, up", { limit: 580, status: "CONFIRMED" }],
            ["over the credit limit, up, all of it back", { limit: 580, back: 10 }],
            ["over the credit limit, 6 of 10 billed, up", { limit: 580, bill: "short" }],
          ] as Array<[string, Partial<Row3803>]>
        ).map(([name, r]): [string, Row3803] => {
          const typed = r.limit ? 55 : 40;
          const paid = r.by ? 500 : undefined;
          const back = r.back ?? 2;
          const billed = r.bill === "short" ? 300 : 500;
          const right: Row3803["right"] = [550, billed, back * 50, 1000 + back];
          return [`part, ${name}`, { bill: "part", typed, paid, stays: true, right, ...r }];
        }),
        [
          "part, an earlier credit on another billed line, paid, down",
          { more: true, creditOnY: true, paid: 550, typed: 40, stays: true, right: [610, 550, 120, 1002] }, // prettier-ignore
        ],
        // the lower price caps the credit typed by hand: no refusal
        [
          "part, all of it back at a typed 50.00, down",
          {
            bill: "part",
            back: 10,
            each: 50,
            typed: 40,
            aloneIsDropped: true,
            right: [450, 400, 400, 1010],
          },
        ],
        // a paid walk-in sale is refused before anything is read, on master too
        [
          "part, a walk-in customer's paid sale, down",
          { bill: "part", by: "walk-in", paid: 500, typed: 40, right: "WALK_IN_SALE_PAID" },
        ],
        // what else a new price can meet: as on master
        [
          "part, written off, down",
          { bill: "part", closed: "written off", typed: 45, right: "INVOICE_ALREADY_WRITTEN_OFF" },
        ],
        [
          "part, in a filed tax month, down",
          { bill: "part", closed: "filed month", typed: 45, right: "FILED_PERIOD_LOCKED" },
        ],
        // X and Y are billed, a third line isn't: only the price in the way stays
        [
          "two prices, paid by check: X down stays, Y up is kept",
          { more: true, by: "check", paid: 550, typed: 40, stays: true, y: { typed: 12 }, right: [620, 560, 100, 1002] }, // prettier-ignore
        ],
        [
          "two prices, paid by check, both down: the larger stays, the smaller is kept",
          { more: true, by: "check", paid: 520, typed: 40, stays: true, y: { typed: 9 }, right: [605, 545, 100, 1002] }, // prettier-ignore
        ],
        [
          "two prices, a credit limit that holds neither: both stay",
          { more: true, limit: 630, typed: 55, stays: true, y: { typed: 11, stays: true }, right: [610, 550, 100, 1002] }, // prettier-ignore
        ],
        [
          "two prices, a credit limit: X up stays, Y up is kept",
          { more: true, limit: 640, typed: 55, stays: true, y: { typed: 11 }, right: [615, 555, 100, 1002] }, // prettier-ignore
        ],
        [
          "two prices, an earlier credit memo for X, both down: X stays, Y is kept",
          { more: true, before: "memo", typed: 45, stays: true, y: { typed: 9 }, right: [605, 545, 250, 1002] }, // prettier-ignore
        ],
      ];
      /** The switch `invoice_edit_moves_stock` while `run` runs. */
      async function invoiceLed<T>(led: boolean, run: () => Promise<T>): Promise<T> {
        const ship = orders.featureConfig;
        const mode = async (_t: string, k: string) =>
          led && k === "invoice_edit_moves_stock" ? "on" : "ship";
        const set = (config: unknown) => {
          orders.featureConfig = (quoteService as any).featureConfig = config;
          orders.invoicesService.featureConfig = config;
        };
        set({ getEffectiveMode: mode });
        try {
          return await run();
        } finally {
          set(ship);
        }
      }
      async function sale3803(tag: string, r: Row3803) {
        const rate = (r.rate ?? 0) / 100;
        const off = r.off ? { subtotal: 500 - r.off, lineDiscount: r.off } : {};
        const billed = r.off ? { invoiceLine: { discount: r.off } } : {};
        const f = await sold(tag, off, { rate, ...billed });
        const y = { orderId: f.orderId, productId: f.y };
        const lineY = (await raw.orderItem.findFirstOrThrow({ where: y })).id;
        const status = r.status ?? "DELIVERED";
        await raw.order.update({ where: { id: f.orderId }, data: { status } });
        /** The invoice bills `qty` of X alone. */
        const xAlone = async (qty: number) => {
          await raw.invoiceItem.deleteMany({ where: { invoiceId: f.invoiceId, productId: f.y } });
          const subtotal = (qty / 10) * (500 - (r.off ?? 0));
          await raw.invoiceItem.updateMany({
            where: { invoiceId: f.invoiceId },
            data: { qty, subtotal },
          });
          const taxAmount = Math.round(subtotal * rate * 100) / 100;
          const data = { subtotal, taxAmount, total: subtotal + taxAmount };
          await raw.invoice.update({ where: { id: f.invoiceId }, data });
        };
        const other = async (orderId: string, item: Row) => {
          const own = { tenantId, customerId: f.customerId, orderId, status: "SENT" };
          const sums = { subtotal: item.subtotal, total: item.subtotal };
          const items = { create: [{ tenantId, description: "other", ...item }] };
          const issueDate = new Date(Date.now() - 20 * 86_400_000);
          const invoiceNumber = `INV-Q-${run}-${++seq}`;
          const made = { ...own, ...sums, items, issueDate, invoiceNumber };
          invoiceIds.push((await raw.invoice.create({ data: made as any })).id);
        };
        const count = async (x: number, ofY: number) => {
          await raw.orderItem.update({ where: { id: f.lineX }, data: { invoicedQty: x } });
          await raw.orderItem.update({ where: { id: lineY }, data: { invoicedQty: ofY } });
        };
        const bill = r.bill ?? "whole";
        if (bill !== "whole") await xAlone(bill === "short" || bill === "each half" ? 6 : 10);
        if (bill === "two")
          await other(f.orderId, { orderItemId: lineY, productId: f.y, qty: 5, unitPrice: 10, subtotal: 50 }); // prettier-ignore
        if (bill === "each half")
          await other(f.orderId, { orderItemId: f.lineX, productId: f.x, qty: 4, unitPrice: 50, subtotal: 200 }); // prettier-ignore
        await count(bill === "short" ? 6 : 10, bill === "whole" || bill === "two" ? 5 : 0);
        if (r.more) {
          const z = (await Z(f)).z;
          const line = { tenantId, orderId: f.orderId, productId: z, qty: 1, unitPrice: 60 };
          await raw.orderItem.create({ data: { ...line, subtotal: 60, deliveredQty: 1 } });
          await raw.order.update({ where: { id: f.orderId }, data: { subtotal: 610, total: 610 } });
        }
        if (r.limit || r.by === "walk-in") {
          const data = { creditLimit: r.limit, isWalkIn: r.by === "walk-in" };
          await raw.customer.update({ where: { id: f.customerId }, data });
        }
        if (r.by === "till")
          await raw.order.update({ where: { id: f.orderId }, data: { counterSale: true } });
        if (r.by === "run") {
          const route = await raw.route.create({ data: { name: `r ${run} ${++seq}`, tenantId } });
          const day = { scheduledDate: new Date(), status: "COMPLETED" as const };
          const { id } = await raw.routeRun.create({
            data: { tenantId, routeId: route.id, ...day },
          });
          await raw.order.update({ where: { id: f.orderId }, data: { routeRunId: id } });
        }
        let product = r.of === "y" ? f.y : f.x;
        if (r.of === "older") {
          product = (await Z(f)).z;
          const line = { tenantId, productId: product, qty: 4, unitPrice: 20, subtotal: 80 };
          const own = { tenantId, customerId: f.customerId, status: "DELIVERED" as const };
          const lineItems = { create: [{ ...line, deliveredQty: 4, invoicedQty: 4 }] };
          const old = await raw.order.create({
            data: { ...own, subtotal: 80, total: 80, lineItems },
            include: { lineItems: true },
          });
          orderIds.push(old.id);
          await other(old.id, { ...line, orderItemId: old.lineItems[0].id });
        }
        if (r.paid) {
          const { total } = await raw.invoice.findUniqueOrThrow({ where: { id: f.invoiceId } });
          const paid = { tenantId, invoiceId: f.invoiceId, amount: r.paid, method: "CASH" };
          const check = { method: "CHECK", status: "PENDING", checkStatus: "RECORDED" };
          const how = r.by === "check" ? check : { status: "PAID" };
          await raw.invoicePayment.create({ data: { ...paid, ...how } as any });
          const paidUp = r.paid === Number(total) ? "PAID" : "PARTIAL";
          await raw.invoice.update({ where: { id: f.invoiceId }, data: { status: paidUp } });
        }
        if (r.before === "refund") await earlier(f, tag, 250);
        /** An issued credit memo of the invoice for `qty` of one line. */
        const memo = async (orderItemId: string, qty: number, amount: number, named = true) => {
          const where = { invoiceId: f.invoiceId, orderItemId };
          const billed = await raw.invoiceItem.findFirstOrThrow({ where });
          const items = { create: [{ tenantId, invoiceItemId: billed.id, qty, amount }] };
          const own = { tenantId, customerId: f.customerId, invoiceId: f.invoiceId };
          const note = { creditNoteNumber: `CN-M-${run}-${++seq}`, amount, status: "ISSUED" };
          await raw.creditNote.create({
            data: { ...own, ...note, ...(named && { items }) } as any,
          });
        };
        if (r.creditOnY) await memo(lineY, 2, 20);
        if (r.before === "memo" || r.before === "loose memo")
          await memo(f.lineX, 3, 150, r.before === "memo");
        if (r.before === "return") {
          const items = [{ productId: f.x, boxes: 0, pieces: 3 }];
          await save(f, { items: [], inlineReturn: { items, returnKey: `b-${f.orderId}` } });
        }
        if (r.closed === "written off")
          await raw.invoice.update({ where: { id: f.invoiceId }, data: { status: "WRITTEN_OFF" } });
        if (r.closed === "filed month") {
          const category = { tenantId, name: `Acme Tobacco ${run}` };
          const { id } = await raw.trackedCategory.create({ data: category });
          const own = { tenantId, trackedCategoryId: id };
          const sold = { orderId: f.orderId, orderItemId: f.lineX, qty: "10", netSales: "500.00" };
          const month = { soldAt: new Date(Date.UTC(2026, 0, 15)), periodBucket: "2026-01" };
          const entry = { ...own, ...sold, ...month, entryType: "SALE" };
          await raw.regulatedSalesLedger.create({ data: entry as any });
          const period = {
            ...{ reportTemplate: "GENERIC", cadence: "MONTHLY", periodKey: "2026-01", rows: [] },
            periodStart: new Date(Date.UTC(2026, 0, 1)),
            periodEnd: new Date(Date.UTC(2026, 1, 1)),
          };
          const locked = { status: "LOCKED", lockedAt: new Date(), lockReason: "test" };
          await raw.regulatedFiling.create({ data: { ...own, ...period, ...locked } as any });
        }
        const typed = r.each ? { creditUnitPrice: r.each, overrideReason: "as sold" } : {};
        return {
          f,
          lineY,
          back: [{ productId: product, boxes: 0, pieces: r.back ?? 2, ...typed }],
        };
      }
      /** Order, its invoices, credit memos, X on the shelf, the price on the line and what was kept as credit. */
      const state3803 = async (f: F) => {
        const { order, invoiced, credit, owes, shelf } = await figures(f);
        const line = await raw.orderItem.findUniqueOrThrow({ where: { id: f.lineX } });
        const rows = await raw.invoiceItem.findMany({ where: { orderItemId: f.lineX } });
        const kept = await raw.advancePayment.findMany({ where: { customerId: f.customerId } });
        return {
          money: [order, invoiced, credit, shelf].map((n) => Math.round(n * 100) / 100),
          owes: Math.round(owes * 100) / 100,
          price: Number(line.unitPrice),
          priceY: Number(
            (
              await raw.orderItem.findFirstOrThrow({
                where: { orderId: f.orderId, productId: f.y },
              })
            ).unitPrice,
          ),
          billedAt: rows.map((i) => Number(i.unitPrice)),
          kept: kept.reduce((sum, a: any) => sum + Number(a.amount), 0),
        };
      };
      describe("W-3803: a new price and a return in one save both count", () => {
        it.each(ROWS_3803)(
          "%s",
          async (name, r) => {
            const go = async (steps: "one" | "two") => {
              const { f, back, lineY } = await sale3803(`w3803-${steps}-${++seq}`, r);
              const items = () => [
                { id: f.lineX, unitPrice: r.typed },
                ...(r.y ? [{ id: lineY, unitPrice: r.y.typed }] : []),
              ];
              const inlineReturn = { items: back, returnKey: `w3803-${f.orderId}` };
              const before = await state3803(f);
              const said: string[] = [];
              const shown = steps === "one" ? await box(f, items(), back) : undefined;
              const asked = { items: items(), replaceAll: false, previewReturn: true };
              const total =
                steps === "one" &&
                (await tenantCtx.run(tenantId, () =>
                  askEditTotal(orders, f.orderId, asked as any, admin() as any).then(
                    (t) => t.total,
                    (e) => e?.getResponse?.()?.code,
                  ),
                ));
              if (steps === "one") expect(await state3803(f)).toEqual(before);
              if (steps === "two") {
                said.push(await codeOf(save(f, { items: items() })));
                said.push(await codeOf(save(f, { items: [], inlineReturn })));
              } else said.push(await codeOf(save(f, { items: items(), inlineReturn })));
              const after = await state3803(f);
              if (steps === "one" && said[0] === "saved") {
                // the same key again: nothing moves
                await codeOf(save(f, { items: items(), inlineReturn }));
                expect(await state3803(f)).toEqual(after);
                // the box showed the credit that was given
                expect(shown.total ?? shown).toBe(roundMoney(after.money[2] - before.money[2]));
                // and the page's total was the order's
                expect(total).toBe(after.money[0]);
                // and a later save with only a note moves nothing
                expect(await codeOf(save(f, { items: [], orderNotes: "later" }))).toBe("saved");
                expect(await state3803(f)).toEqual(after);
              }
              return { said, before, after, shown: shown?.total ?? shown, total };
            };
            if (r.limit) orders.resolveCreditMode = async () => ({ mode: "block" });
            await atRate(r.now ?? r.rate ?? 0, () =>
              invoiceLed(r.led ?? true, async () => {
                const one = await go("one");
                const { said, before, after, shown, total } = one;
                if (process.env.W3803_OUT)
                  require("fs").appendFileSync(process.env.W3803_OUT, `${JSON.stringify({ name, said, before, after, shown, total })}\n`); // prettier-ignore
                if (typeof r.right === "string") {
                  expect({ said, after }).toEqual({ said: [r.right], after: before });
                  return;
                }
                expect({ said, ...after }).toMatchObject({
                  said: ["saved"],
                  money: r.right,
                  price: r.stays ? 50 : r.typed,
                  priceY: r.y && !r.y.stays ? r.y.typed : 10,
                  billedAt: [r.billedAt ?? (r.stays ? 50 : r.typed)],
                  kept: r.kept ?? 0,
                });
                if (!r.aloneIsDropped && !r.stays) expect(after).toEqual((await go("two")).after);
              }),
            ).finally(() => delete orders.resolveCreditMode);
          },
          120_000,
        );
        it("W-3353: switch off, credit kept at 45.00, then 50.00 with 2 back: the new memo pays, the kept credit stays", async () => {
          const { f, back } = await sale3803(`w3353-${++seq}`, { paid: 550, typed: 45, right: "" });
          const money = async () => {
            const payments = await raw.invoicePayment.findMany({
              where: { invoiceId: f.invoiceId, status: "PAID" },
              orderBy: { createdAt: "asc" },
            });
            const credits = await raw.advancePayment.findMany({
              where: { customerId: f.customerId },
            });
            return {
              ...(await state3803(f)),
              paid: payments.map((p) => `${p.method} ${Number(p.amount)}`),
              free: credits.map((c) => Number(c.balance)),
            };
          };
          await invoiceLed(false, async () => {
            const down = { id: f.lineX, unitPrice: 45 };
            await save(f, { items: [down], paidCut: { answer: "CREDIT" } });
            expect(await money()).toMatchObject({ paid: ["CASH 500"], free: [50] });
            const inlineReturn = { items: back, returnKey: `w3353-${f.orderId}` };
            await save(f, { items: [{ id: f.lineX, unitPrice: 50 }], inlineReturn });
          });
          expect(await money()).toMatchObject({
            paid: ["CASH 500", "CREDIT_NOTE 50"],
            free: [50],
            price: 50,
          });
        }, 120_000);
        /**
         * The save, or the page's total, of a row's prices beside its return, its transactions watched. `between` runs once
         * the first one was refused; `conflictAt` ends in a lock conflict instead of its own answer. `keys`: two of these saves at the same moment, each with its key. Never more than 9 each.
         */
        const watched = async (
          name: string,
          ask: boolean,
          more: {
            between?: (f: F) => Promise<unknown>;
            conflictAt?: number;
            stale?: boolean;
            keys?: string[];
          },
        ) => {
          const r = new Map(ROWS_3803).get(name)!;
          if (r.limit) orders.resolveCreditMode = async () => ({ mode: "block" });
          const { f, back, lineY } = await sale3803(`w3803-again-${++seq}`, r);
          const at = { where: { orderId: f.orderId }, _max: { revisionNumber: true as const } };
          const latest = async () => (await raw.orderRevision.aggregate(at))._max.revisionNumber;
          if (more.stale) await save(f, { items: [], orderNotes: "a first revision" });
          const expectedRevisionNumber = more.stale ? await latest() : undefined;
          const items = [
            { id: f.lineX, unitPrice: r.typed },
            ...(r.y ? [{ id: lineY, unitPrice: r.y.typed }] : []),
          ];
          const real = prisma.tenantTransaction.bind(prisma) as any;
          const counter = new AsyncLocalStorage<{ ran: number }>();
          let refused = false;
          (prisma as any).tenantTransaction = async (fn: any, opts: any) => {
            if (![5_000, 15_000, 20_000].includes(opts?.timeout)) return real(fn, opts);
            const nth = ++counter.getStore()!.ran;
            if (nth > 9) throw new Error("it never stops");
            const conflict = Object.assign(new Error("lock timeout"), { code: "55P03" });
            const run = async (tx: any) => {
              const own = fn(tx);
              if (nth !== more.conflictAt) return own;
              await own.catch(() => undefined);
              throw conflict;
            };
            return real(run, opts).catch(async (e: unknown) => {
              if (!refused && more.between) {
                refused = true;
                await more.between(f);
              }
              throw e;
            });
          };
          try {
            const send = (key: string) => {
              const own = { ran: 0 };
              const body = () => ({ items: items.map((e) => ({ ...e })), expectedRevisionNumber });
              const inlineReturn = { items: back, returnKey: `again-${key}-${f.orderId}` };
              const total = () =>
                tenantCtx.run(tenantId, () => {
                  const asked = { ...body(), replaceAll: false, previewReturn: true };
                  return askEditTotal(orders, f.orderId, asked as any, admin() as any);
                });
              return counter.run(own, async () => {
                const said = await codeOf(ask ? total() : save(f, { ...body(), inlineReturn }));
                return { said, ran: own.ran };
              });
            };
            const sent = await Promise.all((more.keys ?? ["one"]).map(send));
            return { ...sent[0], sent, r, after: await state3803(f) };
          } finally {
            delete (prisma as any).tenantTransaction;
            delete orders.resolveCreditMode;
          }
        };
        const CHECK = "part, a check not cleared, down";
        it.each([
          ["the save: a colleague saved", false, "ORDER_REVISION_STALE"],
          ["the save: the order was reopened", false, "ORDER_CHANGED_DURING_EDIT"],
          ["the total: a colleague saved", true, "ORDER_REVISION_STALE"],
          ["the total: the order was reopened", true, "ORDER_CHANGED_DURING_EDIT"],
        ])(
          "%s between two attempts: it answers, nothing written",
          async (_n, ask, code) => {
            const stale = code === "ORDER_REVISION_STALE";
            const between = async (f: F) => {
              const where = { orderId: f.orderId };
              if (!stale)
                return raw.order.update({
                  where: { id: f.orderId },
                  data: { status: "CONFIRMED" },
                });
              const { id: _id, ...last } = await raw.orderRevision.findFirstOrThrow({
                where,
                orderBy: { revisionNumber: "desc" },
              });
              const revisionNumber = last.revisionNumber + 1;
              return raw.orderRevision.create({ data: { ...last, revisionNumber } as any });
            };
            await invoiceLed(true, async () => {
              const { said, ran, after } = await watched(CHECK, ask, { between, stale });
              expect({ said, ran }).toEqual({ said: code, ran: 2 });
              expect(after.money).toEqual([550, 500, 0, 1000]);
            });
          },
          120_000,
        );
        it.each([
          [CHECK, 1, 3],
          [CHECK, 2, 3],
          ["part, over the credit limit, up", 1, 3],
          ["part, over the credit limit, up", 2, 3],
          ["two prices, a credit limit that holds neither: both stay", 1, 4],
          ["two prices, a credit limit that holds neither: both stay", 2, 4],
        ])(
          "%s: a lock conflict in transaction %i: the return is saved",
          async (name, conflictAt, runs) => {
            await invoiceLed(true, async () => {
              const { said, ran, r, after } = await watched(name, false, { conflictAt });
              expect({ said, ran, money: after.money }).toEqual({
                said: "saved",
                ran: runs,
                money: r.right,
              });
              expect([after.price, after.priceY]).toEqual([50, 10]);
            });
          },
          120_000,
        );
        it("a full list that raises a line sold at an older excise rate, after a lock conflict: all of it is saved", async () => {
          const list = async (conflict: boolean) => {
            const { f, lineY } = await sale3803(`w3803-split-${++seq}`, { typed: 50, right: "" });
            await raw.invoiceItem.deleteMany({ where: { invoiceId: f.invoiceId } });
            await raw.invoice.delete({ where: { id: f.invoiceId } });
            const kind = { taxType: "EXCISE_PER_UNIT" as const, rate: 0.08 };
            const category = { tenantId, name: `Acme Excise ${run} ${++seq}`, ...kind };
            const { id } = await raw.trackedCategory.create({ data: category });
            await raw.product.update({ where: { id: f.x }, data: { trackedCategoryId: id } });
            const older = {
              ...{ trackedCategoryId: id, categoryTaxType: kind.taxType },
              ...{ categoryTaxRate: 0.05, categoryPriceIncludesTax: false },
            };
            // nothing is delivered or billed yet: a full list is refused after that
            const open = { deliveredQty: 0, invoicedQty: 0 };
            await raw.orderItem.update({ where: { id: f.lineX }, data: { ...open, ...older } });
            await raw.orderItem.update({ where: { id: lineY }, data: open });
            await raw.order.update({ where: { id: f.orderId }, data: { status: "CONFIRMED" } });
            const real = prisma.tenantTransaction.bind(prisma) as any;
            let hit = !conflict;
            (prisma as any).tenantTransaction = (fn: any, opts: any) =>
              real(async (tx: any) => {
                const done = await fn(tx);
                if (hit || ![15_000, 20_000].includes(opts?.timeout)) return done;
                hit = true;
                throw Object.assign(new Error("lock timeout"), { code: "55P03" });
              }, opts);
            const items = [
              { id: f.lineX, productId: f.x, qty: 15, unitPrice: 50 },
              { id: lineY, productId: f.y, qty: 5, unitPrice: 10 },
            ];
            try {
              const said = await save(f, { items, replaceAll: true }).then(
                () => "saved",
                (e: Error) => e.message,
              );
              expect([conflict, said]).toEqual([conflict, "saved"]);
            } finally {
              delete (prisma as any).tenantTransaction;
            }
            expect(hit).toBe(true);
            const where = { orderId: f.orderId, productId: f.x };
            const lines = await raw.orderItem.findMany({ where, orderBy: { qty: "desc" } });
            const { total } = await raw.order.findUniqueOrThrow({ where: { id: f.orderId } });
            return { qty: lines.map((l) => Number(l.qty)), total: Number(total) };
          };
          const plain = await list(false);
          expect(plain.qty).toEqual([10, 5]);
          expect(await list(true)).toEqual(plain);
        }, 120_000);
        it.each([
          ["with one key", ["one", "one"]],
          ["from two tabs", ["one", "two"]],
        ])(
          "the same save twice at the same moment, %s: one saves, the other answers",
          async (_n, keys) => {
            await invoiceLed(true, async () => {
              const { sent, r, after } = await watched(CHECK, false, { stale: true, keys });
              const told = ["ORDER_REVISION_STALE", "saved"];
              expect(sent.map((one) => one.said).sort()).toEqual(told);
              expect(Math.max(...sent.map((one) => one.ran))).toBeLessThanOrEqual(3);
              expect(after.money).toEqual(r.right);
              expect(after.price).toBe(50);
            });
          },
          120_000,
        );
        it("two people save at once: one save counts, whole, and the other is told", async () => {
          await invoiceLed(true, async () => {
            const { f, back } = await sale3803("w3803-race", { typed: 45, right: "" });
            await save(f, { items: [], orderNotes: "a first revision" });
            const { revisionNumber } = await raw.orderRevision.findFirstOrThrow({
              where: { orderId: f.orderId },
              orderBy: { revisionNumber: "desc" },
            });
            const by = (unitPrice: number) =>
              codeOf(
                save(f, {
                  items: [{ id: f.lineX, unitPrice }],
                  inlineReturn: { items: back, returnKey: `race-${unitPrice}-${f.orderId}` },
                  expectedRevisionNumber: revisionNumber,
                }),
              );
            const said = await Promise.all([by(45), by(55)]);
            expect(said.filter((s) => s === "saved")).toHaveLength(1);
            const right = said[0] === "saved" ? [500, 500, 90, 1002] : [600, 600, 110, 1002];
            expect((await state3803(f)).money).toEqual(right);
          });
        }, 120_000);
        it("a new count beside a return is still refused, nothing written", async () => {
          await invoiceLed(true, async () => {
            const { f, back } = await sale3803("w3803-count", { typed: 45, right: "" });
            const before = await state3803(f);
            const items = [{ id: f.lineX, unitPrice: 45, qty: 8, correctDelivered: true }];
            const inlineReturn = { items: back, returnKey: `count-${f.orderId}` };
            expect(await codeOf(save(f, { items, inlineReturn }))).toBe("LINE_ALREADY_DELIVERED");
            expect(await state3803(f)).toEqual(before);
          });
        }, 120_000);
      });
      const allBack = (f: F) => ({
        items: [{ productId: f.x, boxes: 0, pieces: 10 }],
        returnKey: `all-${f.orderId}`,
      });
      /** What the Returns box gets: the credit and each line's flags, or the refusal's code. */
      const box = (f: F, items: object[], back: object[], more: object = {}) =>
        save(f, {
          items,
          ...more,
          inlineReturn: { items: back, returnKey: `pv-${f.orderId}` },
          previewReturn: true,
        }).then(
          () => "saved",
          (e: any) => (e instanceof EditDryRun ? (e.result as any) : e?.getResponse?.()?.code),
        );
      it("12: a product with a selling warning beside the return: the preview shows both flags, the save still asks", async () => {
        const { f, z, items } = await Z(await delivered("r4-warn"));
        await save(f, { items: [], inlineReturn: allBack(f) });
        const never = (await Z(f)).z;
        const plain = orders.sellingRestrictions;
        orders.sellingRestrictions = {
          getPolicy: async () => ({ enabled: true, staffChannelEnabled: true }),
          assertLinesSellable: async (p: any) => {
            if (p.lines.some((l: any) => l.productId === z) && !p.ack?.warningHash)
              throw new ConflictException({ code: "RESTRICTION_WARNING", message: "asks" });
          },
        };
        try {
          const before = await everything(f);
          expect(await box(f, items(), twoBack(f).items)).toMatchObject({
            total: 20, // beyond what was sold: at the list price
            chunks: [{ alreadyReturned: true }],
          });
          const y = [{ productId: never, boxes: 0, pieces: 1 }];
          expect(await box(f, items(), y)).toMatchObject({
            total: 60,
            chunks: [{ neverSold: true }],
          });
          expect(await everything(f)).toEqual(before);
          const back = twoBack(f).items.map((i) => ({
            ...i,
            alreadyReturnedReason: "came back twice",
          }));
          const body = { inlineReturn: { items: back, returnKey: `w-${f.orderId}` } };
          expect(await codeOf(save(f, { ...body, items: items() }))).toBe("RESTRICTION_WARNING");
          const yes = { warningHash: "a".repeat(64) };
          expect(await codeOf(save(f, { ...body, ...yes, items: items() }))).toBe("saved");
          expect((await figures(f)).credit).toBe(520);
        } finally {
          orders.sellingRestrictions = plain;
        }
      }, 120_000);
      it("12: an invoice the save must bring in step first: the preview shows the flag and figure of 'Update invoice and save'", async () => {
        const { f, items } = await Z(await delivered("r4-step"));
        await earlier(f, "step", 250);
        await raw.invoice.update({ where: { id: f.invoiceId }, data: { status: "DRAFT" } });
        await raw.orderItem.update({ where: { id: f.lineX }, data: { invoicedQty: 10 } }); // Y's count says not billed
        orders.fromOrder = new UpdateFromOrderService(prisma, orders.invoicesService);
        try {
          const back = [{ ...allBack(f).items[0], alreadyReturnedReason: "came back twice" }];
          const before = await everything(f);
          const shown = await box(f, items(), back);
          expect(shown.chunks).toContainEqual(expect.objectContaining({ alreadyReturned: true }));
          const typed = [...items(), { id: f.lineX, unitPrice: 45 }];
          expect(await box(f, typed, back)).toBe("ORDER_INVOICES_NEED_REVIEW"); // the sheet asks which price: no figure yet
          expect(await everything(f)).toEqual(before);
          const body = { inlineReturn: { items: back, returnKey: `u-${f.orderId}` } };
          const asked = save(f, { ...body, items: items() });
          const { code, invoicePreview: p } = await asked.catch((e: any) => e.getResponse());
          expect(code).toBe("ORDER_INVOICES_NEED_REVIEW");
          const invoiceUpdate = {
            invoiceId: f.invoiceId,
            choices: {},
            expectedUpdatedAt: p.updatedAt,
            expectedNewTotal: p.newInvoiceTotal,
            expectedOrderTotal: p.orderTotalAfter,
          };
          expect(await codeOf(save(f, { ...body, invoiceUpdate, items: items() }))).toBe("saved");
          expect((await figures(f)).credit).toBe(250 + shown.total);
        } finally {
          orders.fromOrder = undefined;
        }
      }, 120_000);
      it("12: a paid invoice the new price would leave overpaid: the preview shows the credit, the save refuses as before", async () => {
        const f = await delivered("r4-paid");
        const paid = { tenantId, invoiceId: f.invoiceId, amount: 550, method: "CASH" };
        await raw.invoicePayment.create({ data: { ...paid, status: "PAID" } as any });
        const before = await everything(f);
        const items = () => [{ id: f.lineX, unitPrice: 45 }];
        expect(await box(f, items(), twoBack(f).items)).toMatchObject({ total: 90 });
        expect(await codeOf(save(f, { items: items(), inlineReturn: twoBack(f) }))).toBe(
          "ORDER_EDIT_WOULD_OVERPAY",
        );
        expect({ ...(await everything(f)), rows: 0 }).toEqual({ ...before, rows: 0 });
      }, 120_000);
      it("12: a missing license or a credit limit the save must ask about: the preview shows the credit", async () => {
        const f = await delivered("r4-ask");
        const where = { id: f.customerId };
        await raw.customer.update({ where, data: { creditLimit: 100 } });
        const refuse = async () => {
          throw new ConflictException({ code: "REGULATED_AUTH_REQUIRED", message: "asks" });
        };
        const { authGuard } = orders;
        for (const [guard, mode, code] of [
          [{ assertAuthorizedOrThrow: refuse }, "off", "REGULATED_AUTH_REQUIRED"],
          [authGuard, "block", "CREDIT_LIMIT_EXCEEDED"],
        ] as const) {
          Object.assign(orders, { authGuard: guard, resolveCreditMode: async () => ({ mode }) });
          try {
            const items = () => [{ id: f.lineX, unitPrice: 55 }];
            expect(await box(f, items(), twoBack(f).items)).toMatchObject({ total: 110 });
            const now = save(f, { items: items(), inlineReturn: twoBack(f) });
            expect(await codeOf(now)).toBe(code);
          } finally {
            delete orders.resolveCreditMode;
            orders.authGuard = authGuard;
          }
        }
      }, 120_000);
      it.each(["CUSTOMER", "DRIVER"])(
        "11: `previewReturn` from a %s, or without a return: refused, nothing written",
        async (role) => {
          const f = await delivered(`r3-role-${role}`);
          const { userId } = await raw.customer.findUniqueOrThrow({ where: { id: f.customerId } });
          const before = await everything(f);
          const items = [{ id: f.lineX, unitPrice: 45 }];
          const body = { items, replaceAll: false, previewReturn: true };
          for (const p of [principal(role, userId!), admin()])
            for (const inlineReturn of p.role === role ? [twoBack(f), undefined] : [undefined])
              expect(await codeOf(as(f, p, { ...body, inlineReturn }))).not.toBe("saved");
          expect(await everything(f)).toEqual(before);
        },
        120_000,
      );
    });
  },
);
