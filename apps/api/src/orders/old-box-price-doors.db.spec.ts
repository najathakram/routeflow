/**
 * W-3965 (money), real Postgres. One box of 24 Acme Soda was sold at 12.60 (list 12.00). The box is then 12, and the prices
 * are answered "for one piece": list 6.00. Each row takes the old line through one door and reads the next box's price: 6.00,
 * unless somebody chose a price after the answer (`pricedAt`). Saves that delete a line and make it again aren't in the copier
 * register, so they have their rows here.
 * Statuses and list prices are set directly; every sale, copy, move and answer goes through its service.
 * SAFETY: throwaway `qa-w3965-<run>-<n>` tenants.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { lastGivenStart } from "@routeflow/pricing";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { STAFF_CAPABILITY_RULES } from "../auth/permissions/staff-capabilities";
import { EntitlementsService } from "../billing/entitlements.service";
import { EncryptionService } from "../common/encryption.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { describeDb } from "../common/testing/db-spec";
import { CustomersService } from "../customers/customers.service";
import { EstimatesService } from "../estimates/estimates.service";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "../invoices/correction/testing/invoice-led-db-harness";
import { followInvoiceLines } from "../invoices/correction/follow-invoice-lines";
import { InvoiceCustomerMove } from "../invoices/invoice-customer-move";
import { InvoicesController } from "../invoices/invoices.controller";
import { SIZES_MARKED_SINCE } from "../invoices/loose-line-pack";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { recordBoxSize } from "../products/price-reading";
import { ProductsService } from "../products/products.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { ChangeRequestsService } from "./change-requests.service";
import { loadCustomerPriceHistory } from "./customer-price-history-query";
import { latestEditRevisionNumber } from "./order-revisions";
import { OrdersController } from "./orders.controller";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const logger = { warn: () => undefined, log: () => undefined, error: () => undefined };

describeDb(
  "W-3965: the price of an old box, copied or moved after the prices were answered",
  () => {
    let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
    let products: ProductsService;
    const tenantIds: string[] = [];

    beforeAll(async () => {
      SIZES_MARKED_SINCE.setTime(0); // never by the clock
      h = await buildInvoiceLedHarness();
      const restrictions = {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
        checkLinesSellable: async () => ({ outcome: "ALLOW", reasons: [] }),
        restrictedProductIdsFor: async () => new Set<string>(),
      };
      h.orders.policies = new PolicyService(h.prisma as never);
      h.orders.sellingRestrictions = restrictions;
      const moduleRef = await Test.createTestingModule({
        providers: [
          ProductsService,
          { provide: PrismaService, useValue: h.prisma },
          { provide: TenantContextService, useValue: h.tenantCtx },
          { provide: FeatureConfigService, useValue: h.orders.featureConfig },
          { provide: EntitlementsService, useValue: { hasFlag: async () => true } },
          { provide: SellingRestrictionsService, useValue: restrictions },
        ],
      })
        .useMocker(() => ({
          // what a product save asks of the modules it doesn't change here: nothing is on, nothing is listed
          get: async () => null,
          getAll: async () => ({}),
          hasAddon: async () => false,
          presignedUrls: async () => [],
          emitProductUpdated: () => undefined,
        }))
        .compile();
      products = moduleRef.get(ProductsService);
    }, 120_000);

    afterAll(async () => {
      const w = { where: { tenantId: { in: tenantIds } } };
      await h.prisma.estimateItem.deleteMany({ where: { estimate: w.where } });
      await h.prisma.estimate.deleteMany(w);
      await h.prisma.numberingSequence.deleteMany(w);
      await h.prisma.customerUnitPrice.deleteMany(w);
      await deleteTestTenants(h.prisma, tenantIds);
      await h.prisma.$disconnect();
    }, 120_000);

    /** Two customers, Acme Water, and Acme Soda in a box of 24 at 12.00. */
    async function shop() {
      const p = h.prisma;
      const slug = assertTestTenant(
        `qa-w3965-${RUN}-${tenantIds.length + 1}`,
        "old-box-price-doors.db.spec.ts",
      );
      const tenantId = (await p.tenant.create({ data: { slug, name: slug } })).id;
      tenantIds.push(tenantId);
      const as = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
      const user = async (tag: string, role: "CUSTOMER" | "TENANT_ADMIN" | "OPERATOR") => {
        const name = `${tag}-${slug}`;
        const { id } = await p.user.create({
          data: { email: `${name}@example.invalid`, username: name, role, tenantId },
        });
        return {
          sub: id,
          username: name,
          role,
          status: "ACTIVE",
          tenantId,
        } as unknown as JwtPayload;
      };
      const admin = await user("admin", "TENANT_ADMIN");
      const customer = async (tag: string) => {
        const { sub } = await user(tag, "CUSTOMER");
        const data = { userId: sub, businessName: `Acme ${tag}`, contactName: "Tester", tenantId };
        return (await p.customer.create({ data })).id;
      };
      const product = async (name: string) => {
        const box = { unit: "bottle", pricePerUnit: 12, unitsPerBox: 24, currentStock: 1000 };
        return (await p.product.create({ data: { tenantId, name, ...box } })).id;
      };
      const [soda, water] = [await product("Acme Soda"), await product("Acme Water")];
      const [buyer, other] = [await customer("Corner"), await customer("Market")];

      const order = (customerId: string, item: Record<string, unknown>): Promise<any> =>
        as(() =>
          h.orders.create({ customerId, items: [{ productId: soda, qty: 1, ...item }] }, admin, {
            skipAutoMerge: true,
          }),
        );
      const save = (dto: object) =>
        as(() =>
          products.update(soda, { packReading: "piece", ...dto } as never, {
            packPrecondition: "internal",
            costVia: "STAFF",
            actorId: admin.sub,
            viewer: admin,
          }),
        );
      const sell = (customerId = buyer, unitPrice = 12.6) => order(customerId, { unitPrice });
      const status = (id: string, to: "CONFIRMED" | "DELIVERED" | "CANCELLED") =>
        p.order.update({ where: { id }, data: { status: to } });
      const requests = Object.assign(Object.create(ChangeRequestsService.prototype), {
        prisma: p,
        ordersService: h.orders,
        notifications: { sendToCustomer: async () => undefined, sendToUser: async () => 1 },
        authGuard: { assertAuthorizedOrThrow: async () => undefined },
        messaging: { notifyEvent: async () => undefined },
        sellingRestrictions: h.orders.sellingRestrictions,
        logger,
      });
      const customers = Object.assign(Object.create(CustomersService.prototype), {
        prisma: p,
        logger,
        commissionEngine: {},
        authority: { can: async () => false },
        storage: {},
      });
      const mover = new InvoiceCustomerMove(
        p,
        { syncInvoiceCommissionSafe: async () => undefined } as never,
        h.orders.sellingRestrictions,
        { can: async () => false } as never,
        { assertAuthorizedOrThrow: async () => undefined } as never,
      );
      const orderDoor: any = Object.assign(Object.create(OrdersController.prototype), {
        ordersService: h.orders,
        prisma: p,
        logger,
      });
      const invoiceDoor: any = Object.assign(Object.create(InvoicesController.prototype), {
        invoicesService: h.invoicesService,
        prisma: p,
      });
      /** `back`: the cut goods came back, as Undo says */
      const invoiceBody = async (invoiceId: string, { back, ...change }: { back?: boolean }) => {
        const l = await p.invoiceItem.findFirstOrThrow({
          where: { invoiceId },
          include: { invoice: true },
        });
        const line = { id: l.id, productId: soda, description: l.description, qty: 1 };
        const { orderId } = l.invoice;
        return {
          expectedUpdatedAt: l.invoice.updatedAt.toISOString(),
          ...(orderId && {
            expectedOrderRevisionNumber: await latestEditRevisionNumber(p, orderId),
          }),
          ...(back && { shippedLines: [{ orderItemId: l.orderItemId, answer: "CAME_BACK" }] }),
          items: [{ ...line, unitPrice: Number(l.unitPrice), ...change }],
        };
      };
      return {
        as,
        buyer,
        other,
        soda,
        admin,
        /** staff the admin gave no right to type a price */
        clerk: async () => {
          const clerk = await user("clerk", "OPERATOR");
          const deniedPermissionGroups = [STAFF_CAPABILITY_RULES.EDIT_LINE_PRICE.group];
          await p.user.update({ where: { id: clerk.sub }, data: { deniedPermissionGroups } });
          return clerk;
        },
        asBuyer: async () => {
          const { userId } = await p.customer.findUniqueOrThrow({ where: { id: buyer } });
          return { sub: userId, role: "CUSTOMER", tenantId, customerId: buyer } as never;
        },
        /** PATCH /orders/:id/items, as the order page sends it */
        patchOrder: async (orderId: string, change: object, who: JwtPayload = admin) => {
          const { id } = await p.orderItem.findFirstOrThrow({ where: { orderId } });
          const items = [{ id, action: "UPDATE", ...change }];
          const dto = { items, ...(who.role === "CUSTOMER" && { namesLines: true }) };
          return as(() => orderDoor.updateOrderItems(orderId, dto, who)) as Promise<any>;
        },
        /** POST /orders/:id/items/total: what that save would store */
        askTotal: async (orderId: string, change: object) => {
          const { id } = await p.orderItem.findFirstOrThrow({ where: { orderId } });
          const dto = { items: [{ id, action: "UPDATE", ...change }] };
          return as(() => orderDoor.updateOrderItemsTotal(orderId, dto, admin)) as Promise<any>;
        },
        /** PATCH /invoices/:id, as the invoice page sends it */
        patchInvoice: async (invoiceId: string, change: object, who: JwtPayload = admin) => {
          const dto = await invoiceBody(invoiceId, change);
          return as(() => invoiceDoor.update(invoiceId, dto, who)) as Promise<any>;
        },
        order,
        sell,
        status,
        /** the product page's save, nobody asked what its prices were for */
        save,
        /** the box size changes and its prices are answered "for one piece" */
        answer: (unitsPerBox: number | null = 12) => save({ unitsPerBox, priceAnswer: "piece" }),
        /** the variants table's two writes of 12, not saved yet when the page, which read 24, answers 12 */
        answerBesideTable: async () => {
          let page: Promise<unknown> = Promise.resolve();
          await p.$transaction(async (tx: any) => {
            await tx.product.update({ where: { id: soda }, data: { unitsPerBox: 12 } });
            const change = { tenantId, productId: soda, from: 24, to: 12 };
            await recordBoxSize(tx, change, { userId: admin.sub } as never);
            page = save({ unitsPerBox: 12, priceAnswer: "piece" });
            await new Promise((done) => setTimeout(done, 400));
          });
          await page;
          const rows = await p.auditLog.findMany({
            where: {
              entityId: soda,
              action: { startsWith: "product." },
              meta: { path: ["to"], gt: 0 },
            },
            orderBy: { createdAt: "asc" },
          });
          const steps = rows.map(({ meta }: any) => [meta.from, meta.to]);
          expect(steps).toEqual([
            [24, 12],
            [12, 24],
            [24, 12],
          ]);
        },
        /** Acme Soda carries 0.10 a bottle from its next sale on */
        levy: async () => {
          const data = { tenantId, name: "Levy", taxType: "EXCISE_PER_UNIT" as const, rate: 0.1 };
          const { id } = await p.trackedCategory.create({ data });
          await p.product.update({ where: { id: soda }, data: { trackedCategoryId: id } });
        },
        /** the credit for one bottle of Acme Soda handed back by the buyer */
        bottleBack: async () => {
          const key = new EncryptionService({ get: () => undefined } as never);
          const quotes = new InlineReturnsQuoteService(p, new SystemConfigService(p, key));
          const items = [{ productId: soda, boxes: 0, pieces: 1 }];
          const dto = { customerId: buyer, items } as never;
          return (await as(() => quotes.quote(dto, admin))).total;
        },
        /** straight to the table, as a change from before the marks */
        unmarked: (data: object) => p.product.update({ where: { id: soda }, data }),
        /** sold one by one at a list price of 3.50, and 24 of them ordered */
        loose: async (unitPrice = 3.4) => {
          await p.product.update({
            where: { id: soda },
            data: { unitsPerBox: null, pricePerUnit: 3.5 },
          });
          return order(buyer, { qty: 24, unitPrice });
        },
        storedBox: async (orderId: string) =>
          (await p.orderItem.findFirstOrThrow({ where: { orderId } })).unitsPerBox,
        setList: (pricePerUnit: number) =>
          p.product.update({ where: { id: soda }, data: { pricePerUnit } }),
        /** one more box is asked for, and it goes to the next delivery */
        nextDelivery: async (orderId: string) => {
          const line = await p.orderItem.findFirstOrThrow({ where: { orderId } });
          const ask = { orderItemId: line.id, newQty: Number(line.qty) + (line.unitsPerBox ?? 1) };
          const { id } = await p.changeRequest.create({
            data: {
              tenantId,
              orderId,
              orderItemId: line.id,
              productId: soda,
              type: "CHANGE_QTY",
              payload: ask,
            },
          });
          await as(() =>
            requests.resolve(orderId, id, { action: "APPROVE_NEXT_DELIVERY" } as never, admin),
          );
          const done = await p.changeRequest.findUniqueOrThrow({ where: { id } });
          const copy = { orderId: done.nextOrderId!, productId: soda };
          return p.orderItem.findFirstOrThrow({ where: copy });
        },
        /** an order with only Acme Water, entered now and touched last, takes the old order in */
        mergeIntoNewer: async (oldId: string, how: "itself" | "hand") => {
          const newer = await order(buyer, { productId: water });
          await p.order.updateMany({ where: { tenantId }, data: { skipAutoMerge: false } });
          // the newest time wins, and two saves can fall in one millisecond: both are set here
          const at = (ms: number) => ({ updatedAt: new Date(Date.now() + ms) });
          await p.order.update({ where: { id: oldId }, data: at(0) });
          await p.order.update({
            where: { id: newer.id },
            data: { notes: "Back door", ...at(60_000) },
          });
          const merged: any = await as(() =>
            how === "itself"
              ? h.orders.mergeAllPendingForCustomer(buyer)
              : h.orders.forceConsolidateCustomer(buyer),
          );
          expect(merged.id).toBe(newer.id);
          expect(await p.order.findUnique({ where: { id: oldId } })).toBeNull();
        },
        joinCustomers: () => as(() => customers.mergeCustomers(other, buyer)),
        bill: async (orderId: string) => {
          await as(() => h.invoicesService.createInvoiceFromOrder(orderId));
          return p.invoice.findFirstOrThrow({ where: { orderId } });
        },
        moveToOther: async (where: { id: string } | { orderId: string }) => {
          const invoice = await p.invoice.findFirstOrThrow({ where });
          const dto = { customerId: other, expectedUpdatedAt: invoice.updatedAt.toISOString() };
          await as(() => mover.move(invoice.id, dto as never, admin));
        },
        invoice: (): Promise<any> => {
          const item = { productId: soda, description: "Acme Soda", qty: 1, unitPrice: 12.6 };
          return as(() => h.invoicesService.create({ customerId: buyer, items: [item] }, admin));
        },
        send: (id: string) => p.invoice.update({ where: { id }, data: { status: "SENT" } }),
        duplicate: (id: string): Promise<any> => as(() => h.invoicesService.duplicate(id, admin)),
        estimate: async (edit?: { unitPrice: number }) => {
          const item = { productId: soda, description: "Acme Soda", qty: 1, unitPrice: 12.6 };
          const service = h.module.get(EstimatesService);
          const made: any = await as(() =>
            service.create({ customerId: buyer, items: [item] } as never, admin),
          );
          return async (): Promise<any> => {
            const { id, items } = await p.estimate.findUniqueOrThrow({
              where: { id: made.id },
              include: { items: true },
            });
            const again = { items: [{ ...item, id: items[0].id, ...edit }] };
            if (edit) await as(() => service.update(id, again as never, admin));
            await p.estimate.update({ where: { id }, data: { status: "ACCEPTED" } });
            return as(() => service.convertToInvoice(id, admin));
          };
        },
        editQty: (line: { id: string; orderId: string }, qty: number) =>
          as(() =>
            h.orders.updateOrderItems(
              line.orderId,
              { items: [{ id: line.id, productId: soda, qty }] },
              admin,
            ),
          ),
        /** the order page's save: the line by its own id, or the whole list written again */
        editOrder: async (orderId: string, change: object, whole?: "whole list") => {
          const { id } = await p.orderItem.findFirstOrThrow({ where: { orderId } });
          const line = whole ? { sourceLineId: id } : { id };
          const items = [{ ...line, productId: soda, qty: 1, ...change }];
          await as(() =>
            h.orders.updateOrderItems(orderId, { items, replaceAll: !!whole } as never, admin),
          );
          const now = await p.orderItem.findFirstOrThrow({ where: { orderId } });
          expect(now.id === id).toBe(!whole);
        },
        /** the customer's own order page: the whole list, each line named */
        buyerEdits: async (orderId: string, qty: number) => {
          const { id } = await p.orderItem.findFirstOrThrow({ where: { orderId } });
          const { userId } = await p.customer.findUniqueOrThrow({ where: { id: buyer } });
          const user = { sub: userId, role: "CUSTOMER", tenantId, customerId: buyer } as never;
          const items = [{ orderItemId: id, productId: soda, qty }];
          await as(() =>
            h.orders.updateOrderItems(orderId, { items, namesLines: true } as never, user, {
              buyerLineIds: true,
            }),
          );
        },
        /** the invoice page's save */
        editInvoice: async (invoiceId: string, change: object) => {
          const l = await p.invoiceItem.findFirstOrThrow({ where: { invoiceId } });
          const line = { id: l.id, productId: soda, description: l.description, qty: 1 };
          const items = [{ ...line, unitPrice: Number(l.unitPrice), ...change }];
          await as(() => h.invoicesService.update(invoiceId, { items } as never, admin));
        },
        adjust: async (invoiceId: string, newUnitPrice: number) => {
          const { id } = await p.invoiceItem.findFirstOrThrow({ where: { invoiceId } });
          const dto = { scope: "SINGLE", items: [{ itemId: id, newUnitPrice }] };
          await as(() => h.invoicesService.applyPriceAdjustment(invoiceId, dto as never));
        },
        /** the order's price differs from its invoice's, and the order takes the invoice's (W-3802) */
        followInvoice: async (orderId: string) => {
          await p.orderItem.updateMany({
            where: { orderId },
            data: { unitPrice: 12.7, subtotal: 12.7, pricedAt: null },
          });
          const held = await p.orderItem.findMany({
            where: { orderId },
            include: { invoiceItems: true },
          });
          await as(() => p.$transaction((tx: any) => followInvoiceLines(tx, orderId, held)));
          const now = await p.orderItem.findFirstOrThrow({ where: { orderId } });
          expect(Number(now.unitPrice)).toBe(12.6);
        },
        /** what one box costs on that customer's next order, no price typed */
        nextBox: async (customerId: string) => Number((await order(customerId, {})).subtotal),
        /** what the order page starts that customer's line with: a discount from the last sale too, which the order alone never books */
        pageStart: async (customerId: string) => {
          const hist = (await as(() => loadCustomerPriceHistory(p.forTenant(), customerId)))[soda];
          const now = await p.product.findUniqueOrThrow({ where: { id: soda } });
          const listPrice = Number(now.pricePerUnit);
          const start = lastGivenStart({
            linePrice: {
              price: listPrice,
              listPrice,
              isSpecial: false,
              priceType: "STANDARD",
              layered: false,
            },
            listPrice,
            hist,
            rowUnitsPerBox: hist?.lastUnitsPerBox,
            productUnitsPerBox: now.unitsPerBox,
          });
          return start?.unitPrice ?? listPrice;
        },
      };
    }
    type Shop = Awaited<ReturnType<typeof shop>>;
    /** Plays the row and says whose next box is read. */
    type Row = [name: string, right: number, play: (s: Shop) => Promise<string>];

    /** The box of 24 is sold and delivered, then answered for a box of 12. */
    const soldThenAnswered = async (s: Shop) => {
      await s.status((await s.sell()).id, "DELIVERED");
      await s.answer();
    };
    /** The same box, still on its way, is answered and then copied to the next delivery. */
    const copiedToNextDelivery = async (s: Shop) => {
      const { id } = await s.sell();
      await s.status(id, "CONFIRMED");
      await s.answer();
      return s.nextDelivery(id);
    };
    const typed = async (s: Shop, customerId: string, price: number) => {
      await s.status((await s.sell(customerId, price)).id, "DELIVERED");
      return customerId;
    };

    const DOORS: Row[] = [
      [
        "not copied at all",
        6,
        async (s) => {
          await soldThenAnswered(s);
          return s.buyer;
        },
      ],
      [
        "moved to the next delivery",
        6,
        async (s) => {
          await copiedToNextDelivery(s);
          return s.buyer;
        },
      ],
      [
        "moved to the next delivery, sold as 1 box and 0 pieces",
        6,
        async (s) => {
          const sold = { qty: 24, boxes: 1, pieces: 0, unitPrice: 12.6 };
          const { id } = await s.order(s.buyer, sold);
          await s.status(id, "CONFIRMED");
          await s.answer();
          await s.nextDelivery(id);
          return s.buyer;
        },
      ],
      ...(["itself", "hand"] as const).map((how): Row => [
        `merged into a newer order, by ${how}`,
        6,
        async (s) => {
          const { id } = await s.sell();
          await s.answer();
          await s.mergeIntoNewer(id, how);
          return s.buyer;
        },
      ]),
      [
        "the order is moved to another customer",
        6,
        async (s) => {
          const { id } = await s.sell();
          await s.status(id, "DELIVERED");
          await s.bill(id);
          await s.answer();
          await s.moveToOther({ orderId: id });
          return s.other;
        },
      ],
      [
        "an invoice without an order is moved to another customer",
        6,
        async (s) => {
          const { id } = await s.invoice();
          await s.answer();
          await s.moveToOther({ id });
          await s.send(id);
          return s.other;
        },
      ],
      [
        "the two customers are joined",
        6,
        async (s) => {
          await soldThenAnswered(s);
          await s.joinCustomers();
          return s.other;
        },
      ],
      [
        "moved to the next delivery, then the two customers are joined",
        6,
        async (s) => {
          await copiedToNextDelivery(s);
          await s.joinCustomers();
          return s.other;
        },
      ],
      [
        "an invoice without an order is duplicated",
        6,
        async (s) => {
          const { id } = await s.invoice();
          await s.send(id);
          await s.answer();
          await s.send((await s.duplicate(id)).id);
          return s.buyer;
        },
      ],
      [
        "an estimate becomes an invoice",
        6,
        async (s) => {
          const convert = await s.estimate();
          await s.answer();
          await s.send((await convert()).id);
          return s.buyer;
        },
      ],
      ...([12.6, 12.7] as const).map((unitPrice): Row => [
        `an estimate is saved again at ${unitPrice} after the answer, then becomes an invoice`,
        unitPrice === 12.6 ? 6 : 12.7,
        async (s) => {
          const convert = await s.estimate({ unitPrice });
          await s.answer();
          await s.send((await convert()).id);
          return s.buyer;
        },
      ]),
      [
        "billed after the answer, then the order follows its invoice",
        6,
        async (s) => {
          const { id } = await s.sell();
          await s.status(id, "DELIVERED");
          await s.answer();
          await s.bill(id);
          await s.followInvoice(id);
          return s.buyer;
        },
      ],
      [
        "the whole list is saved again, nothing typed",
        6,
        async (s) => {
          const { id } = await s.sell();
          await s.answer();
          await s.editOrder(id, { unitPrice: 12.6 }, "whole list");
          return s.buyer;
        },
      ],
      [
        "the customer saves the whole list with another count",
        6,
        async (s) => {
          const { id } = await s.sell();
          await s.answer();
          await s.buyerEdits(id, 2);
          return s.buyer;
        },
      ],
      [
        "moved to the next delivery, and the customer saves that whole list",
        6,
        async (s) => {
          const copy = await copiedToNextDelivery(s);
          await s.buyerEdits(copy.orderId, 3);
          return s.buyer;
        },
      ],
      [
        "an invoice without an order is saved again, nothing typed",
        6,
        async (s) => {
          const { id } = await s.invoice();
          await s.answer();
          await s.editInvoice(id, { qty: 2 });
          await s.send(id);
          return s.buyer;
        },
      ],
      [
        "the list price is put back to 12.00, then a box of 24 and of 12 is answered again",
        12,
        async (s) => {
          await soldThenAnswered(s);
          await s.setList(12);
          await s.answer(24);
          await s.answer(12);
          return s.buyer;
        },
      ],
      [
        "10.50 agreed at an old list price of 10.00, answered for 20, moved to the next delivery",
        10,
        async (s) => {
          await s.setList(10);
          const { id } = await s.sell(s.buyer, 10.5);
          await s.status(id, "CONFIRMED");
          await s.setList(12);
          await s.answer(20);
          await s.nextDelivery(id);
          return s.buyer;
        },
      ],
      [
        "a later order is edited",
        6,
        async (s) => {
          await soldThenAnswered(s);
          const later = await s.order(s.buyer, {});
          const line = await h.prisma.orderItem.findFirstOrThrow({ where: { orderId: later.id } });
          await s.editQty(line, 3);
          return s.buyer;
        },
      ],
    ];

    const TYPED: Row[] = [
      ...([undefined, "whole list"] as const).map((whole): Row => [
        `12.70 typed on the old order${whole ? ", its whole list saved" : ""}`,
        12.7,
        async (s) => {
          const { id } = await s.sell();
          await s.answer();
          await s.editOrder(id, { unitPrice: 12.7 }, whole);
          return s.buyer;
        },
      ]),
      [
        "10.50 agreed at an old list price of 10.00, answered for 20, changed and typed back",
        10.5,
        async (s) => {
          await s.setList(10);
          const { id } = await s.sell(s.buyer, 10.5);
          await s.setList(12);
          await s.answer(20);
          await s.editOrder(id, { unitPrice: 10.6 });
          await s.editOrder(id, { unitPrice: 10.5 });
          return s.buyer;
        },
      ],
      ...([false, true] as const).map((billed): Row => [
        `12.70 typed on an old line of 1 box and 12 pieces${billed ? ", then billed" : ""}: it is the price of 24`,
        6,
        async (s) => {
          const mixed = { qty: 36, boxes: 1, pieces: 12 };
          const { id } = await s.order(s.buyer, { ...mixed, unitPrice: 12.6 });
          await s.answer();
          await s.editOrder(id, { ...mixed, unitPrice: 12.7 });
          const line = await h.prisma.orderItem.findFirstOrThrow({ where: { orderId: id } });
          expect([Number(line.unitPrice), Number(line.subtotal)]).toEqual([12.7, 19.05]);
          if (billed) {
            await s.status(id, "DELIVERED");
            await s.send((await s.bill(id)).id);
          }
          return s.buyer;
        },
      ]),
      [
        "12.60 sold at a box put back to 24, which becomes 12 again without an answer",
        6,
        async (s) => {
          const size = (unitsPerBox: number, pricePerUnit: number) =>
            h.prisma.product.update({ where: { id: s.soda }, data: { unitsPerBox, pricePerUnit } });
          await s.answer();
          await size(24, 12);
          await s.send((await s.invoice()).id);
          await size(12, 6);
          return s.buyer;
        },
      ],
      // The next four give today's amount. Their line stores the old box, so 12.70 is taken for the price of 24 and dropped.
      [
        "12.70 typed on the old plain invoice",
        6,
        async (s) => {
          const { id } = await s.invoice();
          await s.answer();
          await s.editInvoice(id, { unitPrice: 12.7 });
          await s.send(id);
          return s.buyer;
        },
      ],
      [
        "12.70 typed on the old plain invoice, which is then duplicated",
        6,
        async (s) => {
          const { id } = await s.invoice();
          await s.answer();
          await s.editInvoice(id, { unitPrice: 12.7 });
          await s.send((await s.duplicate(id)).id);
          return s.buyer;
        },
      ],
      [
        "12.70 given to the old plain invoice by a price change",
        6,
        async (s) => {
          const { id } = await s.invoice();
          await s.send(id);
          await s.answer();
          await s.adjust(id, 12.7);
          return s.buyer;
        },
      ],
      [
        "12.70 typed on the old order's own invoice",
        6,
        async (s) => {
          const { id } = await s.sell();
          await s.status(id, "DELIVERED");
          const bill = await s.bill(id);
          await s.answer();
          await s.editInvoice(bill.id, { unitPrice: 12.7 });
          return s.buyer;
        },
      ],
      [
        "12.60 typed for the new box",
        12.6,
        async (s) => {
          await soldThenAnswered(s);
          return typed(s, s.buyer, 12.6);
        },
      ],
      [
        "12.60 typed for the new box, its list price put back to 12.00",
        12.6,
        async (s) => {
          await soldThenAnswered(s);
          await s.setList(12);
          return typed(s, s.buyer, 12.6);
        },
      ],
      [
        "the same, for a customer who never bought the old box",
        12.6,
        async (s) => {
          await soldThenAnswered(s);
          await s.setList(12);
          return typed(s, s.other, 12.6);
        },
      ],
      [
        "12.75 typed for the new box, its list price put back to 12.00",
        12.75,
        async (s) => {
          await soldThenAnswered(s);
          await s.setList(12);
          return typed(s, s.buyer, 12.75);
        },
      ],
    ];

    const SIZES: Row[] = [
      [
        "24, 12, 6.30 typed, 6",
        3,
        async (s) => {
          await soldThenAnswered(s);
          await typed(s, s.buyer, 6.3);
          await s.answer(6);
          return s.buyer;
        },
      ],
      [
        "24, 12, next delivery, 6",
        3,
        async (s) => {
          await copiedToNextDelivery(s);
          await s.answer(6);
          return s.buyer;
        },
      ],
      [
        "24, 12, next delivery, 24 again",
        12.6,
        async (s) => {
          await copiedToNextDelivery(s);
          await s.answer(24);
          return s.buyer;
        },
      ],
      [
        "24, 12, 24 again, 12.60 typed again",
        12.6,
        async (s) => {
          await soldThenAnswered(s);
          await s.answer(24);
          return typed(s, s.buyer, 12.6);
        },
      ],
    ];

    const TYPED_ALONE = { priceTyped: true };
    const UNDO = { qty: 1, priceTyped: false, back: true };
    const UNDONE = [{ qty: 2, priceTyped: true }, UNDO] as const;
    const PLAIN_UNDONE = [{ qty: 2 }, { qty: 1, back: true }] as const;
    const billedAfter = async (s: Shop) => {
      const { id } = await s.sell();
      await s.answer();
      await s.status(id, "DELIVERED");
      const bill = await s.bill(id);
      await s.send(bill.id);
      return bill;
    };
    /** W-4009: sold, billed, then answered, so the invoice line stores 24. `open`: a draft of an order still on its way. */
    const billedBefore = async (s: Shop, stage: "open" | "sent", box = 12) => {
      const { id } = await s.sell();
      await s.status(id, stage === "open" ? "CONFIRMED" : "DELIVERED");
      const bill = await s.bill(id);
      if (stage === "sent") await s.send(bill.id);
      await s.answer(box);
      return bill;
    };
    // the invoice page says `priceTyped` only for the stored price typed again, never with another price
    const TYPED_12_70 = { unitPrice: 12.7 };

    const AGAIN: Row[] = [
      // W-4009: on an invoice line of the old box, whatever is typed is the price of 24
      [
        "12.60 typed again on the sent invoice of the old box",
        6,
        async (s) => {
          await s.patchInvoice((await billedBefore(s, "sent")).id, { priceTyped: true });
          return s.buyer;
        },
      ],
      [
        "the same, then a box of 24 again",
        12.6,
        async (s) => {
          await s.patchInvoice((await billedBefore(s, "sent")).id, { priceTyped: true });
          await s.answer(24);
          return s.buyer;
        },
      ],
      ...(["sent", "open"] as const).map((stage): Row => [
        `12.70 typed on the ${stage} invoice of the old box`,
        6,
        async (s) => {
          await s.patchInvoice((await billedBefore(s, stage)).id, TYPED_12_70);
          return s.buyer;
        },
      ]),
      [
        "12.70 typed on the sent invoice of the old box, then 12.60 typed back",
        6,
        async (s) => {
          const { id } = await billedBefore(s, "sent");
          await s.patchInvoice(id, TYPED_12_70);
          await s.patchInvoice(id, { unitPrice: 12.6 });
          return s.buyer;
        },
      ],
      [
        "12.70 typed on the sent invoice of the old box, then a box of 24 again",
        12.7,
        async (s) => {
          await s.patchInvoice((await billedBefore(s, "sent")).id, TYPED_12_70);
          await s.answer(24);
          return s.buyer;
        },
      ],
      ...(["sent", "open"] as const).map((stage): Row => [
        `12.60 typed on the order for today's box, then 12.70 on its ${stage} invoice`,
        6,
        async (s) => {
          const { id, orderId } = await billedBefore(s, stage);
          await s.patchOrder(orderId!, { priceTyped: true });
          await s.patchInvoice(id, TYPED_12_70);
          return s.buyer;
        },
      ]),
      // W-4008, not part of this change: the older draft's box still lands on the order line
      [
        "12.60 typed again on the delivered order, then its older draft is saved with another count",
        6,
        async (s) => {
          const { id } = await s.sell();
          await s.status(id, "DELIVERED");
          const bill = await s.bill(id);
          await s.answer();
          await s.patchOrder(id, { priceTyped: true });
          await s.patchInvoice(bill.id, { qty: 2 });
          return s.buyer;
        },
      ],
      [
        "an order at 12.60 whose invoice says 6.30: typed again with another count, then Undo",
        6.3,
        async (s) => {
          const { id } = await s.sell();
          await s.status(id, "DELIVERED");
          await s.answer();
          const bill = await s.bill(id);
          // no page changes an invoice's price and leaves its order: written straight in
          const data = { unitPrice: 6.3, pricedAt: new Date() };
          await h.prisma.invoiceItem.updateMany({ where: { invoiceId: bill.id }, data });
          for (const change of UNDONE) await s.patchInvoice(bill.id, change); // eslint-disable-line no-await-in-loop
          return s.buyer;
        },
      ],
      ...(
        [
          ["", {}],
          [" with another count", { qty: 2 }],
          [" with a note", { notes: "Back door" }],
        ] as const
      ).map(([beside, more]): Row => [
        `12.60 typed again on the old order${beside}`,
        12.6,
        async (s) => {
          const { id } = await s.sell();
          await s.answer();
          await s.patchOrder(id, { priceTyped: true, ...more });
          return s.buyer;
        },
      ]),
      [
        "12.60 typed again on the old order, which has a sent invoice",
        12.6,
        async (s) => {
          const { id } = await s.sell();
          await s.status(id, "DELIVERED");
          await s.send((await s.bill(id)).id);
          await s.answer();
          await s.patchOrder(id, { priceTyped: true });
          return s.buyer;
        },
      ],
      [
        "10.50 agreed at an old list price of 10.00, answered for 20, typed again",
        10.5,
        async (s) => {
          await s.setList(10);
          const { id } = await s.sell(s.buyer, 10.5);
          await s.setList(12);
          await s.answer(20);
          await s.patchOrder(id, { priceTyped: true });
          return s.buyer;
        },
      ],
      // an invoice line that stores the old box: 12.60 is its price for 24, typed again or not
      [
        "12.60 typed again on the old plain invoice",
        6,
        async (s) => {
          const { id } = await s.invoice();
          await s.send(id);
          await s.answer();
          await s.patchInvoice(id, { priceTyped: true });
          return s.buyer;
        },
      ],
      [
        "12.60 typed again on the old order's own invoice",
        6,
        async (s) => {
          const { id } = await s.sell();
          await s.status(id, "DELIVERED");
          const bill = await s.bill(id);
          await s.answer();
          await s.patchInvoice(bill.id, { priceTyped: true });
          return s.buyer;
        },
      ],
      // the sale is billed after the answer, so its invoice stores today's box: a plain count, the mark, and Undo
      ...(
        [
          ["another count on its sent invoice", 6, [{ qty: 2 }]],
          ["another count, saved once more", 6, [{ qty: 2 }, { qty: 2 }]],
          ["another count, then Undo", 6, PLAIN_UNDONE],
          ["that, saved once more after the Undo", 6, [...PLAIN_UNDONE, { qty: 1 }]],
          ["12.60 typed again with another count", 12.6, [{ qty: 2, priceTyped: true }]],
          ["the same, saved once more", 12.6, [{ qty: 2, priceTyped: true }, { qty: 2 }]],
          ["12.60 typed again with another count, then Undo", 6, UNDONE],
          ["the same, saved once more after the Undo", 6, [...UNDONE, { qty: 1 }]],
          [
            "typed again, with another count, and Undo of only that",
            12.6,
            [TYPED_ALONE, ...UNDONE],
          ],
          ["typed again twice, then Undo of the second", 12.6, [TYPED_ALONE, TYPED_ALONE, UNDO]],
        ] as const
      ).map(([name, right, saves]): Row => [
        `sold at 12.60, billed after the answer, ${name}`,
        right,
        async (s) => {
          const bill = await billedAfter(s);
          for (const change of saves) await s.patchInvoice(bill.id, change); // eslint-disable-line no-await-in-loop
          return s.buyer;
        },
      ]),
      [
        "typed again on the order page, then again with another count on its invoice, then Undo",
        12.6,
        async (s) => {
          const bill = await billedAfter(s);
          await s.patchOrder(bill.orderId!, { priceTyped: true });
          for (const change of UNDONE) await s.patchInvoice(bill.id, change); // eslint-disable-line no-await-in-loop
          return s.buyer;
        },
      ],
      [
        "12.60 typed again on an old plain invoice whose line stores no box",
        12.6,
        async (s) => {
          const { id } = await s.invoice();
          await h.prisma.invoiceItem.updateMany({
            where: { invoiceId: id },
            data: { unitsPerBox: null },
          });
          await s.send(id);
          await s.answer();
          await s.patchInvoice(id, { priceTyped: true });
          return s.buyer;
        },
      ],
      ...([12.6, 12.7] as const).map((unitPrice): Row => [
        `${unitPrice} typed on the old order's invoice, billed after the answer`,
        unitPrice,
        async (s) => {
          const { id } = await s.sell();
          await s.status(id, "DELIVERED");
          await s.answer();
          const bill = await s.bill(id);
          await s.patchInvoice(bill.id, { unitPrice, priceTyped: true });
          return s.buyer;
        },
      ]),
      ...([12.6, 12.7] as const).map((unitPrice): Row => [
        `${unitPrice} typed on the old order, which got its box of 24 from a saved invoice`,
        unitPrice === 12.6 ? 6 : 12.7,
        async (s) => {
          const { id } = await s.sell();
          await s.status(id, "DELIVERED");
          await s.patchInvoice((await s.bill(id)).id, { qty: 2 });
          expect(await s.storedBox(id)).toBe(24);
          await s.answer();
          await s.patchOrder(id, unitPrice === 12.6 ? { priceTyped: true } : { qty: 2, unitPrice });
          return s.buyer;
        },
      ]),
      ...(["clerk", "asBuyer"] as const).map((who): Row => [
        `the same said by ${who === "clerk" ? "staff without the price right" : "the customer"}`,
        6,
        async (s) => {
          const { id } = await s.sell();
          await s.answer();
          const line = await h.prisma.orderItem.findFirstOrThrow({ where: { orderId: id } });
          const own = { id: undefined, action: undefined, orderItemId: line.id, qty: 1 };
          const list = who === "asBuyer" ? { ...own, productId: s.soda } : {};
          await s.patchOrder(id, { priceTyped: true, ...list }, await s[who]());
          return s.buyer;
        },
      ]),
      ...(["a plain invoice", "an order's invoice"] as const).map((kind): Row => [
        `${kind} moves, takes the customer's price, and Undo gives 12.60 back`,
        6,
        async (s) => {
          let id: string;
          if (kind === "a plain invoice") ({ id } = await s.invoice());
          else {
            const order = await s.sell();
            await s.status(order.id, "DELIVERED");
            ({ id } = await s.bill(order.id));
          }
          await s.answer();
          await s.moveToOther({ id });
          await s.patchInvoice(id, { unitPrice: 6 });
          await s.patchInvoice(id, { unitPrice: 12.6 });
          await s.send(id);
          return s.other;
        },
      ]),
    ];

    const oneBox = { qty: 24, boxes: 1, pieces: 0, unitPrice: 12.6 };

    /** W-4007: one sale, two lines at 12.60 (old box) and 12.80. Their ids set by hand: the old line's sorts last or first. */
    const setIds = async (table: "orderItem" | "invoiceItem", where: object, oldLast: boolean) => {
      const model = h.prisma[table] as any;
      const lines = await model.findMany({ where, orderBy: { unitPrice: "asc" } });
      expect(lines.map((l: any) => Number(l.unitPrice))).toEqual([12.6, 12.8]);
      const ids = [`${oldLast ? "z" : "0"}-${randomUUID()}`, `m-${randomUUID()}`];
      for (const [i, id] of ids.entries()) {
        await model.update({ where: { id: lines[i].id }, data: { id } }); // eslint-disable-line no-await-in-loop
      }
      return ids;
    };
    const twoLineOrder = async (s: Shop, oldLast: boolean) => {
      const { id } = await s.sell();
      await s.answer();
      const items = [{ productId: s.soda, qty: 1, unitPrice: 12.8 }];
      await s.as(() => h.orders.updateOrderItems(id, { items } as never, s.admin));
      const [old] = await setIds("orderItem", { orderId: id }, oldLast);
      return { id, old };
    };
    const TWO_LINES: Row[] = [
      [
        "two lines on one order, the old line's id last",
        12.8,
        async (s) => {
          await twoLineOrder(s, true);
          return s.buyer;
        },
      ],
      [
        "the same, its id first, then 12.60 typed again on the old line",
        12.6,
        async (s) => {
          const { id, old } = await twoLineOrder(s, false);
          await s.patchOrder(id, { id: old, priceTyped: true });
          return s.buyer;
        },
      ],
      ...([true, false] as const).map((oldLast): Row => [
        `two lines on a plain invoice, 12.70 typed last on the one that stores 24, its id ${oldLast ? "last" : "first"}`,
        12.8,
        async (s) => {
          await s.answer();
          const line = { productId: s.soda, description: "Acme Soda", qty: 1 };
          const items = [12.6, 12.8].map((unitPrice) => ({ ...line, unitPrice }));
          const data = { customerId: s.buyer, items };
          const { id }: any = await s.as(() => h.invoicesService.create(data, s.admin));
          const [old] = await setIds("invoiceItem", { invoiceId: id }, oldLast);
          await h.prisma.invoiceItem.update({ where: { id: old }, data: { unitsPerBox: 24 } });
          await s.send(id);
          const dto = { scope: "SINGLE", items: [{ itemId: old, newUnitPrice: 12.7 }] };
          await s.as(() => h.invoicesService.applyPriceAdjustment(id, dto as never));
          return s.buyer;
        },
      ]),
    ];
    /** The old order is saved as 2 boxes of today's size: the line stores a box its price was never for. */
    const savedAsTwoBoxes = async (s: Shop, id: string, size = 12) => {
      await s.patchOrder(id, { boxes: 2, pieces: 0 });
      expect(await s.storedBox(id)).toBe(size);
    };
    /** The box was 12 before, and somebody was sold one then. */
    const older = async (s: Shop) => {
      await s.save({ unitsPerBox: 12 });
      await s.order(s.other, { ...oneBox, qty: 12 });
      await s.save({ unitsPerBox: 24 });
    };
    /** The old order, still on its way, is saved as 2 boxes after the answer, and one more box goes to the next delivery. */
    const copiedAsBoxes = async (s: Shop) => {
      const { id } = await s.sell();
      await s.status(id, "CONFIRMED");
      await s.answer();
      await savedAsTwoBoxes(s, id);
      expect((await s.nextDelivery(id)).unitsPerBox).toBe(12);
      return s.buyer;
    };
    const MARKS: Row[] = [
      [
        "a line that stores 24, then 12 with a list price of 6.00, nobody asked",
        6,
        async (s) => {
          await s.order(s.buyer, oneBox);
          await s.save({ unitsPerBox: 12, pricePerUnit: 6 });
          return s.buyer;
        },
      ],
      [
        "the same on a line that stores no box",
        12.6,
        async (s) => {
          await s.sell();
          await s.save({ unitsPerBox: 12, pricePerUnit: 6 });
          return s.buyer;
        },
      ],
      [
        "12 and 24 again, both for one piece, then 12 for a box",
        12.6,
        async (s) => {
          await s.sell();
          await s.answer();
          await s.answer(24);
          await s.save({ unitsPerBox: 12, priceAnswer: "box" });
          return s.buyer;
        },
      ],
      [
        "the variants table sets 12 while the page answers 12 for one piece",
        6,
        async (s) => {
          await s.sell();
          await s.answerBesideTable();
          return s.buyer;
        },
      ],
      [
        "the old order is saved as 2 boxes after the answer",
        6,
        async (s) => {
          const { id } = await s.sell();
          await s.answer();
          await savedAsTwoBoxes(s, id);
          return s.buyer;
        },
      ],
      [
        "billed after the answer, and that invoice is saved with another count",
        6,
        async (s) => {
          const { id } = await s.sell();
          await s.status(id, "DELIVERED");
          await s.answer();
          await s.patchInvoice((await s.bill(id)).id, { qty: 2 });
          expect(await s.storedBox(id)).toBe(12);
          return s.buyer;
        },
      ],
      [
        "the old order is saved as 2 boxes, and an older sale stores 12 too",
        6,
        async (s) => {
          await older(s);
          const { id } = await s.sell();
          await s.answer();
          await savedAsTwoBoxes(s, id);
          return s.buyer;
        },
      ],
      [
        "the same, and one more box goes to the next delivery",
        6,
        async (s) => {
          await older(s);
          return copiedAsBoxes(s);
        },
      ],
      [
        "the old order is saved as 2 boxes, then 24 again",
        12.6,
        async (s) => {
          const { id } = await s.sell();
          await s.answer();
          await savedAsTwoBoxes(s, id);
          await s.answer(24);
          return s.buyer;
        },
      ],
      [
        "saved as 2 boxes, one more to the next delivery, then 24 and 12 again",
        6,
        async (s) => {
          await copiedAsBoxes(s);
          await s.answer(24);
          await s.answer(12);
          return s.buyer;
        },
      ],
      [
        "our customer's own sale at 12 from before the marks, then 24, 12 again and the next delivery",
        12.6,
        async (s) => {
          await s.unmarked({ unitsPerBox: 12 });
          const { id } = await s.order(s.buyer, { ...oneBox, qty: 12 });
          await s.unmarked({ unitsPerBox: 24 });
          await s.status(id, "CONFIRMED");
          await s.answer();
          await s.nextDelivery(id);
          return s.buyer;
        },
      ],
      [
        "saved as 2 boxes after an answer whose row doesn't say when 12 was used: as on master",
        12.6,
        async (s) => {
          const { id } = await s.sell();
          await s.answer();
          await h.prisma.auditLog.updateMany({
            where: { entityId: s.soda, action: "product.prices-per-piece" },
            data: { meta: { from: 24, to: 12, inUse: false } },
          });
          await savedAsTwoBoxes(s, id);
          return s.buyer;
        },
      ],
      [
        "a line that stores 12, made 24 before the marks, then 12 again for one piece",
        12.6,
        async (s) => {
          await s.unmarked({ unitsPerBox: 12 });
          await s.order(s.buyer, { ...oneBox, qty: 12 });
          await s.unmarked({ unitsPerBox: 24 });
          await s.answer();
          return s.buyer;
        },
      ],
      [
        "a line that stores 24, 12.70 typed on it while the box is 12, then 24 again",
        12.7,
        async (s) => {
          const { id } = await s.order(s.buyer, oneBox);
          await s.answer();
          await s.patchOrder(id, { ...oneBox, unitPrice: 12.7 });
          await s.answer(24);
          return s.buyer;
        },
      ],
      [
        "24 loose pieces get a first box of 4, their saved invoice stores it, and 14.40 is typed on the order",
        14.4,
        async (s) => {
          const { id } = await s.loose();
          await s.status(id, "DELIVERED");
          await s.answer(4);
          SIZES_MARKED_SINCE.setTime(Date.now()); // W-3985: a line from before it, the only one whose bill stores the 4
          await s.patchInvoice((await s.bill(id)).id, { qty: 28 });
          SIZES_MARKED_SINCE.setTime(0);
          expect(await s.storedBox(id)).toBe(4);
          await s.patchOrder(id, { qty: 28, unitPrice: 14.4 });
          expect(await s.storedBox(id)).toBeNull();
          return s.buyer;
        },
      ],
      [
        "a box of 24 from a saved invoice, taken away before the marks, a first box of 4, and 14.40 typed",
        14.4,
        async (s) => {
          const { id } = await s.sell();
          await s.status(id, "DELIVERED");
          await s.patchInvoice((await s.bill(id)).id, { qty: 2 });
          expect(await s.storedBox(id)).toBe(24);
          await s.unmarked({ unitsPerBox: null, pricePerUnit: 3.5 });
          await s.answer(4);
          await s.patchOrder(id, { qty: 2, unitPrice: 14.4 });
          expect(await s.storedBox(id)).toBeNull();
          return s.buyer;
        },
      ],
    ];

    /** A price on the loose order of 24 pieces, sold at 3.40 where the list says 3.50. */
    const typeOnLoose = async (s: Shop, id: string, unitPrice: number) => {
      await s.patchOrder(id, { qty: 24, unitPrice, priceTyped: true });
      const line = await h.prisma.orderItem.findFirstOrThrow({ where: { orderId: id } });
      expect([Number(line.unitPrice), line.unitsPerBox]).toEqual([unitPrice, null]);
    };
    const LOOSE: Row[] = [
      ...([3.4, 3.3, 3.6] as const).flatMap((price) =>
        (["piece", "box"] as const).map((priceAnswer): Row => [
          `a first box of 4 for one ${priceAnswer}, then ${price} typed`,
          priceAnswer === "piece" ? 14 : price,
          async (s) => {
            const { id } = await s.loose();
            await s.save({ unitsPerBox: 4, priceAnswer });
            await typeOnLoose(s, id, price);
            return s.buyer;
          },
        ]),
      ),
      [
        "a first box of 4 for one piece, 3.30 typed, no box again, a box of 12 for a box, the line saved as 2",
        3.3,
        async (s) => {
          const { id } = await s.loose();
          await s.answer(4);
          await typeOnLoose(s, id, 3.3);
          await s.answer(null);
          await s.save({ unitsPerBox: 12, priceAnswer: "box" });
          await savedAsTwoBoxes(s, id);
          return s.buyer;
        },
      ],
      // 14.40 and 13.30 are nearer the box's 14.00 than one piece's 3.50: typed for the box
      ...([14.4, 13.3] as const).map((price): Row => [
        `a first box of 4 for one piece, then ${price} typed for the box`,
        price,
        async (s) => {
          const { id } = await s.loose();
          await s.answer(4);
          await typeOnLoose(s, id, price);
          return s.buyer;
        },
      ]),
      [
        "a first box of 4 for one piece, 14.40 typed for the box, then no box again",
        3.5,
        async (s) => {
          const { id } = await s.loose();
          await s.answer(4);
          await typeOnLoose(s, id, 14.4);
          await s.answer(null);
          return s.buyer;
        },
      ],
      [
        "sold at 3.60, a first box of 4 for one piece, 3.60 typed again",
        14,
        async (s) => {
          const { id } = await s.loose(3.6);
          await s.answer(4);
          await typeOnLoose(s, id, 3.6);
          return s.buyer;
        },
      ],
      [
        "a first box of 4 for one piece, a saved invoice stores it, then 3.60 typed",
        14,
        async (s) => {
          const { id } = await s.loose();
          await s.status(id, "DELIVERED");
          await s.answer(4);
          SIZES_MARKED_SINCE.setTime(Date.now()); // W-3985: a line from before it, the only one whose bill stores the 4
          await s.patchInvoice((await s.bill(id)).id, { qty: 28 });
          SIZES_MARKED_SINCE.setTime(0);
          expect(await s.storedBox(id)).toBe(4);
          await s.patchOrder(id, { qty: 28, unitPrice: 3.6 });
          expect(await s.storedBox(id)).toBeNull();
          return s.buyer;
        },
      ],
    ];
    it("a box of 4 is sold, no box, 4 again, 14.40 typed, no box, all for one piece: the order page starts at 3.50", async () => {
      const s = await shop();
      await s.unmarked({ unitsPerBox: 4, pricePerUnit: 14 });
      const { id } = await s.sell(s.buyer, 14.2);
      await s.answer(null);
      await s.answer(4);
      await s.patchOrder(id, { qty: 1, unitPrice: 14.4 });
      await s.answer(null);
      expect(await s.pageStart(s.buyer)).toBe(3.5);
    });
    it.each(LOOSE)(
      "24 loose pieces, %s: the order page starts at %d",
      async (_name, right, play) => {
        const s = await shop();
        expect(await s.pageStart(await play(s))).toBe(right);
      },
    );

    it.each(["sent", "open"] as const)(
      "12.70 typed on the %s invoice of the old box while the box is 48: the order page starts at 24",
      async (stage) => {
        const s = await shop();
        await s.patchInvoice((await billedBefore(s, stage, 48)).id, TYPED_12_70);
        expect(await s.pageStart(s.buyer)).toBe(24);
      },
    );

    describe.each([
      ["two lines of one sale tie", TWO_LINES],
      ["someone types the same price again", AGAIN],
      ["the box a price was for", MARKS],
      ["the old line goes through a door", DOORS],
      ["someone types a price after the answer", TYPED],
      ["the box size changes again", SIZES],
    ])("%s", (_, rows) => {
      it.each(rows)("%s: the next box is %d", async (_name, right, play) => {
        const s = await shop();
        expect(await s.nextBox(await play(s))).toBe(right);
      });
    });

    it.each([
      ["", false, 10.5],
      [", the box answered as 12 between", true, 6],
    ])(
      "a free line added after the paid one%s: the order page does not start at 0.00",
      async (_which, answered, start) => {
        const s = await shop();
        const { id } = await s.sell(s.buyer, 10.5);
        if (answered) await s.answer();
        const items = [{ productId: s.soda, qty: 1, unitPrice: 0 }];
        await s.as(() => h.orders.updateOrderItems(id, { items } as never, s.admin));
        // its id last, so the higher id alone would pick it
        const where = { orderId: id, unitPrice: 0 };
        const data = { id: `z-${randomUUID()}` };
        const moved = await h.prisma.orderItem.updateMany({ where, data });
        expect([moved.count, await s.pageStart(s.buyer)]).toEqual([1, start]);
      },
    );

    describe("2 boxes of 24, billed, keep their size when the price is typed again", () => {
      /** One box, delivered and billed. `saved`: its draft was saved with 2, so the order line holds 2 and a box of 24. */
      const billed = async (s: Shop, saved: boolean) => {
        const { id } = await s.sell();
        await s.status(id, "DELIVERED");
        const bill = await s.bill(id);
        if (saved) {
          await s.patchInvoice(bill.id, { qty: 2 });
          expect(await s.storedBox(id)).toBe(24);
        }
        await s.answer();
        return { id, bill };
      };
      const fee = (s: Shop, orderId: string) => {
        const items = [{ name: "Fee", qty: 1, unitPrice: 5 }];
        const dto = { replaceAll: false, items, ackSentRevert: true };
        return s.as(() => h.orders.updateOrderItems(orderId, dto as never, s.admin));
      };
      const levyOf = async (s: Shop, orderId: string) => {
        const where = { orderId, productId: s.soda };
        return Number((await h.prisma.orderItem.findFirstOrThrow({ where })).categoryTaxAmount);
      };

      it("a fee added to the order leaves the levy at 4.80", async () => {
        const s = await shop();
        await s.levy();
        const { id } = await billed(s, true);
        await s.patchOrder(id, { priceTyped: true });
        await fee(s, id);
        expect(await levyOf(s, id)).toBe(4.8);
      });

      it("the draft voided and billed again, one bottle comes back at 0.53", async () => {
        const s = await shop();
        const { id, bill } = await billed(s, true);
        await s.patchOrder(id, { priceTyped: true });
        await s.as(() => h.invoicesService.voidInvoice(bill.id, s.admin as never));
        await s.as(() => h.invoicesService.createInvoiceFromOrder(id));
        const where = { orderId: id, status: { not: "VOID" as const } };
        await h.prisma.invoice.updateMany({ where, data: { status: "SENT" } });
        await s.status(id, "DELIVERED");
        expect(await s.bottleBack()).toBe(0.53);
      });

      it("the older draft saved with a count of 2 after it, then a fee: the levy is 4.80", async () => {
        const s = await shop();
        await s.levy();
        const { id, bill } = await billed(s, false);
        await s.patchOrder(id, { priceTyped: true });
        await s.patchInvoice(bill.id, { qty: 2 });
        await fee(s, id);
        expect(await levyOf(s, id)).toBe(4.8);
      });
    });

    describe("the same price typed again moves nothing else", () => {
      const figures = async (orderId: string) => {
        const without = ({ id: _i, pricedAt: _p, createdAt: _c, updatedAt: _u, ...rest }: any) => {
          for (const k of Object.keys(rest)) if (/(Id|Number|At|By)$/.test(k)) delete rest[k];
          return rest;
        };
        const order = await h.prisma.order.findUniqueOrThrow({
          where: { id: orderId },
          include: { lineItems: true, invoices: { include: { items: true } } },
        });
        const { lineItems, invoices, ...head } = order as any;
        return JSON.parse(
          JSON.stringify({
            head: without(head),
            lines: lineItems.map(without),
            invoices: invoices.map(({ items, ...inv }: any) => ({
              ...without(inv),
              items: items.map(without),
            })),
          }),
        );
      };
      const sent = async (s: Shop) => {
        const { id } = await s.sell();
        await s.status(id, "DELIVERED");
        const bill = await s.bill(id);
        await s.send(bill.id);
        await s.answer();
        return { id, bill };
      };
      const savedAt = async (orderId: string) =>
        (await h.prisma.orderItem.findFirstOrThrow({ where: { orderId } })).pricedAt?.getTime();

      it("alone on a sent sale: the order and its invoice read the same, the invoice stays sent, and the answer is the order", async () => {
        const s = await shop();
        const { id, bill } = await sent(s);
        const before = await figures(id);
        const answer = await s.patchOrder(id, { priceTyped: true });
        expect(answer.id).toBe(id);
        expect((await s.askTotal(id, { priceTyped: true })).total).toBe(12.6);
        expect(await figures(id)).toEqual(before);
        const now = await h.prisma.invoice.findUniqueOrThrow({ where: { id: bill.id } });
        expect(now.status).toBe("SENT");
        expect(await savedAt(id)).toBeDefined();
      });

      it("beside another change, on the order and on the invoice: as the same save without the flag", async () => {
        const [a, b] = [await shop(), await shop()];
        const both = [await a.sell(), await b.sell()];
        await a.patchOrder(both[0].id, { qty: 3, notes: "Back door", priceTyped: true });
        await b.patchOrder(both[1].id, { qty: 3, notes: "Back door" });
        expect(await figures(both[0].id)).toEqual(await figures(both[1].id));

        const bills = [await a.bill(both[0].id), await b.bill(both[1].id)];
        await a.patchInvoice(bills[0].id, { qty: 2, priceTyped: true });
        await b.patchInvoice(bills[1].id, { qty: 2 });
        expect(await figures(both[0].id)).toEqual(await figures(both[1].id));
      });

      it("a plain save after it writes no new time", async () => {
        const s = await shop();
        const { id } = await s.sell();
        await s.patchOrder(id, { priceTyped: true });
        const at = await savedAt(id);
        await s.patchOrder(id, { qty: 1 });
        expect(at).toBeDefined();
        expect(await savedAt(id)).toBe(at);
      });

      it("a customer who names another customer's order with only the flag is refused as today", async () => {
        const s = await shop();
        const { id } = await s.sell(s.other);
        const who = await s.asBuyer();
        const refusal = (flag: object) =>
          s.patchOrder(id, { action: undefined, ...flag }, who).then(
            () => "saved",
            (e: any) => [e.getStatus(), e.message],
          );
        const today = await refusal({});
        expect(today[0]).toBe(403);
        expect(await refusal({ priceTyped: true })).toEqual(today);
      });
    });
  },
);
