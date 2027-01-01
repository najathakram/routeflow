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
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { EntitlementsService } from "../billing/entitlements.service";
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
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { ProductsService } from "../products/products.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { ChangeRequestsService } from "./change-requests.service";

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
      const user = async (tag: string, role: "CUSTOMER" | "TENANT_ADMIN") => {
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
      return {
        buyer,
        other,
        soda,
        order,
        sell,
        status,
        /** the box size changes and its prices are answered "for one piece" */
        answer: (size = 12) =>
          as(() =>
            products.update(
              soda,
              { packReading: "piece", unitsPerBox: size, priceAnswer: "piece" } as never,
              { packPrecondition: "internal", costVia: "STAFF", actorId: admin.sub, viewer: admin },
            ),
          ),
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
          await p.order.update({ where: { id: newer.id }, data: { notes: "Back door" } });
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

    describe.each([
      ["the old line goes through a door", DOORS],
      ["someone types a price after the answer", TYPED],
      ["the box size changes again", SIZES],
    ])("%s", (_, rows) => {
      it.each(rows)("%s: the next box is %d", async (_name, right, play) => {
        const s = await shop();
        expect(await s.nextBox(await play(s))).toBe(right);
      });
    });
  },
);
