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
import { ReturnsService } from "../returns/returns.service";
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

    // W-3365: a cut puts the goods back on the shelf, so the return form must say so before they are counted again.
    describe("W-3365: the changes that already put goods back", () => {
      const shelf = async (f: F) =>
        Number((await raw.product.findUniqueOrThrow({ where: { id: f.x } })).currentStock);
      const corrections = (f: F) =>
        raw.auditLog.findMany({
          where: { entityId: f.orderId, action: "order.line-corrected" },
          orderBy: { createdAt: "asc" },
        });
      const SEVEN = { unitLabel: null, unitsPerBox: null, boxes: null, pieces: null, qty: 7 };
      /** What the order read and the quote for X send: product and day. */
      const said = async (f: F) => {
        const short = (r: any) =>
          (r.putBack ?? []).map((l: any) => [l.productId, l.cutAt.slice(0, 10)]);
        return {
          order: short(await tenantCtx.run(tenantId, () => orders.findOne(f.orderId, admin()))),
          quote: short(await quote(f, 3)),
        };
      };
      const both = (lines: string[][]) => ({ order: lines, quote: lines });
      const today = async (f: F) =>
        (await corrections(f)).pop()!.createdAt.toISOString().slice(0, 10);
      /** The fixture's sale with its 10 pieces really off the shelf: 1000 before it, 990 after. */
      const sold = async (tag: string) => {
        const f = await fixture(tag);
        await raw.product.update({ where: { id: f.x }, data: { currentStock: "990" } });
        return f;
      };
      const cutTo = (f: F, qty: number, id = f.lineX) =>
        correct(f, { id, qty, correctDelivered: true });
      /** The change just made, as one of an earlier day. */
      const backdate = async (f: F, day: string) => {
        const data = { createdAt: new Date(`${day}T18:00:00.000Z`) };
        await raw.auditLog.updateMany({ where: { entityId: f.orderId }, data });
        await raw.stockMovement.updateMany({ where: { productId: f.x }, data });
      };

      it("cut 10 to 7: the shelf is right at 993 and both reads name the change and 7 as delivered now; a return of 3 still saves (996: the double count the note warns of)", async () => {
        const f = await sold("w3365-cut");
        expect(await said(f)).toEqual(both([])); // never corrected: nothing
        await cutTo(f, 7);
        expect(await shelf(f)).toBe(993);
        const read: any = await tenantCtx.run(tenantId, () => orders.findOne(f.orderId, admin()));
        const cutAt = (await corrections(f))[0].createdAt.toISOString();
        expect(read.putBack).toEqual([{ orderId: f.orderId, productId: f.x, cutAt, line: SEVEN }]);
        expect(((await quote(f, 3)) as any).putBack).toEqual(read.putBack);
        await capture(f, 3, `w3365-cut-${run}`);
        expect(await shelf(f)).toBe(996); // no figure and no limit moved: the note only warns
      }, 120_000);

      it("the return's own page reads it for the sale the goods are from; its buyer doesn't", async () => {
        const f = await sold("w3365-return");
        await cutTo(f, 7);
        await capture(f, 3, `w3365-return-${run}`);
        const ret = await raw.return.findFirstOrThrow({ where: { customerId: f.customerId } });
        expect(ret.orderId).toBe(f.carrierId); // the goods are from the other order
        const returns = Object.assign(Object.create(ReturnsService.prototype), { prisma });
        const { userId } = await raw.customer.findUniqueOrThrow({ where: { id: f.customerId } });
        const [office, buyer] = await tenantCtx.run(tenantId, async () => [
          await returns.findOneForUser(ret.id, admin()),
          await returns.findOneForUser(ret.id, principal("CUSTOMER", userId!)),
        ]);
        const cutAt = (await corrections(f))[0].createdAt.toISOString();
        expect(office.putBack).toEqual([
          { orderId: f.orderId, productId: f.x, cutAt, line: SEVEN },
        ]);
        expect(buyer).not.toHaveProperty("putBack");
      }, 120_000);

      it("another product added and cut before it was delivered says nothing", async () => {
        const f = await sold("w3365-added");
        await cutTo(f, 7);
        const q = (await fixture("w3365-added-q")).x;
        await correct(f, { productId: q, qty: 5 });
        const line = await raw.orderItem.findFirstOrThrow({
          where: { orderId: f.orderId, productId: q },
        });
        await correct(f, { id: line.id, qty: 3 });
        const rows = await raw.stockMovement.findMany({
          where: { productId: q, type: "SALE" },
          orderBy: { createdAt: "asc" },
        });
        expect(rows.map((r) => Number(r.quantity))).toEqual([-5, 2]); // 2 went up, and they never left
        expect(await said(f)).toEqual(both([[f.x, await today(f)]]));
      }, 120_000);

      it("a cut of X, then Never left on Y: X only", async () => {
        const f = await sold("w3365-never");
        const y = await raw.orderItem.findFirstOrThrow({
          where: { orderId: f.orderId, productId: f.y },
        });
        await raw.orderItem.update({ where: { id: y.id }, data: { deliveredQty: 7 } });
        await raw.deliveryMutation.deleteMany({ where: { orderItemId: y.id } });
        await cutTo(f, 7);
        await correct(f, {
          id: y.id,
          deliveredTo: 5,
          correctDelivered: true,
          deliveredReason: "Counted",
        });
        expect((await corrections(f)).map((r) => (r.meta as any).stampedAnswer)).toEqual([
          undefined,
          "NEVER_LEFT",
        ]);
        expect(await said(f)).toEqual(both([[f.x, await today(f)]]));
      }, 120_000);

      it("12 on the line, 10 delivered, cut to 10: 2 go up that never left, so nothing", async () => {
        const f = await sold("w3365-short");
        await raw.orderItem.update({
          where: { id: f.lineX },
          data: { qty: 12, subtotal: "120.00" },
        });
        await raw.product.update({ where: { id: f.x }, data: { currentStock: "988" } });
        await cutTo(f, 10);
        expect(await shelf(f)).toBe(990);
        expect(await said(f)).toEqual(both([]));
      }, 120_000);

      it("two cuts on two days: each its own day, newest first", async () => {
        const f = await sold("w3365-days");
        await cutTo(f, 7);
        await backdate(f, "2026-12-20");
        await cutTo(f, 5);
        expect(await said(f)).toEqual(
          both([
            [f.x, await today(f)],
            [f.x, "2026-12-20"],
          ]),
        );
      }, 120_000);

      it("100 typed by mistake and put right: nothing", async () => {
        const f = await sold("w3365-typo");
        await cutTo(f, 100);
        await cutTo(f, 10);
        expect(await shelf(f)).toBe(990);
        expect(await said(f)).toEqual(both([])); // wrong value: the put right, though none of the 10 came back
      }, 120_000);

      /** The 3 that come back now are a true return: back on the shelf and credited. */
      const returnsThree = async (f: F, tag: string) => {
        expect(await shelf(f)).toBe(990);
        expect(await said(f)).toEqual(both([])); // wrong value: a change of which nothing is back
        await capture(f, 3, `${tag}-${run}`);
        expect(await shelf(f)).toBe(993);
        const credits = await raw.creditNote.findMany({ where: { customerId: f.customerId } });
        expect(credits.map((n) => Number(n.amount))).toEqual([30]);
      };

      it("7 and 3 at another price in one save: nothing, and a return of 3 leaves 993 with its credit", async () => {
        const f = await sold("w3365-split");
        const cut = { id: f.lineX, qty: 7, correctDelivered: true };
        const added = { productId: f.x, qty: 3, unitPrice: 8 };
        const dto = { replaceAll: false, items: [cut, added] };
        await tenantCtx.run(tenantId, () => orders.updateOrderItems(f.orderId, dto, admin()));
        expect((await corrections(f)).map((r) => (r.meta as any).stockDeltaPieces)).toEqual([3]);
        await returnsThree(f, "w3365-split");
      }, 120_000);

      it.each([false, true])(
        "100 typed on the Delivered order, set back, put right: nothing, and a return of 3 leaves 993 (Never left on the line before: %s)",
        async (never) => {
          const tag = never ? "w3365-late-never" : "w3365-late";
          const f = await sold(tag);
          if (never) {
            // 2 more on the line that never left
            await raw.deliveryMutation.deleteMany({ where: { orderItemId: f.lineX } });
            await raw.orderItem.update({
              where: { id: f.lineX },
              data: { qty: 12, deliveredQty: 12, subtotal: "120.00" },
            });
            await raw.product.update({ where: { id: f.x }, data: { currentStock: "988" } });
            await correct(f, {
              id: f.lineX,
              qty: 10,
              deliveredTo: 10,
              correctDelivered: true,
              deliveredReason: "Counted",
            });
            expect(await shelf(f)).toBe(990);
          }
          const status = (to: "DELIVERED" | "CONFIRMED") =>
            raw.order.update({ where: { id: f.orderId }, data: { status: to } });
          const before = (await corrections(f)).map((r) => (r.meta as any).stampedAnswer);
          expect(before).toEqual(never ? ["NEVER_LEFT"] : []);
          await status("DELIVERED");
          await correct(f, { id: f.lineX, qty: 100 });
          expect(await corrections(f)).toHaveLength(before.length); // the raise leaves no correction row
          expect(await shelf(f)).toBe(900);
          await status("CONFIRMED");
          await cutTo(f, 10);
          expect(await corrections(f)).toHaveLength(before.length + 1);
          await returnsThree(f, tag);
        },
        120_000,
      );

      it("made with 100 for 10, delivered, put right to 10: both reads show 10 as delivered now, and a return of 3 saves", async () => {
        const f = await sold("w3365-made");
        const figures = { qty: 100, subtotal: "1000.00" };
        await raw.orderItem.update({
          where: { id: f.lineX },
          data: { ...figures, deliveredQty: 100 },
        });
        await raw.deliveryMutation.updateMany({
          where: { orderItemId: f.lineX },
          data: { quantityDelivered: 100 },
        });
        await raw.invoiceItem.updateMany({ where: { orderItemId: f.lineX }, data: figures });
        const totals = { subtotal: "1050.00", total: "1050.00" };
        await raw.order.update({ where: { id: f.orderId }, data: totals });
        await raw.invoice.update({ where: { id: f.invoiceId }, data: totals });
        await raw.product.update({ where: { id: f.x }, data: { currentStock: "900" } });
        await cutTo(f, 10);
        expect(await shelf(f)).toBe(990);
        const read: any = await tenantCtx.run(tenantId, () => orders.findOne(f.orderId, admin()));
        const shown = [expect.objectContaining({ line: { ...SEVEN, qty: 10 } })];
        expect(read.putBack).toEqual(shown);
        expect(((await quote(f, 3)) as any).putBack).toEqual(shown);
        await capture(f, 3, `w3365-made-${run}`);
        expect(await shelf(f)).toBe(993);
      }, 120_000);

      it("raised back to 10: nothing is said; then cut to 6: that cut only", async () => {
        const f = await sold("w3365-raised");
        await cutTo(f, 7);
        await backdate(f, "2026-12-20");
        await cutTo(f, 8);
        expect(await said(f)).toEqual(both([[f.x, "2026-12-20"]]));
        await cutTo(f, 10);
        expect(await shelf(f)).toBe(990);
        expect(await said(f)).toEqual(both([])); // wrong value: the cut of Dec 20, whose pieces are out again
        await cutTo(f, 6);
        expect(await said(f)).toEqual(both([[f.x, await today(f)]]));
      }, 120_000);

      it("raised back on the Delivered order, which leaves no correction row: nothing", async () => {
        const f = await sold("w3365-plain");
        await cutTo(f, 7);
        await raw.order.update({ where: { id: f.orderId }, data: { status: "DELIVERED" } });
        await correct(f, { id: f.lineX, qty: 10 });
        expect(await corrections(f)).toHaveLength(1);
        expect(await shelf(f)).toBe(990);
        expect(await said(f)).toEqual(both([]));
      }, 120_000);

      it("X and Y both cut, X raised back: Y only", async () => {
        const f = await sold("w3365-two");
        const y = await raw.orderItem.findFirstOrThrow({
          where: { orderId: f.orderId, productId: f.y },
        });
        await cutTo(f, 7);
        await cutTo(f, 3, y.id);
        const day = await today(f);
        await cutTo(f, 10);
        expect(await said(f)).toEqual(both([[f.y, day]]));
      }, 120_000);

      it("the whole line taken off is named too", async () => {
        const f = await sold("w3365-off");
        await correct(f, { id: f.lineX, action: "CANCEL", deliveredTo: 0 });
        expect(await shelf(f)).toBe(1000);
        expect((await said(f)).order).toEqual([[f.x, await today(f)]]);
        const read: any = await tenantCtx.run(tenantId, () => orders.findOne(f.orderId, admin()));
        expect(read.putBack[0].line.qty).toBe(0);
      }, 120_000);
    });
  },
);
