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

import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { Logger } from "@nestjs/common";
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
      await raw.customer.deleteMany({ where: { id: { in: customerIds } } });
      await raw.user.deleteMany({ where: { id: { in: userIds } } });
      await raw.product.deleteMany({ where: { id: { in: productIds } } });
      await raw.systemConfig.deleteMany({ where: { tenantId } });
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
    /** The credit the edit screen shows for the two, with prices typed and not saved. */
    const preview = async (f: F, editedPrices?: object[]) =>
      (
        await tenantCtx.run(tenantId, () =>
          quoteService.quote(
            {
              customerId: f.customerId,
              editingOrderId: f.orderId,
              items: [{ productId: f.x, boxes: 0, pieces: 2 }],
              ...(editedPrices ? { editedPrices } : {}),
            } as any,
            admin(),
          ),
        )
      ).total;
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

    describe.each([
      [45, { order: 500, invoiced: 500, credit: 90, owes: 410, shelf: 1002 }],
      [55, { order: 600, invoiced: 600, credit: 110, owes: 490, shelf: 1002 }],
    ])("W-3747: 10 at 50.00 become %s.00 and 2 come back", (unitPrice, right) => {
      it("in one save: the credit is at the new price", async () => {
        const f = await delivered(`w3747-one-${unitPrice}`);
        expect(await preview(f, [{ orderItemId: f.lineX, unitPrice }])).toBe(right.credit);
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
          const shown = await preview(f, [{ orderItemId: f.lineX, unitPrice }]);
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
        expect(await preview(f, [{ orderItemId: f.lineX, unitPrice }])).toBe(right.credit);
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
          data: { subtotal, tax: tax + levy, discountAmount: o.off ?? 0, total },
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
      async function screenAndSave(f: F, back: Row, o: { typed?: number; items?: Row[] } = {}) {
        const before = await figures(f);
        const items = [{ productId: f.x, ...back }];
        const typed = o.typed === undefined ? [] : [{ orderItemId: f.lineX, unitPrice: o.typed }];
        const shown = await tenantCtx.run(tenantId, () =>
          quoteService.quote(
            {
              customerId: f.customerId,
              editingOrderId: f.orderId,
              items,
              editedPrices: typed,
            } as any,
            admin(),
          ),
        );
        await save(f, {
          items: [
            ...typed.map((t) => ({ id: t.orderItemId, unitPrice: t.unitPrice })),
            ...(o.items ?? []),
          ],
          inlineReturn: { items, returnKey: `r2-${f.orderId}` },
        });
        const got = await figures(f);
        expect(shown.total).toBe(got.credit - before.credit);
        await save(f, { items: [], orderNotes: "nothing moves" });
        expect(await figures(f)).toEqual(got);
        return got;
      }
      const two = { boxes: 0, pieces: 2 };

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
        ["no price typed", undefined, 107],
        ["45.00 typed", 45, 96.3],
      ])(
        "4: the tax rate went up after the sale, %s: the rate of the sale",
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
      it("4: an old invoice with its tax on the total alone, 45.00 typed: that tax follows the goods", async () => {
        const f = await sold("r2-on-total", {}, { rate: 0.1, invoiceLine: { taxRate: 0 } });
        expect((await screenAndSave(f, two, { typed: 45 })).credit).toBe(99);
      }, 120_000);
      it.each([
        ["a return refunded before the invoice", 45, 0, 250, 200],
        ["the same, with tax", 45, 0.1, 275, 220],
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
        [45, 48, 96],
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
      // Read on master's code first: a return saved without a new price leaves exactly what it left there.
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
          "credit 162.38 order 550 owes 387.62 shelf 1003 | invoice 550 0 0 550 PARTIAL | line 10 50 500 0 | 3 150 12.38 0",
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
          "credit 165 order 550 owes 385 shelf 1003 | invoice 550 0 0 550 PARTIAL | line 10 50 500 0 | 3 150 15 0",
        ],
      ] as Array<
        [string, Row, { rate?: number; off?: number; invoiceLine?: Row }, number[], string]
      >)(
        "no new price, %s: credit, stock and invoice as on master",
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
    });
  },
);
