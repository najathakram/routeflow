/**
 * A return, then a new price on its invoice: the credit memo must come out as it does when the price was typed first.
 * Real Postgres, real services: the return is recorded and its memo settled as the invoice page does it, then the price goes
 * through "Adjust prices" (`applyPriceAdjustment`). Acme's sale: 10 Tea at 50.00 and 5 Mugs at 10.00, delivered and sent.
 *
 * Throwaway `qa-priceret-*` businesses only. Run through scripts/local-db-specs.mjs.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { EncryptionService } from "../common/encryption.service";
import { IdempotencyService } from "../common/idempotency.service";
import { fetchAccrualNetSales } from "../common/invoiced-sales";
import { LOCK_UNAVAILABLE_BODY, LockConflictFilter } from "../common/lock-conflict.filter";
import { describeDb } from "../common/testing/db-spec";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { NumberingService } from "../import/numbering.service";
import { OFFICE_MARKED_NOTE } from "../orders/office-evidence-completion";
import { recordRefund } from "../refunds/refund-writer";
import { PolicyService } from "../policy/policy.service";
import { readReceivables } from "../receivables/receivables-reader";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../returns/inline-returns.service";
import { SalesFactsService } from "../sales-facts/sales-facts.service";
import { SystemConfigService } from "../system-config/system-config.service";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "./correction/testing/invoice-led-db-harness";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "./invoice-led";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const cents = (n: unknown) => roundMoney(Number(n));
const DAY = 86_400_000;
const AGED = [
  ["Invoice", "issueDate"],
  ["Invoice", "paidAt"],
  ["InvoicePayment", "paidAt"],
  ["Return", "createdAt"],
  ["Return", "refundedAt"],
  ["CreditNote", "createdAt"],
];

type Sale = {
  /** Which goods are on which invoice: [tea, mugs] each. */
  bills?: Array<[number, number]>;
  rate?: number;
  lineOff?: number;
  /** That discount is also on file in full, as on every sale saved since W-3647. */
  onFile?: boolean;
  orderOff?: number;
  status?: "SENT" | "DRAFT";
  paid?: number;
  /** A check of this amount that has not cleared yet. */
  check?: number;
  /** Tea is a tracked category: its sale has rows in the tax ledger. */
  regulated?: boolean;
  /** An excise of this share of the Tea's amount, on top. */
  levy?: number;
  /** Tea is sold by the box of this many, at the box's price. */
  box?: number;
  /** This many of the 10 Tea were free. */
  free?: number;
  /** The most Acme may owe. */
  limit?: number;
  switchOff?: boolean;
};

describeDb("a new price on an invoice after a return (real Postgres)", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let creditNotes: CreditNotesService;
  let inline: any;
  let policies: PolicyService;
  const tenants: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    const { prisma } = h;
    const gateway = new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : jest.fn()) });
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    const numbering = new NumberingService(prisma);
    const ledger = h.module.get(RegulatedLedgerService);
    creditNotes = Object.assign(Object.create(CreditNotesService.prototype), {
      prisma,
      gateway,
      ledger,
      numbering,
      commissionEngine: {
        syncInvoiceCommissionSafe: async () => undefined,
        syncOrderInvoices: async () => undefined,
        removeInvoiceCommission: async () => undefined,
      },
      logger: new Logger("price-after-return"),
    });
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway,
      ledger,
      creditNotes,
      numbering,
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(prisma, systemConfig),
      idempotency: new IdempotencyService(),
      logger: new Logger("price-after-return"),
    });
    policies = new PolicyService(prisma);
    Object.assign(h.invoicesService, { creditNotes, policies, numbering });
    Object.assign(h.orders, { creditNotes, inlineReturns: inline, systemConfig });
  }, 120_000);

  afterAll(async () => {
    await h?.prisma.customerRefund.deleteMany({ where: { tenantId: { in: tenants } } });
    await h?.prisma.creditNoteApplyBlock.deleteMany({ where: { tenantId: { in: tenants } } });
    await deleteTestTenants(h?.prisma, tenants);
    await h?.prisma.$disconnect();
  }, 120_000);

  /** Acme's sale, as the office leaves it after the delivery. */
  async function sold(o: Sale = {}) {
    const { prisma } = h;
    const slug = assertTestTenant(
      `qa-priceret-${RUN}-${(seq += 1)}`,
      "price-after-return.db.spec.ts",
    );
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `Acme ${slug}` } })).id;
    tenants.push(tenantId);
    const user = async (tag: string, role: "CUSTOMER" | "TENANT_ADMIN") =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role,
            tenantId,
          },
        })
      ).id;
    const rate = o.rate ?? 0;
    await prisma.systemConfig.createMany({
      data: [
        { tenantId, key: "invoices.correctIssued", value: "true" },
        { tenantId, key: "settings.taxRate", value: String(rate * 100) },
      ],
    });
    if (!o.switchOff) {
      h.switchOn.add(tenantId);
      await prisma.tenantFeatureConfig.create({
        data: { tenantId, featureKey: INVOICE_EDIT_MOVES_STOCK_KEY, mode: "on", reason: "test" },
      });
    }
    const customerId = (
      await prisma.customer.create({
        data: {
          userId: await user("c", "CUSTOMER"),
          businessName: "Acme Retail",
          contactName: "Tester",
          creditLimit: o.limit ?? null,
          tenantId,
        },
      })
    ).id;
    if (o.limit) {
      await prisma.policyValue.create({
        data: {
          tenantId,
          key: "credit.limitMode",
          scopeType: "TENANT",
          scopeId: tenantId,
          value: "block",
          reason: "test",
        } as any,
      });
      policies.invalidate(tenantId);
    }
    const admin = {
      sub: await user("a", "TENANT_ADMIN"),
      role: "TENANT_ADMIN",
      tenantId,
    } as JwtPayload;
    const box = o.box ?? 1;
    const asBoxes = o.box
      ? { boxes: 10 / o.box, pieces: 0, unitsPerBox: o.box }
      : { promoFreeUnits: o.free ?? null };
    const goods = [
      {
        name: "Tea",
        qty: 10,
        price: 50 * box,
        sold: 50 * (10 - (o.free ?? 0)),
        off: o.lineOff ?? 0,
      },
      { name: "Mugs", qty: 5, price: 10, sold: 50, off: 0 },
    ];
    const subtotal = goods.reduce((t, g) => t + g.sold - g.off, 0);
    const off = o.orderOff ?? 0;
    const levy = roundMoney((goods[0].sold - goods[0].off) * (o.levy ?? 0));
    const tax = roundMoney((subtotal - off) * rate + levy);
    const order = await prisma.order.create({
      data: {
        customerId,
        status: "DELIVERED",
        subtotal,
        tax,
        discountAmount: off,
        total: subtotal - off + tax,
        tenantId,
      },
    });
    const bills = o.bills ?? [[10, 5]];
    const lines: Array<{ id: string; productId: string }> = [];
    const trackedCategoryId =
      o.regulated || o.levy
        ? (
            await prisma.trackedCategory.create({
              data: {
                name: "Tracked",
                taxType: o.levy ? "PERCENT_OF_SALE" : "NONE",
                rate: o.levy ?? 0,
                tenantId,
              },
            })
          ).id
        : null;
    for (const [i, g] of goods.entries()) {
      const { id: productId } = await prisma.product.create({
        data: {
          name: `${g.name} ${slug}`,
          unit: "ea",
          pricePerUnit: g.price,
          unitsPerBox: i ? null : (o.box ?? null),
          currentStock: 1000,
          trackedCategoryId: i ? null : trackedCategoryId,
          tenantId,
        },
      });
      const line = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId,
          status: "DELIVERED",
          qty: g.qty,
          deliveredQty: g.qty,
          invoicedQty: bills.reduce((n, b) => n + b[i], 0),
          unitPrice: g.price,
          subtotal: g.sold - g.off,
          lineDiscount: o.onFile ? g.off : null,
          ...(i ? {} : asBoxes),
        },
      });
      await prisma.deliveryMutation.create({
        data: {
          tenantId,
          orderId: order.id,
          orderItemId: line.id,
          productId,
          type: "DELIVERED",
          quantityDelivered: g.qty,
          note: OFFICE_MARKED_NOTE,
        },
      });
      lines.push({ id: line.id, productId });
    }
    await h.bookSale(
      tenantId,
      order.id,
      lines.map((l, i) => ({ productId: l.productId, qty: goods[i].qty })),
    );
    const invoices: string[] = [];
    for (const [n, bill] of bills.entries()) {
      const items = goods.flatMap((g, i) =>
        bill[i]
          ? [
              {
                tenantId,
                orderItemId: lines[i].id,
                productId: lines[i].productId,
                description: g.name,
                position: i,
                qty: bill[i],
                unitPrice: g.price,
                discount: n ? 0 : g.off,
                lineDiscount: o.onFile ? (n ? 0 : g.off) : null,
                subtotal: (g.sold * bill[i]) / g.qty - (n ? 0 : g.off),
                taxRate: rate,
                trackedCategoryId: i ? null : trackedCategoryId,
                ...(i ? {} : asBoxes),
                ...(o.levy && !i
                  ? {
                      categoryTaxAmount: levy,
                      categoryTaxType: "PERCENT_OF_SALE" as const,
                      categoryTaxRate: o.levy,
                    }
                  : {}),
              },
            ]
          : [],
      );
      const sub = items.reduce((t, l) => t + l.subtotal, 0);
      const less = n ? 0 : off;
      const taxAmount = roundMoney((sub - less) * rate + levy);
      const inv = await prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          orderId: order.id,
          invoiceNumber: `INV-PR-${RUN}-${seq}-${n}`,
          status: o.status ?? "SENT",
          subtotal: sub,
          discount: less,
          taxAmount,
          total: sub - less + taxAmount,
          items: { create: items },
        },
      });
      invoices.push(inv.id);
      if (trackedCategoryId)
        await h.module.get(RegulatedLedgerService).writeSaleEntries({
          tenantId,
          orderId: order.id,
          invoiceId: inv.id,
          soldAt: new Date(),
          lines: (await prisma.invoiceItem.findMany({ where: { invoiceId: inv.id } })).map((l) => ({
            invoiceItemId: l.id,
            orderItemId: l.orderItemId,
            trackedCategoryId: l.trackedCategoryId,
            qty: Number(l.qty),
            netSales: Number(l.subtotal),
            categoryTax: Number(l.categoryTaxAmount ?? 0),
          })),
          db: prisma,
          lockedPeriod: "REFUSE",
        });
    }
    if (o.check)
      await prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: invoices[0],
          amount: o.check,
          method: "CHECK",
          status: "PENDING",
          checkStatus: "DEPOSITED",
        },
      });
    if (o.paid) {
      await prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: invoices[0],
          amount: o.paid,
          method: "CASH",
          status: "PAID",
        } as any,
      });
      const { total } = await prisma.invoice.findUniqueOrThrow({ where: { id: invoices[0] } });
      const status = o.paid < Number(total) ? "PARTIAL" : "PAID";
      await prisma.invoice.update({ where: { id: invoices[0] }, data: { status } });
    }

    const inTenant = <T>(run: () => Promise<T>): Promise<T> => h.tenantCtx.run(tenantId, run);
    const itemsOf = (invoiceId: string) =>
      prisma.invoiceItem.findMany({ where: { invoiceId }, orderBy: { position: "asc" } });
    /** What each price change answered. */
    const said: any[] = [];

    /** Every price change of this file comes a month or more after what was there: all dates of the last day move back. */
    let changes = 0;
    const recent = (d: Date) => d.getTime() > Date.now() - DAY;
    const age = async () => {
      const back = `${40 - (changes += 1)} days`;
      await prisma.$executeRaw`UPDATE "Invoice" SET "paidAt" = now() WHERE "tenantId" = ${tenantId} AND status = 'PAID' AND "paidAt" IS NULL`;
      for (const [table, column] of AGED)
        await prisma.$executeRawUnsafe(
          `UPDATE "${table}" SET "${column}" = "${column}" - $1::interval WHERE "tenantId" = $2 AND "${column}" > now() - interval '1 day'`,
          back,
          tenantId,
        );
    };
    type Dates = { memo: Date; refunded: Date | null; on: Array<[string, Date]>; since?: Date };
    /** The dates of each return's live memo, and where its credit sits, without dates. */
    const memoDates = async () => {
      const found = new Map<string, Dates & { place: string }>();
      for (const ret of await prisma.return.findMany({ where: { tenantId } })) {
        const memo = await prisma.creditNote.findFirst({
          where: { id: ret.creditNoteId ?? "", status: { not: "VOID" } },
          include: {
            invoicePayments: { where: { status: "PAID" }, orderBy: [{ paidAt: "asc" }] },
          },
        });
        if (!memo) continue;
        const pays = memo.invoicePayments;
        found.set(ret.id, {
          memo: memo.createdAt,
          refunded: ret.refundedAt,
          on: pays.map((p) => [p.invoiceId, p.paidAt]),
          since: cents(memo.amount) === cents(memo.amountUsed) ? pays.at(-1)?.paidAt : undefined,
          place: pays.map((p) => `${p.id} ${cents(p.amount)}`).join(),
        });
      }
      return found;
    };
    const paidDates = async () =>
      (await prisma.invoice.findMany({ where: { tenantId, status: "PAID" } })).map(
        (i) => [i.id, i.paidAt!] as const,
      );
    const firstDates = new Map<string, Dates>();
    const firstPaid = new Map<string, Date>();
    const left = new Map<string, string>();
    /** Returns without a memo at the first price change after them. */
    const worthless = new Set<string>();
    /**
     * Every row's own check: a price change keeps the date of each memo, of each part of it on an invoice and of each paid
     * invoice, also of what was gone in between. A part that was never there before is of today, and so is a PAID with it.
     * A return's first memo counts on the invoice its goods were sold on from its own day, not before that invoice's.
     */
    const priced = async (change: () => Promise<void>) => {
      await age();
      for (const [id, d] of await memoDates()) {
        const was = firstDates.get(id);
        if (!was || left.get(id) !== d.place) firstDates.set(id, d);
        else was.on.push(...d.on.filter(([i]) => !was.on.some(([j]) => i === j)));
      }
      for (const [id, at] of await paidDates()) firstPaid.set(id, at);
      const returns = await prisma.return.findMany({
        where: { tenantId },
        include: { items: true },
      });
      const soldOn = new Map<string, Array<[string, Date]>>();
      for (const { id, createdAt, items } of returns) {
        if (!firstDates.has(id)) worthless.add(id);
        const ids = items.flatMap((i) => i.sourceInvoiceItemId ?? []);
        const from = await prisma.invoice.findMany({
          where: { items: { some: { id: { in: ids } } } },
        });
        const day = (d: Date) => (d > createdAt ? d : createdAt);
        if (worthless.has(id))
          soldOn.set(id, from.map((i) => [i.id, day(i.issueDate)] as const) as any);
      }
      await change();
      const now = await memoDates();
      const issued = new Map(
        (await prisma.invoice.findMany({ where: { tenantId } })).map((i) => [i.id, i.issueDate]),
      );
      // what moves to another invoice: from when a memo used in full was paying, else today
      const moved = (on: string, since?: Date) =>
        since ? new Date(Math.max(Number(since), Number(issued.get(on)))) : new Date();
      const say = (d?: Date | null) => (!d ? "none" : recent(d) ? "today" : d.toISOString());
      const [got, want]: string[][] = [[], []];
      for (const { id, createdAt } of returns) {
        const d = now.get(id);
        left.set(id, d?.place ?? "");
        if (!d) continue;
        const was = firstDates.get(id) ?? {
          memo: createdAt,
          refunded: createdAt,
          on: [],
        };
        // after 0.00 the return takes the memo's own time, some milliseconds before its first one
        if (Math.abs(Number(d.refunded) - Number(was.refunded)) < 1000) d.refunded = was.refunded;
        got.push(`memo ${say(d.memo)}`, `refunded ${say(d.refunded)}`);
        want.push(`memo ${say(was.memo)}`, `refunded ${say(was.refunded)}`);
        for (const [on, at] of d.on) {
          const from = [...was.on, ...(soldOn.get(id) ?? [])];
          const dates = from.filter(([i]) => i === on).map(([, w0]) => say(w0));
          got.push(`credit ${say(at)}`);
          want.push(
            `credit ${dates.includes(say(at)) ? say(at) : (dates[0] ?? say(moved(on, was.since)))}`,
          );
        }
      }
      for (const [id, at] of await paidDates()) {
        got.push(`paid ${say(at)}`);
        const fresh = [...now.values()].some((d) => d.on.some(([on, t]) => on === id && recent(t)));
        want.push(`paid ${say((!fresh && firstPaid.get(id)) || new Date())}`);
      }
      expect(got).toEqual(want);
    };
    const w = {
      said,
      products: lines.map((l) => l.productId),
      tenantId,
      customerId,
      orderId: order.id,
      invoices,
      admin,
      inTenant,
      /** "Record return" on the invoice page. */
      back: (tea: number, mugs = 0, over: object = {}, sale = order.id, more: object[] = []) =>
        inTenant<any>(() =>
          inline.capture(
            {
              customerId,
              orderId: sale,
              preferOrderId: sale,
              items: [
                ...[tea, mugs].flatMap((n, i) =>
                  n ? [{ productId: lines[i].productId, boxes: 0, pieces: n, ...over }] : [],
                ),
                ...more,
              ],
              returnKey: randomUUID(),
            },
            admin,
          ),
        ),
      /** "Adjust prices" on the invoice page, on every invoice that bills the goods. */
      adjust: (tea: number, mugs = 10, on = invoices) =>
        priced(async () => {
          for (const id of on) {
            const items = (await itemsOf(id)).map((l) => ({
              itemId: l.id,
              newUnitPrice: l.productId === lines[0].productId ? tea : mugs,
            }));
            said.push(
              await inTenant(() =>
                h.invoicesService.applyPriceAdjustment(id, { scope: "SINGLE", items }),
              ),
            );
          }
        }),
      /** The same panel, "all of this customer's invoices since". */
      adjustAll: (tea: number, from = 0) =>
        priced(async () => {
          const line = (await itemsOf(invoices[from]))[0];
          said.push(
            await inTenant(() =>
              h.invoicesService.applyPriceAdjustment(invoices[from], {
                scope: "ALL_CUSTOMER_SINCE",
                sinceDate: "2020-01-01",
                items: [{ itemId: line.id, newUnitPrice: tea }],
              }),
            ),
          );
        }),
      /** The statement as of the last day of the month before this one, and each month's net sales. */
      months: async () => {
        const now = new Date();
        const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth()));
        const scope = { tenantId, now, zone: null, tenantContext: null, at: month };
        const { rows } = await readReceivables(prisma as any, scope);
        const net = async (gte: Date, lte: Date) =>
          (await fetchAccrualNetSales(prisma as any, tenantId, { gte, lte })).net;
        return {
          owedThen: cents(rows.reduce((t, r) => t + r.balance, 0)),
          netThen: await net(new Date(0), new Date(month.getTime() - 1)),
          netNow: await net(month, now),
        };
      },
      /** The same sale once more, on its own order and invoice. Gives the new order's id. */
      again: async () => {
        const was = await prisma.order.findUniqueOrThrow({
          where: { id: order.id },
          include: { lineItems: true, deliveryMutations: true },
        });
        const bill = await prisma.invoice.findUniqueOrThrow({
          where: { id: invoices[0] },
          include: { items: true },
        });
        const { lineItems, deliveryMutations, orderNumber: _n, ...head } = was;
        const id = randomUUID();
        await prisma.order.create({ data: { ...head, id } as any });
        const idOf = new Map(lineItems.map((l) => [l.id, randomUUID()]));
        for (const l of lineItems)
          await prisma.orderItem.create({
            data: { ...l, id: idOf.get(l.id)!, orderId: id } as any,
          });
        for (const m of deliveryMutations)
          await prisma.deliveryMutation.create({
            data: {
              ...m,
              id: randomUUID(),
              orderId: id,
              orderItemId: idOf.get(m.orderItemId!),
            } as any,
          });
        const { items, ...top } = bill;
        const invoiceId = randomUUID();
        await prisma.invoice.create({
          data: {
            ...top,
            id: invoiceId,
            orderId: id,
            invoiceNumber: `${top.invoiceNumber}-${id.slice(0, 4)}`,
          } as any,
        });
        for (const it of items)
          await prisma.invoiceItem.create({
            data: {
              ...it,
              id: randomUUID(),
              invoiceId,
              orderItemId: idOf.get(it.orderItemId!),
            } as any,
          });
        return id;
      },
      /** Every memo so far, oldest number first: its state and what it is worth. */
      memos: async () =>
        (
          await prisma.creditNote.findMany({
            where: { tenantId },
            orderBy: { creditNoteNumber: "asc" },
          })
        ).map((m) => `${m.status === "VOID" ? "void" : "live"} ${cents(m.amount)}`),
      /** "Save changes" on the invoice's edit page. */
      saveInvoice: async (tea: number, header: object = {}) => {
        const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: invoices[0] } });
        const items = (await itemsOf(invoices[0])).map((l) => ({
          id: l.id,
          orderItemId: l.orderItemId,
          productId: l.productId,
          description: l.description,
          qty: Number(l.qty),
          unitPrice: l.productId === lines[0].productId ? tea : Number(l.unitPrice),
          discount: Number(l.discount),
          taxRate: Number(l.taxRate),
        }));
        await inTenant(() =>
          h.invoicesService.update(
            invoices[0],
            { items, expectedUpdatedAt: inv.updatedAt.toISOString(), ...header } as any,
            admin,
          ),
        );
      },
      /** The price on the order page, alone or with more in the same save. */
      saveOrder: (tea: number, more: object = {}) =>
        inTenant(() =>
          h.orders.updateOrderItems(
            order.id,
            { replaceAll: false, items: [{ id: lines[0].id, unitPrice: tea }], ...more },
            admin,
          ),
        ),
      /** The memo is taken off its invoice and put on another one of Acme's. */
      moveMemo: async (total = 300) => {
        const memo = await w.memo();
        const other = await prisma.invoice.create({
          data: {
            tenantId,
            customerId,
            invoiceNumber: `INV-PR-${RUN}-${seq}-other`,
            status: "SENT",
            subtotal: total,
            total,
          },
        });
        await inTenant(() => creditNotes.unapplyFromInvoice(memo.id, invoices[0], admin.sub));
        await inTenant(() =>
          creditNotes.applyToInvoice(memo.id, other.id, { via: "STAFF", userId: admin.sub }),
        );
      },
      /** "Undo" on the newest return, or on the oldest. */
      undo: async (createdAt: "desc" | "asc" = "desc") => {
        const ret = await prisma.return.findFirstOrThrow({
          where: { tenantId },
          orderBy: { createdAt },
        });
        await inTenant(() => inline.cancel(ret.id, admin));
      },
      /** A driver's return of 2 Tea, waiting for the office. */
      hold: async (holdReason = "DRIVER_CAP") => {
        const [line] = await itemsOf(invoices[0]);
        const held = await prisma.return.create({
          data: {
            tenantId,
            orderId: order.id,
            customerId,
            kind: "INLINE",
            status: "RECEIVED",
            reason: "DAMAGED",
            holdReason,
            heldAmount: 100,
            creditSubtotal: 100,
            creditTax: 0,
            creditCategoryTax: 0,
            items: {
              create: {
                tenantId,
                productId: lines[0].productId,
                qty: 2,
                sourceOrderId: order.id,
                sourceInvoiceItemId: line.id,
                sourceOrderItemId: lines[0].id,
                unitPrice: 50,
                subtotal: 100,
                taxAmount: 0,
                categoryTax: 0,
                priceSource: "SOURCE_INVOICE",
              },
            },
          },
        });
        return held.id;
      },
      approve: async (amount?: number, reason?: string) => {
        const held = await prisma.return.findFirstOrThrow({ where: { tenantId } });
        await inTenant(() => inline.approve(held.id, admin, { amount, reason }));
      },
      /** What the return's memo leaves in the books. */
      books: async () => {
        const at = { where: { tenantId }, orderBy: { createdAt: "asc" as const } };
        const month = new Date().toISOString().slice(0, 7);
        const ledger = await prisma.regulatedSalesLedger.findMany(at);
        return {
          /** Live rows only. */
          payments: (await prisma.invoicePayment.findMany(at))
            .filter((p) => p.status === "PAID")
            .map((p) => `${p.method} ${cents(p.amount)}`),
          intents: (await prisma.orderCreditNote.findMany(at)).map((i) => cents(i.amount)),
          returns: (await prisma.return.findMany(at)).map((r) =>
            [r.creditSubtotal, r.creditTax, r.refundAmount].map(cents).join(" + "),
          ),
          /** One row per line: where its price came from, the price, the one it replaced. */
          returnLines: (await prisma.returnItem.findMany({ where: { tenantId } })).map((l) =>
            [l.priceSource, cents(l.unitPrice), l.originalPrice && cents(l.originalPrice)].join(
              " ",
            ),
          ),
          audit: (await prisma.auditLog.findMany(at)).map((e) => `${e.entityType} ${e.action}`),
          ledger: ledger.map((l) =>
            [
              l.entryType,
              l.returnId ? "return" : l.creditNoteId ? "memo" : "sale",
              cents(l.qty),
              cents(l.netSales),
              l.periodBucket === month ? "this month" : l.periodBucket,
            ].join(" "),
          ),
          ledgerNet: cents(ledger.reduce((t, l) => t + Number(l.netSales), 0)),
        };
      },
      memo: () =>
        prisma.creditNote.findFirstOrThrow({
          where: { tenantId },
          orderBy: { creditNoteNumber: "desc" },
        }),
      figures: async () => {
        const o2 = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
        const invs = await prisma.invoice.findMany({
          where: { tenantId, orderId: { not: null }, status: { not: "VOID" } },
          include: { payments: { where: { status: "PAID" } } },
        });
        const memos = (
          await prisma.creditNote.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } })
        ).filter((m) => m.status !== "VOID");
        const sum = (rows: number[]) => cents(rows.reduce((t, n) => t + n, 0));
        const owes = sum(
          invs.map((i) => Number(i.total) - sum(i.payments.map((p) => Number(p.amount)))),
        );
        const open = sum(memos.map((m) => Number(m.amount) - Number(m.amountUsed)));
        const tea = await prisma.product.findUniqueOrThrow({ where: { id: lines[0].productId } });
        return {
          order: cents(o2.total),
          invoiced: sum(invs.map((i) => Number(i.total))),
          memo: sum(memos.map((m) => Number(m.amount))),
          owes,
          /** Credit still to spend. */
          open,
          shelf: Number(tea.currentStock),
        };
      },
    };
    return w;
  }
  type W = Awaited<ReturnType<typeof sold>>;

  type Step = (w: W) => Promise<unknown>;

  const run = async (sale: Sale, steps: Step[]) => {
    const w = await sold(sale);
    for (const step of steps) await step(w);
    return { w, got: await w.figures() };
  };
  const back =
    (tea: number): Step =>
    (w) =>
      w.back(tea);
  const noCredit: Step = (w) => w.back(2, 0, { creditUnitPrice: 0, overrideReason: "no credit" });
  const adjust =
    (tea: number, mugs?: number): Step =>
    (w) =>
      w.adjust(tea, mugs);
  const takeOff: Step = async (w) => {
    const memo = await w.memo();
    await w.inTenant(() => creditNotes.unapplyFromInvoice(memo.id, w.invoices[0], w.admin.sub));
  };
  /** What credit memos pay on each invoice of the sale. */
  const creditOn = async (w: W) => {
    const paid = await h.prisma.invoicePayment.findMany({
      where: { tenantId: w.tenantId, method: "CREDIT_NOTE", status: "PAID" },
    });
    return w.invoices.map((id) =>
      cents(paid.filter((p) => p.invoiceId === id).reduce((t, p) => t + Number(p.amount), 0)),
    );
  };
  const payOut: Step = async (w) =>
    recordRefund(h.prisma, {
      tenantId: w.tenantId,
      customerId: w.customerId,
      sourceKind: "CREDIT_NOTE",
      sourceId: (await w.memo()).id,
      amount: 100,
      tender: "CASH",
      reason: "test",
      registerKey: null,
      idempotencyKey: randomUUID(),
      requestedById: w.admin.sub,
      threshold: 1000,
      selfApprove: true,
    });
  const undoReturn: Step = async (w) => {
    const ret = await w.back(2);
    await w.inTenant(() => inline.cancel(ret.id, w.admin));
  };

  const typed =
    (price: number): Step =>
    (w) =>
      w.back(2, 0, { creditUnitPrice: price, overrideReason: "damaged" });
  const both: Step = (w) => w.back(2, 1);

  const PART: Sale = { bills: [[10, 0]] };
  // prettier-ignore
  const SPLIT: Sale = { bills: [[6, 5], [4, 0]] };
  const TAX = 0.0825;
  const LEVY: Sale = { levy: 0.1 };
  const ON_FILE: Sale = { lineOff: 120, onFile: true };
  const all =
    (tea: number, from?: number): Step =>
    (w) =>
      w.adjustAll(tea, from);
  const steps =
    (...list: Step[]): Step =>
    async (w) => {
      for (const step of list) await step(w);
    };

  /** Name, the sale, the return(s), the new price, then what both orders of steps must give: the memo, what Acme owes. */
  // prettier-ignore
  const SAME_EITHER_WAY: Array<[string, Sale, Step[], Step, number, number]> = [
    ["45.00, whole bill", {}, [back(2)], adjust(45), 90, 410],
    ["55.00, whole bill", {}, [back(2)], adjust(55), 110, 490],
    ["45.00, part bill", PART, [back(2)], adjust(45), 90, 360],
    ["55.00, part bill", PART, [back(2)], adjust(55), 110, 440],
    ["45.00, Tea on two invoices", SPLIT, [back(2)], adjust(45), 90, 410],
    ["55.00, Tea on two invoices", SPLIT, [back(2)], adjust(55), 110, 490],
    ["45.00, all 10 back", {}, [back(10)], adjust(45), 450, 50],
    ["55.00, all 10 back", {}, [back(10)], adjust(55), 550, 50],
    ["45.00, two returns", {}, [back(2), back(3)], adjust(45), 225, 275],
    ["55.00, two returns", {}, [back(2), back(3)], adjust(55), 275, 325],
    ["45.00, line discount 20", { lineOff: 20 }, [back(2)], adjust(45), 86, 394],
    ["55.00, line discount 20", { lineOff: 20 }, [back(2)], adjust(55), 106, 474],
    ["45.00, line discount 20 on file", { ...ON_FILE, lineOff: 20 }, [back(2)], adjust(45), 86, 394],
    ["10.00, less than the line discount of 120", ON_FILE, [back(2)], adjust(10), 0, 50],
    ["10.00, then 50.00 again, line discount 120", ON_FILE, [back(2)], steps(adjust(10), adjust(50)), 76, 354],
    ["45.00, order discount 20", { orderOff: 20 }, [back(2)], adjust(45), 86.4, 393.6],
    ["55.00, order discount 20", { orderOff: 20 }, [back(2)], adjust(55), 106.33, 473.67],
    ["45.00, tax 8.25", { rate: TAX }, [back(2)], adjust(45), 97.43, 443.82],
    ["55.00, tax 8.25", { rate: TAX }, [back(2)], adjust(55), 119.08, 530.42],
    ["45.00, 200.00 already paid", { paid: 200 }, [back(2)], adjust(45), 90, 210],
    ["55.00, 200.00 already paid", { paid: 200 }, [back(2)], adjust(55), 110, 290],
    ["45.00, Tea and a Mug in one return", {}, [both], adjust(45), 100, 400],
    ["55.00, Tea and a Mug in one return", {}, [both], adjust(55), 120, 480],
    ["45.00, Tea and a Mug in one return, tax 8.25", { rate: TAX }, [both], adjust(45), 108.25, 433],
    ["55.00, Tea and a Mug in one return, tax 8.25", { rate: TAX }, [both], adjust(55), 129.9, 519.6],
    // The memo only fills what the check leaves open; the rest of it is still to spend.
    ["45.00, a 500.00 check not cleared", { check: 500 }, [back(2)], adjust(45), 90, 500],
    ["55.00, a 500.00 check not cleared", { check: 500 }, [back(2)], adjust(55), 110, 500],
    ["45.00, then 50.00 again, a 500.00 check not cleared", { check: 500 }, [back(2)], steps(adjust(45), adjust(50)), 100, 500],
    ["45.00, draft invoice", { status: "DRAFT" }, [back(2)], adjust(45), 90, 410],
    ["45.00, stock switch off", { switchOff: true }, [back(2)], adjust(45), 90, 410],
    ["45.00 and Mugs 8.00, only Tea back", {}, [back(2)], adjust(45, 8), 90, 400],
    ["45.00, every invoice since", {}, [back(2)], all(45), 90, 410],
    ["45.00, every invoice since, one return from two invoices", SPLIT, [back(6)], all(45), 270, 230],
    ["55.00, every invoice since, one return from two invoices", SPLIT, [back(6)], all(55), 330, 270],
    ["45.00, one return from two invoices", SPLIT, [back(6)], adjust(45), 270, 230],
    ["45.00 saved twice", {}, [back(2)], steps(adjust(45), adjust(45)), 90, 410],
    ["45.00, then 40.00", {}, [back(2)], steps(adjust(45), adjust(40)), 80, 370],
    ["45.00, memo taken off the invoice", {}, [back(2), takeOff], adjust(45), 90, 500],
    ["40.00, then 50.00 again, memo taken off the invoice", {}, [back(2), takeOff], steps(adjust(40), adjust(50)), 100, 550],
    ["45.00, 2 of the 10 free", { free: 2 }, [back(2)], adjust(45), 72, 338],
    ["55.00, 2 of the 10 free", { free: 2 }, [back(2)], adjust(55), 88, 402],
    ["225.00 a box of 5", { box: 5 }, [back(2)], adjust(225), 90, 410],
    ["275.00 a box of 5", { box: 5 }, [back(2)], adjust(275), 110, 490],
    ["45.00, a levy of 10 %", LEVY, [back(2)], adjust(45), 99, 446],
    ["55.00, a levy of 10 %", LEVY, [back(2)], adjust(55), 121, 534],
    ["0.00", {}, [back(2)], adjust(0), 0, 50],
    // Right on master already, and must stay so.
    ["45.00, then 50.00 again", {}, [back(2)], steps(adjust(45), adjust(50)), 100, 450],
    ["0.00, then 50.00 again", {}, [back(2)], steps(adjust(0), adjust(50)), 100, 450],
    ["45.00, a return without a credit memo", {}, [noCredit], adjust(45), 0, 500],
    // A credit price typed by a person is never overwritten.
    ["45.00, credit typed at 40.00", {}, [typed(40)], adjust(45), 80, 420],
    ["55.00, credit typed at 40.00", {}, [typed(40)], adjust(55), 80, 520],
    ["45.00, credit typed at 40.00, tax 8.25", { rate: TAX }, [typed(40)], adjust(45), 86.6, 454.65],
    ["55.00, credit typed at 48.00", {}, [typed(48)], adjust(55), 96, 504],
  ];

  it.each(SAME_EITHER_WAY)("%s", async (_name, sale, returns, price, memo, owes) => {
    const first = (await run(sale, [price, ...returns])).got;
    expect(first).toMatchObject({ memo, owes });
    expect((await run(sale, [...returns, price])).got).toEqual(first);
  });

  /** The two other roads to a new price: as on master until part 2 of W-3907. */
  // prettier-ignore
  const LATER: Array<[string, Sale, Step, number]> = [
    ["Save changes on the sent invoice", {}, (w) => w.saveInvoice(55), 500],
    ["Save changes on a draft", { status: "DRAFT" }, (w) => w.saveInvoice(55), 500],
    ["the order page", {}, (w) => w.saveOrder(55), 500],
    ["the order page, 500.00 already paid", { paid: 500 }, (w) => w.saveOrder(55), 0],
    ["Save changes, 500.00 already paid", { paid: 500 }, (w) => w.saveInvoice(55), 0],
  ];

  it.each(LATER)("55.00, %s: saved, the memo unchanged", async (_name, sale, price, owes) => {
    const { got } = await run(sale, [back(2), price]);
    expect(got).toMatchObject({ invoiced: 600, memo: 100, owes });
  });

  /** A memo that is spent elsewhere, paid out or void stays as it is. */
  // prettier-ignore
  const HELD: Array<[string, Step[], string, number, number]> = [
    ["paid out in cash", [back(2), takeOff, payOut], "APPLIED", 100, 100],
    ["void, its return undone", [undoReturn], "VOID", 100, 0],
  ];

  it.each(HELD)("45.00, memo %s: unchanged", async (_name, steps, status, amount, used) => {
    const { w, got } = await run({}, [...steps, adjust(45)]);
    const memo = await w.memo();
    expect([memo.status, cents(memo.amount), cents(memo.amountUsed)]).toEqual([
      status,
      amount,
      used,
    ]);
    expect(got).toMatchObject({ invoiced: 500, owes: 500 });
  });

  /** The memo moved to another invoice of Acme's, 300.00: master's answer in both orders. Its own row, later. */
  // prettier-ignore
  const MOVED: Array<[string, Step[], number, number, number]> = [
    ["45.00, price first", [adjust(45), back(2), (w) => w.moveMemo()], 90, 500, 210],
    ["45.00, return first", [back(2), (w) => w.moveMemo(), adjust(45)], 100, 500, 200],
    ["55.00, price first", [adjust(55), back(2), (w) => w.moveMemo()], 110, 600, 190],
    ["55.00, return first", [back(2), (w) => w.moveMemo(), adjust(55)], 100, 600, 200],
  ];

  it.each(MOVED)("memo on another invoice, %s", async (_name, steps, memo, owes, otherOwes) => {
    const { w, got } = await run({}, steps);
    expect(got).toMatchObject({ memo, owes, open: 0 });
    const pays = await h.prisma.invoicePayment.findMany({
      where: { tenantId: w.tenantId, status: "PAID", invoiceId: { notIn: w.invoices } },
    });
    expect(300 - pays.reduce((t, p) => t + Number(p.amount), 0)).toBe(otherOwes);
  });

  /** Typed by a person, and the stored fact that tells: the line's MANUAL price, or an approval under the lines' worth. */
  it("typed amounts: what the return stores, and the memo after 45.00", async () => {
    const line = await run({}, [typed(48), adjust(45)]);
    expect(line.got).toMatchObject({ memo: 96, owes: 404 });
    expect((await line.w.books()).returnLines).toEqual(["MANUAL 48 50"]);

    // Typed, but the same as the sale's own price: stored as worked out.
    const same = await run({}, [typed(50)]);
    expect((await same.w.books()).returnLines).toEqual(["SOURCE_INVOICE 50 "]);

    const held = await run({}, [(w) => w.hold(), (w) => w.approve(70), adjust(45)]);
    expect(held.got).toMatchObject({ memo: 70, owes: 430 });
    const books = await held.w.books();
    expect(books.returnLines).toEqual(["SOURCE_INVOICE 50 "]);
    expect(books.returns).toEqual(["70 + 0 + 70"]);
  });

  const BOOKS: Sale = { regulated: true, rate: TAX };

  it("the books of a return's memo", async () => {
    expect(await (await run(BOOKS, [back(2)])).w.books()).toEqual({
      payments: ["CREDIT_NOTE 108.25"],
      intents: [108.25],
      returns: ["100 + 8.25 + 108.25"],
      returnLines: ["SOURCE_INVOICE 50 "],
      audit: ["CreditNote credit-note.created", "CreditNote credit-note.applied"],
      ledger: ["SALE sale 10 500 this month", "REVERSAL return -2 -100 this month"],
      ledgerNet: 400,
    });
  });

  // prettier-ignore
  const LEDGER: Array<[number, number, string]> = [
    [45, 360, "REVERSAL sale 0 -40 this month"],
    [55, 440, "SALE sale 0 40 this month"],
  ];

  it.each(LEDGER)("%d.00: the tax ledger is right on master already", async (price, net, row) => {
    const after = await (await run(BOOKS, [back(2), adjust(price)])).w.books();
    // The memo's own swap adds nothing here.
    expect(after.ledger).toEqual([
      "SALE sale 10 500 this month",
      "REVERSAL return -2 -100 this month",
      row,
    ]);
    expect(after.ledgerNet).toBe(net);
    expect((await (await run(BOOKS, [adjust(price), back(2)])).w.books()).ledgerNet).toBe(net);
  });

  it.each([45, 55])(
    "%d.00, then the return undone: the tax ledger holds the sale",
    async (price) => {
      const undo: Step = (w) => w.undo();
      const net = async (steps: Step[]) => (await (await run(BOOKS, steps)).w.books()).ledgerNet;
      expect(await net([adjust(price), back(2), undo])).toBe(price * 10);
      expect(await net([back(2), adjust(price), undo])).toBe(price * 10);
    },
  );

  it.each([45, 55])("%d.00: payment, order and return rows, either way", async (price) => {
    const live = async (steps: Step[]) => {
      const { payments, intents, returns } = await (await run(BOOKS, steps)).w.books();
      return { payments, intents, returns };
    };
    expect(await live([back(2), adjust(price)])).toEqual(await live([adjust(price), back(2)]));
  });

  const undo: Step = (w) => w.undo();

  /** Undone: the ledger holds the sale at its last price. The last number: the rows it took. */
  // prettier-ignore
  const UNDONE: Array<[string, Sale, Step[], number, number]> = [
    ["45.00, 55.00 and 50.00 again", BOOKS, [back(2), adjust(45), adjust(55), adjust(50), undo], 500, 6],
    ["45.00, then 55.00", BOOKS, [back(2), adjust(45), adjust(55), undo], 550, 6],
    ["price never changed", BOOKS, [back(2), undo], 500, 3],
    ["price changed before the return", BOOKS, [adjust(45), back(2), undo], 450, 4],
    ["not a regulated product", {}, [back(2), adjust(45), undo], 0, 0],
  ];

  it.each(UNDONE)("undone after %s: the tax ledger", async (_name, sale, list, net, rows) => {
    const books = await (await run(sale, list)).w.books();
    expect([books.ledgerNet, books.ledger.length]).toEqual([net, rows]);
  });

  /** The new memo goes with its return, one of another return stays. Invoice, live memo, owes, the tax ledger. */
  // prettier-ignore
  const SWAPPED: Array<[string, Step[], number[], string[]]> = [
    ["45.00", [back(2), adjust(45), undo], [500, 0, 500, 450], ["void 100", "void 90"]],
    ["55.00", [back(2), adjust(55), undo], [600, 0, 600, 550], ["void 100", "void 110"]],
    ["45.00, two returns, the 3 Tea undone", [back(2), back(3), adjust(45), undo], [500, 90, 410, 360], ["void 100", "void 150", "live 90", "void 135"]],
    ["55.00, two returns, the 3 Tea undone", [back(2), back(3), adjust(55), undo], [600, 110, 490, 440], ["void 100", "void 150", "live 110", "void 165"]],
  ];

  it.each(SWAPPED)("the memo replaced at %s, then undone", async (_name, list, want, memos) => {
    const { w, got } = await run({ regulated: true }, list);
    expect([got.invoiced, got.memo, got.owes, (await w.books()).ledgerNet]).toEqual(want);
    expect([got.open, await w.memos()]).toEqual([0, memos]);
  });

  it("a fault after the undo: the return, its memo and the tax ledger are as before", async () => {
    const { w, got } = await run(BOOKS, [back(2), adjust(45)]);
    const books = await w.books();
    const sync = jest
      .spyOn(h.module.get(RegulatedLedgerService), "correctSaleForPriceChange")
      .mockRejectedValueOnce(new Error("the power went"));
    await expect(w.undo()).rejects.toThrow("the power went");
    sync.mockRestore();
    expect(await w.figures()).toEqual(got);
    expect(await w.books()).toEqual(books);
  });

  it("45.00, then the return undone: the memo is void, the goods are off the shelf again", async () => {
    const { w, got } = await run({}, [back(2), adjust(45), undo]);
    expect(got).toMatchObject({ memo: 0, owes: 500, open: 0, shelf: 1000 - 10 });
    expect(await w.memos()).toEqual(["void 100", "void 90"]);
  });

  // prettier-ignore
  const SWAPS: Array<[string, Sale, Step[], string[]]> = [
    ["45.00 saved twice", {}, [back(2), adjust(45), adjust(45)], ["void 100", "live 90"]],
    ["45.00, then 50.00 again", {}, [back(2), adjust(45), adjust(50)], ["void 100", "void 90", "live 100"]],
    ["two returns", {}, [back(2), back(3), adjust(45)], ["void 100", "void 150", "live 90", "live 135"]],
    ["the price of the goods that stayed", {}, [back(2), adjust(50, 8)], ["live 100"]],
    ["a third Tea back at 45.00", {}, [back(2), adjust(45), back(1)], ["void 100", "live 90", "live 45"]],
  ];

  it.each(SWAPS)("the memos after %s", async (_name, sale, list, memos) => {
    expect(await (await run(sale, list)).w.memos()).toEqual(memos);
  });

  it("400.00 cash paid, then 45.00, then 40.00: no refusal, what is left is credit", async () => {
    const { w, got } = await run({ paid: 400 }, [back(2), adjust(45)]);
    expect(got).toMatchObject({ memo: 90, owes: 10, open: 0 });
    await w.adjust(40);
    expect(await w.figures()).toMatchObject({ memo: 80, owes: 0, open: 30 });
  });

  /** Since W-3647 a paid invoice whose lines hold a discount takes a new price. */
  it("line discount 120, paid in full by 354.00 cash and the memo, then 45.00", async () => {
    const { w, got } = await run({ ...ON_FILE, paid: 354 }, [back(2)]);
    expect(got).toMatchObject({ invoiced: 430, memo: 76, owes: 0, open: 0 });
    await w.adjust(45);
    expect(await w.figures()).toMatchObject({ invoiced: 380, memo: 66, owes: 0, open: 40 });
    expect(await w.memos()).toEqual(["void 76", "live 66"]);
  });

  /** At the first price the cash covers the invoice, so the memo sits nowhere: what is paid over waits on it. */
  // prettier-ignore
  const ROOM_AGAIN: Array<[string, number, Step[], object, string[]]> = [
    ["40.00", 354, [adjust(40)], { invoiced: 330, memo: 56, owes: -24, open: 56 }, ["void 76", "live 56"]],
    ["40.00, then 50.00", 354, [adjust(40), adjust(50)], { invoiced: 430, memo: 76, owes: 0, open: 0 }, ["void 76", "void 56", "live 76"]],
    ["40.00, then 45.00", 354, [adjust(40), adjust(45)], { invoiced: 380, memo: 66, owes: 0, open: 40 }, ["void 76", "void 56", "live 66"]],
    ["40.00, then 55.00", 354, [adjust(40), adjust(55)], { invoiced: 480, memo: 86, owes: 40, open: 0 }, ["void 76", "void 56", "live 86"]],
    ["55.00, 430.00 cash before the return", 430, [adjust(55)], { invoiced: 480, memo: 86, owes: 0, open: 36 }, ["void 76", "live 86"]],
    ["35.00, every invoice since", 354, [all(35)], { invoiced: 280, memo: 46, owes: -74, open: 46 }, ["void 76", "live 46"]],
  ];

  it.each(ROOM_AGAIN)(
    "line discount 120, paid in cash, then %s",
    async (_n, paid, list, want, memos) => {
      const { w, got } = await run({ ...ON_FILE, paid }, [back(2), ...list]);
      expect({ ...got, memos: await w.memos() }).toMatchObject({ ...want, memos });
    },
  );

  const first =
    (tea: number): Step =>
    (w) =>
      w.adjust(tea, 10, [w.invoices[0]]);
  const second =
    (tea: number): Step =>
    (w) =>
      w.adjust(tea, 10, [w.invoices[1]]);
  const offSecond: Step = async (w) => {
    const memo = await w.memo();
    await w.inTenant(() => creditNotes.unapplyFromInvoice(memo.id, w.invoices[1], w.admin.sub));
  };
  const toSecond: Step = async (w) => {
    await takeOff(w);
    const memo = await w.memo();
    const by = { via: "STAFF" as const, userId: w.admin.sub };
    await w.inTenant(() => creditNotes.applyToInvoice(memo.id, w.invoices[1], by));
  };

  /** One return from two invoices, line discount 120 on the first: cash paid on the first, the steps, then the memo, what Acme owes, credit left, and the credit on each invoice. */
  // prettier-ignore
  const TWO_BILLS: Array<[string, number, Step[], number[], number[]]> = [
    ["the first at 35.00, then 50.00", 160, [back(6), first(35), first(50)], [260, 10, 0], [70, 190]],
    ["the first at 35.00, then 45.00: the second keeps its part", 170, [back(6), first(35), first(45)], [250, 0, 20], [30, 200]],
    ["the first paid in full, then 55.00", 230, [back(6), first(55)], [270, 0, 40], [30, 200]],
    ["staff took the memo off the first, then 35.00 and 50.00", 170, [back(6), takeOff, first(35), first(50)], [260, 60, 60], [0, 200]],
    ["staff took the memo off the second, then the first at 35.00 and 50.00", 160, [back(6), offSecond, first(35), first(50)], [260, 200, 190], [70, 0]],
    ["staff took the memo off both, then the first at 35.00 and 50.00", 160, [back(6), takeOff, offSecond, first(35), first(50)], [260, 270, 260], [0, 0]],
    ["staff took the memo off the first, then the second at 35.00 and 50.00", 160, [back(3), takeOff, second(35), second(50)], [150, 190, 70], [0, 80]],
    ["staff put the memo on the second only, then 45.00 and 50.00", 0, [back(6), toSecond, first(45), first(50)], [260, 230, 60], [0, 200]],
    ["every invoice since, 35.00 and then 50.00", 100, [back(2), all(35), all(50)], [100, 230, 0], [40, 60]],
    // At 35.00 the memo pays the second in full, and the next change goes on it all the same.
    ["every invoice since, 35.00 and then 50.00, the second paid", 160, [back(6), all(35), all(50)], [260, 10, 0], [70, 190]],
  ];

  it.each(TWO_BILLS)("two invoices: %s", async (_n, paid, list, want, parts) => {
    const { w, got } = await run({ ...SPLIT, ...ON_FILE, paid }, list);
    expect([[got.memo, got.owes, got.open], await creditOn(w)]).toEqual([want, parts]);
  });

  /** Staff choose the amounts: off everywhere, then these, invoice by invoice. */
  const splitBy =
    (...parts: number[]): Step =>
    async (w) => {
      const { id } = await w.memo();
      const by = { via: "STAFF" as const, userId: w.admin.sub };
      for (const [i, on] of (await creditOn(w)).entries())
        if (on > 0)
          await w.inTenant(() => creditNotes.unapplyFromInvoice(id, w.invoices[i], w.admin.sub));
      for (const [i, part] of parts.entries())
        if (part > 0)
          await w.inTenant(() => creditNotes.applyToInvoice(id, w.invoices[i], by, part));
    };
  /** Ticked on the order for a part of the memo. */
  const ticked =
    (amount: number): Step =>
    async (w) => {
      await takeOff(w);
      const picks = [{ creditNoteId: (await w.memo()).id, amount }];
      await w.inTenant(() =>
        h.prisma.tenantTransaction(async (tx: any) => {
          await creditNotes.syncOrderCreditSelections(tx, w.orderId, w.customerId, picks);
          await creditNotes.settleOrderCreditsInTx(
            tx,
            w.orderId,
            { via: "SYSTEM", userId: null },
            w.tenantId,
          );
        }),
      );
    };

  /** The steps, the credit on each invoice, and the credit left. At 20.00 and 0.00 the memo is worth less than the part. */
  // prettier-ignore
  const CHOSEN: Array<[string, Sale, Step[], number[], number]> = [
    ["60 and 40, then 45.00", SPLIT, [back(2), splitBy(60, 40), adjust(45)], [60, 30], 0],
    ["60 and 40, then 55.00", SPLIT, [back(2), splitBy(60, 40), adjust(55)], [60, 50], 0],
    ["60 and 40, then 45.00 and 50.00", SPLIT, [back(2), splitBy(60, 40), adjust(45), adjust(50)], [60, 40], 0],
    ["60 and 40, then 25.00 and 50.00", SPLIT, [back(2), splitBy(60, 40), adjust(25), adjust(50)], [60, 40], 0],
    ["60 of 100, then 45.00", SPLIT, [back(2), splitBy(60), adjust(45)], [60, 0], 30],
    ["60 of 100, then 25.00 and 50.00", SPLIT, [back(2), splitBy(60), adjust(25), adjust(50)], [60, 0], 40],
    ["60 and 40, 45.00, off the first, then 50.00", SPLIT, [back(2), splitBy(60, 40), adjust(45), takeOff, adjust(50)], [0, 30], 70],
    ["60 of 100 ticked, then 45.00", {}, [back(2), ticked(60), adjust(45)], [60], 30],
    ["60 of 100 ticked, then 20.00 and 50.00", {}, [back(2), ticked(60), adjust(20), adjust(50)], [60], 40],
    ["60 of 100 ticked, then 0.00 and 50.00", {}, [back(2), ticked(60), adjust(0), adjust(50)], [60], 40],
    ["off the invoice, then 0.00 and 50.00", {}, [back(2), takeOff, adjust(0), adjust(50)], [0], 100],
    ["off the invoice, then 45.00, 0.00 and 50.00", {}, [back(2), takeOff, adjust(45), adjust(0), adjust(50)], [0], 100],
  ];
  // 5.00 open on the first: the second's rise must not pay it in full, its own new price would be refused.
  // prettier-ignore
  const NEARLY_PAID: Array<[string, Step[], number[], number]> = [
    ["every invoice since, 55.00", [all(55)], [100, 10], 0],
    ["every invoice since, 55.00 and 50.00", [all(55), all(50)], [100, 0], 0],
    ["the second at 55.00", [second(55)], [100, 10], 0],
    ["the second at 55.00, then the first", [second(55), first(55)], [100, 10], 0],
    ["the second at 55.00, then the first at 49.20", [second(55), first(49.2)], [100, 10], 0],
  ];
  it.each(NEARLY_PAID)("the first nearly paid: %s", async (_n, list, parts, open) => {
    const { w, got } = await run({ ...SPLIT, paid: 245 }, [back(2), ...list]);
    expect([await creditOn(w), got.open]).toEqual([parts, open]);
  });
  it.each(CHOSEN)("staff chose the credit: %s", async (_n, sale, list, parts, open) => {
    const { w, got } = await run(sale, list);
    expect([await creditOn(w), got.open]).toEqual([parts, open]);
  });

  /** As an order's own save: what is ticked on it, then its credit goes on its invoices. */
  const settleOrder = (w: W, orderId: string, picks?: object[]) =>
    w.inTenant(() => (h.orders as any).syncAndSettleOrderCredits(orderId, w.customerId, picks));
  /** The return is typed on a new order of Acme's that has no invoice yet. */
  const backOnNew =
    (tea: number): Step =>
    async (w) => {
      const { id } = await h.prisma.order.create({
        data: {
          tenantId: w.tenantId,
          customerId: w.customerId,
          status: "PENDING",
          subtotal: 300,
          total: 300,
        },
      });
      await w.back(tea, 0, {}, id);
    };
  /** That order is billed 300.00, and this much cash is paid at once. */
  const billNew =
    (cash = 0): Step =>
    async (w) => {
      const { orderId } = await h.prisma.return.findFirstOrThrow({
        where: { tenantId: w.tenantId },
      });
      const { id } = await h.prisma.invoice.create({
        data: {
          tenantId: w.tenantId,
          customerId: w.customerId,
          orderId,
          invoiceNumber: `INV-PR-${RUN}-${randomUUID().slice(0, 8)}`,
          status: cash ? "PAID" : "SENT",
          subtotal: 300,
          total: 300,
        },
      });
      if (cash)
        await h.prisma.invoicePayment.create({
          data: {
            tenantId: w.tenantId,
            invoiceId: id,
            amount: cash,
            method: "CASH",
            status: "PAID",
          },
        });
      w.invoices.push(id);
      await settleOrder(w, orderId!);
    };
  /** This much of the waiting memo is ticked on the old order. */
  const tickOld =
    (amount: number): Step =>
    async (w) =>
      settleOrder(w, w.orderId, [{ creditNoteId: (await w.memo()).id, amount }]);

  /** The steps, the credit on the old sale's invoices and then on the new order's; the memo, what Acme owes, credit left. */
  // prettier-ignore
  const OTHER_ORDER: Array<[string, Sale, Step[], number[], number[]]> = [
    ["45.00, then billed", {}, [backOnNew(2), first(45), billNew()], [0, 90], [90, 710, 0]],
    ["45.00 and 50.00, then billed", {}, [backOnNew(2), first(45), first(50), billNew()], [0, 100], [100, 750, 0]],
    ["55.00, then billed", {}, [backOnNew(2), first(55), billNew()], [0, 110], [110, 790, 0]],
    ["0.00, billed, then 50.00", {}, [backOnNew(2), first(0), billNew(), first(50)], [0, 100], [100, 750, 0]],
    // By then the memo pays another order's invoice than the goods', so it stays.
    ["0.00, billed, 50.00, then 45.00", {}, [backOnNew(2), first(0), billNew(), first(50), first(45)], [0, 100], [100, 700, 0]],
    ["billed and paid in cash, then 45.00", {}, [backOnNew(2), billNew(300), first(45)], [0, 0], [90, 500, 90]],
    ["120.00 of 450.00 ticked on the old order, every invoice since at 54.00", {}, [backOnNew(9), tickOld(120), all(54)], [120], [486, 470, 366]],
    ["the same, the old sale on two invoices", SPLIT, [backOnNew(9), tickOld(120), all(54)], [120, 0], [486, 470, 366]],
  ];
  it.each(OTHER_ORDER)("returned on a new order: %s", async (_n, sale, list, parts, sums) => {
    const { w, got } = await run(sale, list);
    expect([await creditOn(w), [got.memo, got.owes, got.open]]).toEqual([parts, sums]);
  });

  const priceWithReturn =
    (tea: number): Step =>
    (w) =>
      w.saveOrder(tea, {
        inlineReturn: {
          items: [{ productId: w.products[0], boxes: 0, pieces: 2 }],
          returnKey: randomUUID(),
        },
      });
  const discountNow =
    (discount: number): Step =>
    (w) =>
      w.saveInvoice(50, { discount });
  /** Another save first, then "Adjust prices": the sale, the memo, what Acme owes, credit left. */
  // prettier-ignore
  const AFTER_OTHER_SAVES: Array<[string, Step[], number, number, number, number]> = [
    // 2 Tea are worth 90.00 at the discount, not the 100.00 they came back at, so the memo no longer follows: 445 - 100.
    ["a discount of 55.00 typed after the return, then 45.00", [back(2), discountNow(55), adjust(45)], 445, 100, 345, 0],
    ["45.00 and the return in one save, then 40.00", [priceWithReturn(45), adjust(40)], 450, 80, 370, 0],
    ["55.00 and the return in one save, then 50.00", [priceWithReturn(55), adjust(50)], 550, 100, 450, 0],
  ];
  it.each(AFTER_OTHER_SAVES)("%s", async (_n, list, sale, memo, owes, open) => {
    const { w, got } = await run({}, list);
    expect(got).toMatchObject({ order: sale, invoiced: sale, memo, owes, open });
    expect(await creditOn(w)).toEqual([memo]);
  });

  it("the same, every invoice since", async () => {
    const { w } = await run({ paid: 400 }, [back(2), all(45), all(40)]);
    expect(await w.figures()).toMatchObject({ memo: 80, owes: 0, open: 30 });
  });

  it("a 500.00 check clears after 45.00: paid, the credit is still Acme's", async () => {
    const { w } = await run({ check: 500 }, [back(2), adjust(45)]);
    const check = await h.prisma.invoicePayment.findFirstOrThrow({
      where: { tenantId: w.tenantId, method: "CHECK" },
    });
    await w.inTenant(() =>
      h.invoicesService.updatePayment(
        w.invoices[0],
        check.id,
        { status: "PAID", amount: 500, method: "CHECK" } as any,
        { user: w.admin } as any,
      ),
    );
    expect(await w.figures()).toMatchObject({ owes: 0, memo: 90, open: 90 });
    const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: w.invoices[0] } });
    expect(inv.status).toBe("PAID");
  });

  // prettier-ignore
  const ONE_OF_TWO: Array<[string, number, number, number]> = [
    ["first", 0, 290, 230],
    ["second", 1, 280, 250],
  ];

  it.each(ONE_OF_TWO)(
    "one return from two invoices, only the %s at 45.00",
    async (_n, i, memo, owes) => {
      const { got } = await run(SPLIT, [back(6), (w) => w.adjust(45, 10, [w.invoices[i]])]);
      expect(got).toMatchObject({ memo, owes, open: 0 });
    },
  );

  it("every invoice since, three sales each with a return", async () => {
    const w = await sold();
    const sales = [w.orderId, await w.again(), await w.again()];
    for (const sale of sales) await w.back(2, 0, {}, sale);
    await w.adjustAll(45);
    expect(await w.figures()).toMatchObject({ memo: 270, owes: 3 * 410, open: 0 });
    expect(await w.memos()).toEqual([...Array(3).fill("void 100"), ...Array(3).fill("live 90")]);
    expect(w.said[0].memos.map((m: any) => [m.from, m.to])).toEqual(Array(3).fill([100, 90]));
  });

  it("a return waiting for approval follows, and nothing is issued yet", async () => {
    const { w } = await run({}, [(w) => w.hold(), adjust(45)]);
    const ret = await h.prisma.return.findFirstOrThrow({
      where: { tenantId: w.tenantId },
      include: { items: true },
    });
    expect([ret.heldAmount, ret.creditSubtotal, ret.items[0].subtotal].map(cents)).toEqual([
      90, 90, 90,
    ]);
    expect(await w.memos()).toEqual([]);
    await w.approve();
    expect(await w.figures()).toMatchObject({ memo: 90, owes: 410 });
  });

  it.each(["DRIVER_CAP", "ALREADY_RETURNED"])(
    "a return on hold (%s), 0.00 and then 50.00 again: it still waits",
    async (reason) => {
      const { w, got } = await run({}, [(w) => w.hold(reason), adjust(0), adjust(50)]);
      expect(got).toMatchObject({ memo: 0, owes: 550, shelf: 990 });
      const where = { tenantId: w.tenantId };
      const ret = await h.prisma.return.findFirstOrThrow({ where });
      expect([ret.status, ret.holdReason, cents(ret.heldAmount)]).toEqual([
        "RECEIVED",
        reason,
        100,
      ]);
      await w.approve(undefined, "checked");
      expect(await w.figures()).toMatchObject({ memo: 100, owes: 450, shelf: 992 });
    },
  );

  it.each(["DRIVER_CAP", "ALREADY_RETURNED"])(
    "a return on hold (%s), 0.00, then approved: the goods are back, no memo",
    async (reason) => {
      const approve: Step = (w) => w.approve(undefined, "checked");
      const { w, got } = await run({}, [(w) => w.hold(reason), adjust(0), approve]);
      expect(got).toMatchObject({ memo: 0, owes: 50, shelf: 992 });
      expect(await w.memos()).toEqual([]);
      const where = { tenantId: w.tenantId };
      const ret = await h.prisma.return.findFirstOrThrow({ where });
      expect([ret.status, ret.holdReason, ret.heldAmount, ret.approvedById]).toEqual([
        "RECEIVED",
        null,
        null,
        w.admin.sub,
      ]);
      // 50.00 again: its credit memo comes, the goods don't come back twice
      await w.adjust(50);
      expect(await w.figures()).toMatchObject({ memo: 100, owes: 450, shelf: 992 });
    },
  );

  it("0.00 typed for a return on hold worth 100.00: refused, and it still waits", async () => {
    const { w } = await run({}, [(w) => w.hold()]);
    await expect(w.approve(0)).rejects.toThrow("Approved amount must be greater than 0");
    expect(await w.figures()).toMatchObject({ memo: 0, owes: 550, shelf: 990 });
  });

  const undoOldest: Step = (w) => w.undo("asc");

  /** The later return was worked out after the earlier one, so alone it can be a cent off. */
  // prettier-ignore
  const OLDEST_UNDONE: Array<[string, Sale, Step[], Step, number, number]> = [
    // a memo's figure comes from the returns that still stand when it is worked out: here one, so 45.00 plus 8.25 %
    ["45.00, tax 8.25", { rate: TAX }, [back(1), back(1)], adjust(45), 48.71, 492.54],
    ["55.00, tax 8.25", { rate: TAX }, [back(1), back(1)], adjust(55), 59.54, 589.96],
    ["45.00, order discount 20", { orderOff: 20 }, [back(1), back(2)], adjust(45), 86.4, 393.6],
    ["Mugs 8.00 only, tax 8.25", { rate: TAX }, [back(1), back(1)], adjust(50, 8), 54.12, 530.43],
  ];

  it.each(OLDEST_UNDONE)(
    "two returns, the oldest undone, then %s",
    async (_name, sale, returns, price, memo, owes) => {
      const { w } = await run(sale, [...returns, undoOldest]);
      const { returnMemos }: any = await w.inTenant(() =>
        h.invoicesService.findOne(w.invoices[0], w.admin),
      );
      expect(returnMemos).toEqual({ follow: [(await w.memo()).creditNoteNumber], stay: [] });
      await price(w);
      expect(await w.figures()).toMatchObject({ memo, owes });
    },
  );

  it("two returns, 45.00 while both stand (97.43), then the oldest undone: the other keeps its share", async () => {
    const { got } = await run({ rate: TAX }, [back(1), back(1), adjust(45), undoOldest]);
    expect(got).toMatchObject({ memo: 48.72, owes: 492.53 });
  });

  it("a raise at the credit limit still saves", async () => {
    const { got } = await run({ limit: 450 }, [back(2), adjust(55)]);
    expect(got).toMatchObject({ memo: 110, owes: 490 });
  });

  it("last month's memo keeps its date, its expiry and its place out of the sweep", async () => {
    const { w } = await run({}, [back(2)]);
    const day = new Date();
    day.setUTCMonth(day.getUTCMonth() - 1);
    const expiresAt = new Date(Date.now() + 90 * 86_400_000);
    const old = await w.memo();
    const keep = { createdAt: day, expiresAt, autoApplyExcluded: true };
    await h.prisma.creditNote.update({ where: { id: old.id }, data: keep });
    await h.prisma.return.updateMany({
      where: { tenantId: w.tenantId },
      data: { createdAt: day, refundedAt: day },
    });
    await w.adjust(45);
    const memo = await w.memo();
    expect(memo).toMatchObject({ ...keep, amount: expect.anything() });
    expect(cents(memo.amount)).toBe(90);
    expect(memo.reason).toMatch(new RegExp(`^Replaces ${old.creditNoteNumber} — Inline return `));
    const ret = await h.prisma.return.findFirstOrThrow({ where: { tenantId: w.tenantId } });
    expect([ret.refundedAt, ret.creditNoteId]).toEqual([day, memo.id]);

    await w.adjust(40);
    expect((await w.memo()).reason).toMatch(
      new RegExp(`^Replaces ${memo.creditNoteNumber} — Inline return `),
    );
  });

  /** The return came back last month or earlier; the price goes up from 0.00 now. What the new memo says, and where its month's figures are. */
  const kept: Step = async (w) =>
    h.prisma.creditNote.update({
      where: { id: (await w.memo()).id },
      data: { expiresAt: new Date(Date.now() + 90 * DAY), autoApplyExcluded: true },
    });
  // prettier-ignore
  const FROM_ZERO: Array<[string, Step[], number | null, boolean]> = [
    ["50.00, 0.00, then 50.00", [back(2), kept, adjust(0), adjust(50)], 90, true],
    ["0.00 when it came back, then 50.00", [adjust(0), back(2), adjust(50)], null, false],
  ];
  it.each(FROM_ZERO)("a memo made again in a later month: %s", async (_n, list, expiry, aside) => {
    const { w } = await run({}, list);
    const memo = await w.memo();
    const ret = await h.prisma.return.findFirstOrThrow({ where: { tenantId: w.tenantId } });
    const now = new Date();
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth()));
    const facts = new SalesFactsService(h.prisma as any);
    const windows = [
      { gte: new Date(0), lt: month },
      { gte: month, lt: new Date(now.getTime() + DAY) },
    ];
    const [then, later] = await w.inTenant(() =>
      Promise.all(windows.map((m) => facts.productCreditEvents(w.tenantId, w.products[0], m))),
    );
    const credit = (e: typeof then) =>
      cents([...e.attributed, ...e.unattributed].reduce((t, c) => t + c.amount, 0));
    const pieces = (e: typeof then) => e.returned.reduce((t, c) => t + Number(c.qty), 0);
    expect({
      withTheReturn: Math.abs(Number(memo.createdAt) - Number(ret.createdAt)) < 1000,
      expiry: memo.expiresAt && Math.round((Number(memo.expiresAt) - Date.now()) / DAY),
      notUsedAutomatically: memo.autoApplyExcluded,
      credit: [credit(then), credit(later)],
      pieces: [pieces(then), pieces(later)],
    }).toEqual({
      withTheReturn: true,
      expiry,
      notUsedAutomatically: aside,
      credit: [100, 0],
      pieces: [2, 0],
    });
    expect(await w.months()).toEqual({ owedThen: 450, netThen: 450, netNow: 0 });
  });

  /** The credit on each invoice, and its day. */
  const credits = async (w: W) => {
    const where = { tenantId: w.tenantId, method: "CREDIT_NOTE" as const, status: "PAID" as const };
    const pays = await h.prisma.invoicePayment.findMany({ where, orderBy: { paidAt: "asc" } });
    return pays.map((p) => [w.invoices.indexOf(p.invoiceId), cents(p.amount), p.paidAt]);
  };

  it("0.00 when it came back, then 50.00: today's balance, and a second save changes nothing", async () => {
    const { w, got } = await run({}, [adjust(0), back(2), adjust(50)]);
    expect(got).toMatchObject({ invoiced: 550, memo: 100, owes: 450, open: 0 });
    const ret = await h.prisma.return.findFirstOrThrow({ where: { tenantId: w.tenantId } });
    const seen = async () => [await credits(w), await w.memo(), await w.months()];
    const before = await seen();
    expect(before[0]).toEqual([[0, 100, ret.createdAt]]);
    await w.adjust(50);
    expect(await seen()).toEqual(before);
    await w.adjust(45);
    await w.adjust(50);
    expect([await credits(w), await w.months()]).toEqual([before[0], before[2]]);
  });

  it("0.00 when it came back, then 50.00, part of the memo on another invoice: that part is of today", async () => {
    // the goods' own invoice is 260.00 with a 190.00 check on it, so 30.00 of the 100.00 goes to the other one
    const check: Step = async (w) =>
      h.prisma.invoicePayment.create({
        data: {
          tenantId: w.tenantId,
          invoiceId: w.invoices[1],
          amount: 190,
          method: "CHECK",
          status: "PENDING",
          checkStatus: "DEPOSITED",
        },
      });
    const { w } = await run(
      {
        bills: [
          [5, 4],
          [5, 1],
        ],
      },
      [adjust(0), back(2), check, second(50)],
    );
    const ret = await h.prisma.return.findFirstOrThrow({ where: { tenantId: w.tenantId } });
    expect(await credits(w)).toEqual([
      [1, 70, ret.createdAt],
      [0, 30, expect.any(Date)],
    ]);
    const other = (await credits(w))[1][2] as Date;
    expect(Date.now() - Number(other)).toBeLessThan(DAY);
    // 200.00 is owed: last month's statement is too high by the part that is of today
    expect([(await w.figures()).owes, (await w.months()).owedThen]).toEqual([200, 230]);
  });

  it("0.00 when it came back, then 50.00, the invoice dated after the return: from the invoice's date", async () => {
    const issueDate = new Date(new Date(Date.now() - 5 * DAY).toISOString().slice(0, 10));
    const dated: Step = async (w) =>
      h.prisma.invoice.update({ where: { id: w.invoices[0] }, data: { issueDate } });
    const { w } = await run({}, [adjust(0), back(2), dated, adjust(50)]);
    expect(await credits(w)).toEqual([[0, 100, issueDate]]);
  });

  it("0.00 when all Tea came back, then 50.00 and the Mugs 0.00: the credit pays the invoice in full, and it is paid today", async () => {
    const { w, got } = await run({}, [adjust(0), back(10), adjust(50, 0)]);
    expect(got).toMatchObject({ invoiced: 500, memo: 500, owes: 0, open: 0 });
    const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: w.invoices[0] } });
    expect([inv.status, Date.now() - Number(inv.paidAt) < DAY]).toEqual(["PAID", true]);
    expect(await w.months()).toEqual({ owedThen: 0, netThen: 0, netNow: 0 });
  });

  /** The sale, the return and its memo a month or more ago, the price now: what Acme owed at that month's end, and each month's net sales. */
  // prettier-ignore
  const MONTHS: Array<[string, Sale, Step[], number, number]> = [
    ["45.00", {}, [back(2), adjust(45)], 410, 410],
    ["45.00, every invoice since", {}, [back(2), all(45)], 410, 410],
    ["45.00, then 40.00", {}, [back(2), adjust(45), adjust(40)], 370, 370],
    ["0.00, then 50.00", {}, [back(2), adjust(0), adjust(50)], 450, 450],
    ["45.00, 0.00, then 55.00", {}, [back(2), adjust(45), adjust(0), adjust(55)], 490, 490],
    ["45.00, tax 8.25", { rate: TAX }, [back(2), adjust(45)], 443.82, 410],
    ["60 and 40, then 45.00", SPLIT, [back(2), splitBy(60, 40), adjust(45)], 410, 410],
  ];
  it.each(MONTHS)("last month's figures after %s", async (_n, sale, list, owedThen, netThen) => {
    const { w, got } = await run(sale, list);
    expect(await w.months()).toEqual({ owedThen, netThen, netNow: 0 });
    expect(got.owes).toBe(owedThen);
  });

  it("the memo pays another invoice in full, then 55.00 on the second: the first keeps the day it was paid", async () => {
    // 350.00 on the first invoice: 290.00 cash, and 60.00 of the memo; the goods came back from the second
    const pay: Step = async (w) => {
      await h.prisma.invoicePayment.create({
        data: {
          tenantId: w.tenantId,
          invoiceId: w.invoices[0],
          amount: 290,
          method: "CASH",
          status: "PAID",
        },
      });
      await splitBy(60, 40)(w);
    };
    const { w, got } = await run(SPLIT, [back(2), pay, second(55)]);
    expect([await creditOn(w), got.owes, got.open]).toEqual([[60, 50], 170, 0]);
    const where = { id: w.invoices[0] };
    const paid = await h.prisma.invoice.findUniqueOrThrow({ where });
    expect([paid.status, paid.paidAt!.getTime() < Date.now() - 30 * DAY]).toEqual(["PAID", true]);
    expect(await w.months()).toEqual({ owedThen: 170, netThen: 460, netNow: 0 });
  });

  it("a memo on one invoice in two parts, days apart: each part keeps its day", async () => {
    const part: Step = async (w) => {
      const by = { via: "STAFF" as const, userId: w.admin.sub };
      const { id } = await w.memo();
      await w.inTenant(() => creditNotes.applyToInvoice(id, w.invoices[0], by, 40));
    };
    const { w } = await run({}, [back(2), splitBy(60), part]);
    const where = { tenantId: w.tenantId };
    const pays = () =>
      h.prisma.invoicePayment.findMany({ where, orderBy: [{ paidAt: "asc" }, { amount: "desc" }] });
    const days = [50, 45].map((n) => new Date(Date.now() - n * DAY));
    for (const [i, p] of (await pays()).entries())
      await h.prisma.invoicePayment.update({ where: { id: p.id }, data: { paidAt: days[i] } });
    const parts = async () => (await pays()).map((p) => [cents(p.amount), p.paidAt]);
    await w.adjust(45);
    expect(await parts()).toEqual([
      [60, days[0]],
      [30, days[1]],
    ]);
    await w.adjust(55);
    expect(await parts()).toEqual([
      [60, days[0]],
      [50, days[1]],
    ]);
  });

  // prettier-ignore
  const TWO: Sale = { bills: [[6, 3], [4, 2]] }; // 330.00 and 220.00
  // prettier-ignore
  const THREE: Sale = { bills: [[5, 1], [3, 2], [2, 2]] }; // 260.00, 170.00 and 120.00
  const one =
    (i: number, tea: number): Step =>
    (w) =>
      w.adjust(tea, 10, [w.invoices[i]]);
  const cash =
    (amount: number): Step =>
    async (w) => {
      const data = { tenantId: w.tenantId, invoiceId: w.invoices[0], amount };
      await h.prisma.invoicePayment.create({ data: { ...data, method: "CASH", status: "PAID" } });
      await h.prisma.invoice.update({ where: { id: data.invoiceId }, data: { status: "PAID" } });
    };
  /** No price change pays an invoice in full whose own price is still to come. What Acme is billed, the memo, what Acme owes, credit to spend; then the credit on each. */
  // prettier-ignore
  const NEXT_ONE: Array<[string, Sale, Step[], number[], number[]]> = [
    ["0.00 and 50.00", TWO, [back(6), all(0), all(50)], [550, 300, 250, 0], [300, 0]],
    ["0.00 and 50.00, and once more", TWO, [back(6), all(0), all(50), adjust(50)], [550, 300, 250, 0], [300, 0]],
    ["0.00 and 50.00, opened on the second", TWO, [back(6), all(0, 1), all(50, 1)], [550, 300, 250, 0], [300, 0]],
    ["0.00, 20.00 and 50.00", TWO, [back(6), all(0), all(20), all(50)], [550, 300, 250, 0], [300, 0]],
    ["0.00 and 50.00, cash on the first", { ...TWO, paid: 20 }, [back(6), all(0), all(50)], [550, 300, 230, 0], [300, 0]],
    ["0.00, then the second alone at 50.00", TWO, [back(6), all(0), one(1, 50)], [250, 200, 50, 0], [0, 200]],
    ["0.00, then the second and the first at 50.00", TWO, [back(6), all(0), one(1, 50), one(0, 50)], [550, 300, 250, 0], [300, 0]],
    ["0.00, then the first and the second at 50.00", TWO, [back(6), all(0), one(0, 50), one(1, 50)], [550, 300, 250, 0], [300, 0]],
    ["two returns, 20.00, the first at 10.00, then 50.00", TWO, [back(1), back(2), all(20), one(0, 10), all(50)], [550, 150, 400, 0], [50, 100]],
    ["three invoices, two returns, the second at 10.00, then 60.00 and 45.00", THREE, [back(5), back(1), one(1, 10), all(60), all(45)], [500, 270, 230, 0], [225, 35, 10]],
    ["three invoices, two of them paid by the memo, 0.00 and 50.00 from the last", THREE, [back(9), all(0, 2), all(50, 2)], [550, 450, 100, 0], [260, 170, 20]],
    ["three invoices, the first paid with cash, 0.00 and 50.00 on the others", THREE, [back(5), cash(10), all(0, 1), all(50, 1)], [550, 250, 290, 0], [250, 0, 0]],
    ["three invoices, the first paid with cash, the others at 0.00, then all at 60.00", THREE, [back(5), cash(10), all(0, 1), all(60)], [650, 300, 340, 0], [180, 0, 120]],
  ];
  it.each(NEXT_ONE)("every invoice gets its price: %s", async (_n, sale, list, sums, parts) => {
    const { w, got } = await run(sale, list);
    expect([[got.invoiced, got.memo, got.owes, got.open], await creditOn(w)]).toEqual([
      sums,
      parts,
    ]);
    // the sale, the cash, the return and its credit are all of that month, wherever the credit sits now
    expect((await w.months()).owedThen).toBe(sums[2]);
  });

  // prettier-ignore
  const FIRST_MEMO: Array<[string, Sale, Step[]]> = [
    ["two at once", TWO, [all(50)]],
    ["the first, then the second", TWO, [one(0, 50), one(1, 50)]],
    ["the second, then the first", TWO, [one(1, 50), one(0, 50)]],
    ["three at once", THREE, [all(50)]],
    ["three at once, opened on the last", THREE, [all(50, 2)]],
    ["three, one by one", THREE, [one(2, 50), one(0, 50), one(1, 50)]],
  ];
  it.each(FIRST_MEMO)(
    "all 10 came back at 0.00, then 50.00, %s: every credit is of that month",
    async (_n, sale, list) => {
      const { w, got } = await run(sale, [all(0), back(10), ...list]);
      expect([got.invoiced, got.memo, got.owes, got.open]).toEqual([550, 500, 50, 0]);
      expect(await w.months()).toEqual({ owedThen: 50, netThen: 50, netNow: 0 });
    },
  );

  it("the mark for a first memo is read again: the second invoice's part, priced later, is of the memo's day", async () => {
    // a 290.00 check on the first leaves room for 40.00 there, so the memo isn't used in full
    const check: Step = async (w) =>
      h.prisma.invoicePayment.create({
        data: {
          tenantId: w.tenantId,
          invoiceId: w.invoices[0],
          amount: 290,
          method: "CHECK",
          status: "PENDING",
          checkStatus: "DEPOSITED",
        },
      });
    const { w, got } = await run(TWO, [all(0), back(10), check, one(0, 50), one(1, 50)]);
    expect([got.invoiced, got.memo, got.owes, got.open]).toEqual([550, 500, 290, 240]);
    const ret = await h.prisma.return.findFirstOrThrow({ where: { tenantId: w.tenantId } });
    expect(await credits(w)).toEqual(
      expect.arrayContaining([
        [0, 40, ret.createdAt],
        [1, 220, ret.createdAt],
      ]),
    );
  });

  /** A return's credit made the invoice paid, and the next price still goes on. The sums as above, then the credit on each. */
  // prettier-ignore
  const PAID_BY_RETURN: Array<[string, Sale, Step[], number[], number[]]> = [
    ["three invoices, all 10 back at 0.00, 50.00, then 45.00", THREE, [all(0), back(10), all(50), all(45)], [500, 450, 50, 0], [235, 155, 60]],
    ["two invoices, 6 back at 0.00, then 50.00, 45.00 and 50.00", TWO, [all(0), back(6), all(50), all(45), all(50)], [550, 300, 250, 0], [100, 200]],
    ["two invoices, 5 back at 0.00, then the same one by one", TWO, [all(0), back(5), adjust(50), adjust(45), adjust(50)], [550, 250, 300, 0], [50, 200]],
    ["2 back, 55.00, the rest paid in cash, then 60.00", {}, [back(2), adjust(55), cash(490), adjust(60)], [650, 120, 40, 0], [120]],
  ];
  it.each(PAID_BY_RETURN)(
    "paid with a return's credit: %s",
    async (_n, sale, list, sums, parts) => {
      const { w, got } = await run(sale, list);
      expect([[got.invoiced, got.memo, got.owes, got.open], await creditOn(w)]).toEqual([
        sums,
        parts,
      ]);
      expect((await w.months()).owedThen).toBe(sums[2]);
    },
  );

  /** Still paid after the next price: the sums, and the day it was paid stays. */
  // prettier-ignore
  const STAYS_PAID: Array<[string, Sale, Step[], Step, number[]]> = [
    ["the memo paid the whole bill, 45.00", PART, [back(10)], adjust(45), [450, 450, 0, 0]],
    ["memo half used, 45.00", { paid: 500 }, [back(2)], adjust(45), [500, 90, 0, 90]],
    ["memo half used, 55.00", { paid: 500 }, [back(2)], adjust(55), [600, 110, 0, 10]],
  ];
  it.each(STAYS_PAID)("paid, and its day stays: %s", async (_n, sale, list, price, sums) => {
    const { w } = await run(sale, list);
    await price(w);
    const got = await w.figures();
    expect([got.invoiced, got.memo, got.owes, got.open]).toEqual(sums);
    const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: w.invoices[0] } });
    expect([inv.status, Date.now() - Number(inv.paidAt) > 30 * DAY]).toEqual(["PAID", true]);
  });

  const nameOf = async (w: W, i: number) =>
    (await h.prisma.invoice.findUniqueOrThrow({ where: { id: w.invoices[i] } })).invoiceNumber;
  const leftAsPaid = async (w: W, i: number) =>
    `${await nameOf(w, i)} is paid, so its price stayed the same. Open it to change it.`;

  it("every invoice since, one paid with cash and a return's credit: left and named, and opened it takes the price", async () => {
    const { w } = await run(TWO, [back(2), all(55), cash(250), all(60, 1)]);
    const sums = async () => {
      const { invoiced, memo, owes, open } = await w.figures();
      return [invoiced, memo, owes, open];
    };
    expect(await sums()).toEqual([620, 120, 250, 0]);
    expect(w.said.at(-1).notice).toBe(await leftAsPaid(w, 0));
    await one(0, 60)(w);
    expect(await sums()).toEqual([650, 120, 280, 0]);
  });

  it("every invoice since, one paid by the memo alone but in a filed month: the others are saved, this one is named", async () => {
    const filed: Step = async (w) => {
      const { tenantId } = w;
      const where = { tenantId, invoiceId: w.invoices[0] };
      const row = await h.prisma.regulatedSalesLedger.findFirstOrThrow({ where });
      await h.prisma.regulatedSalesLedger.updateMany({ where, data: { periodBucket: "2026-01" } });
      await h.prisma.regulatedFiling.create({
        data: {
          tenantId,
          trackedCategoryId: row.trackedCategoryId,
          reportTemplate: "GENERIC",
          periodKey: "2026-01",
          periodStart: new Date("2026-01-01T00:00:00Z"),
          periodEnd: new Date("2026-02-01T00:00:00Z"),
          status: "LOCKED",
          rows: [],
          lockedAt: new Date("2026-02-02T00:00:00Z"),
        },
      });
    };
    const { w, got } = await run({ ...THREE, regulated: true }, [back(6), filed, all(45, 2)]);
    expect([got.invoiced, got.memo, got.owes, got.open]).toEqual([525, 275, 250, 0]);
    expect(w.said.at(-1).notice).toBe(await leftAsPaid(w, 0));
  });

  /** A memo that is no return's pays this much of the first invoice, and cash the rest. */
  const paidByHand =
    (amount: number, rest: number): Step =>
    async (w) => {
      const { id } = await w.inTenant<any>(() =>
        creditNotes.create({ customerId: w.customerId, amount, reason: "goodwill" } as any),
      );
      const by = { via: "STAFF" as const, userId: w.admin.sub };
      await w.inTenant(() => creditNotes.applyToInvoice(id, w.invoices[0], by, amount));
      if (rest > 0) await cash(rest)(w);
    };
  it("every invoice since, one paid by a memo made by hand: left without a word, as before", async () => {
    const { w, got } = await run(TWO, [paidByHand(330, 0), all(45, 1)]);
    expect([got.invoiced, got.memo, got.owes, got.open]).toEqual([530, 330, 200, 0]);
    expect(w.said.at(-1).notice).toBeUndefined();
  });

  /** The invoice page's button asks what the save asks, and only the office gets the answer. */
  // prettier-ignore
  const OPEN: Array<[string, boolean, Sale, Step[]]> = [
    ["not paid", true, {}, [back(2)]],
    ["paid with a return's credit", true, {}, [back(2), cash(450)]],
    ["paid by cash alone", false, { paid: 550 }, []],
    ["paid by a memo made by hand", false, {}, [paidByHand(550, 0)]],
    ["paid with a memo of a return from the Returns page", false, {}, [(w) => paidByStandard(w)]],
  ];
  it.each(OPEN)("Adjust prices is open, %s: %s", async (_n, open, sale, list) => {
    const { w, got } = await run(sale, list);
    const read = (user: object) =>
      w.inTenant<any>(() => h.invoicesService.findOne(w.invoices[0], user as JwtPayload));
    expect((await read(w.admin)).pricesOpen).toBe(open);
    expect((await read({ ...w.admin, role: "DRIVER" })).pricesOpen).toBeUndefined();
    if (open) return;
    await expect(w.adjust(45)).rejects.toThrow(/PAID invoice/);
    expect(await w.figures()).toEqual(got);
  });

  it("the limit has no room for the order too: a plain invoice first, then the order's, and the credit as without a limit", async () => {
    // opened on the plain invoice, 2 Tea and a Mug, so without the limit it would come last
    const plain: Step = async (w) => {
      const tea = { productId: w.products[0], description: "Tea", position: 0, qty: 2 };
      const mug = { productId: w.products[1], description: "Mugs", position: 1, qty: 1 };
      const { tenantId, customerId } = w;
      const { id } = await h.prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          invoiceNumber: `INV-PR-${RUN}-${seq}-P`,
          status: "SENT",
          subtotal: 110,
          total: 110,
          items: {
            create: [
              { ...tea, tenantId, unitPrice: 50, subtotal: 100 },
              { ...mug, tenantId, unitPrice: 10, subtotal: 10 },
            ],
          },
        },
      });
      w.invoices.push(id);
    };
    const { w } = await run({ ...TWO, limit: 300 }, [back(6), plain, all(0, 2)]);
    await w.adjustAll(50, 2);
    const got = await w.figures();
    expect([got.invoiced, got.memo, got.owes, got.open]).toEqual([550, 300, 250, 0]);
    expect(await creditOn(w)).toEqual([300, 0, 0]);
    const invs = await h.prisma.invoice.findMany({ where: { tenantId: w.tenantId } });
    const last = invs.sort((a, b) => Number(a.updatedAt) - Number(b.updatedAt));
    expect(last[0].id).toBe(w.invoices[2]);
  });

  it("the history row has no mark for a first memo yet: saved, and the other invoice's part is of today", async () => {
    // a 290.00 check on the first leaves room for 40.00 there, so the memo isn't used in full
    const check: Step = async (w) =>
      h.prisma.invoicePayment.create({
        data: {
          tenantId: w.tenantId,
          invoiceId: w.invoices[0],
          amount: 290,
          method: "CHECK",
          status: "PENDING",
          checkStatus: "DEPOSITED",
        },
      });
    const { w } = await run(TWO, [all(0), back(10), check, one(0, 50)]);
    const at = { tenantId: w.tenantId, action: "return.credit-placed" };
    const row = await h.prisma.auditLog.findFirstOrThrow({ where: at });
    const { first, ...extra } = (row.meta as any).extra;
    expect(first).toBe(true);
    const meta = { ...(row.meta as any), extra };
    await h.prisma.auditLog.update({ where: { id: row.id }, data: { meta } });
    const where = { invoiceId: w.invoices[1], productId: w.products[0] };
    const line = await h.prisma.invoiceItem.findFirstOrThrow({ where });
    const items = [{ itemId: line.id, newUnitPrice: 50 }];
    await w.inTenant(() =>
      h.invoicesService.applyPriceAdjustment(w.invoices[1], { scope: "SINGLE", items }),
    );
    const got = await w.figures();
    expect([got.invoiced, got.memo, got.owes, got.open]).toEqual([550, 500, 290, 240]);
    const ret = await h.prisma.return.findFirstOrThrow({ where: { tenantId: w.tenantId } });
    const [own, other] = await credits(w);
    expect([own, other.slice(0, 2)]).toEqual([
      [0, 40, ret.createdAt],
      [1, 220],
    ]);
    expect(Date.now() - Number(other[2])).toBeLessThan(DAY);
  });

  /** How each part of the live memo was put on its invoice, in the order of their days, then the memo's own automatic mark. */
  const putBy = async (w: W) => {
    const where = { tenantId: w.tenantId, method: "CREDIT_NOTE" as const };
    const order = [{ paidAt: "asc" as const }, { amount: "desc" as const }];
    const pays = await h.prisma.invoicePayment.findMany({ where, orderBy: order });
    const parts = pays.map((p) =>
      [cents(p.amount), p.recordedVia, p.recordedById, p.autoApplied, p.notes].join(" "),
    );
    return [...parts, (await w.memo()).autoApplied];
  };
  /** Another person puts this much of the memo on the first invoice. */
  const byOther =
    (userId: string, amount: number): Step =>
    async (w) => {
      const { id } = await w.memo();
      const by = { via: "STAFF" as const, userId };
      await w.inTenant(() => creditNotes.applyToInvoice(id, w.invoices[0], by, amount));
    };
  /** What the payment row, and the memo, hold besides. */
  const marked =
    (row: object, memo: object = {}): Step =>
    async (w) => {
      const { id } = await w.memo();
      await h.prisma.invoicePayment.updateMany({ where: { creditNoteId: id }, data: row });
      await h.prisma.creditNote.update({ where: { id }, data: memo });
    };
  const AUTO = { autoApplied: true };
  // prettier-ignore
  const KEEPS: Array<[string, Sale, Step[], unknown[]]> = [
    ["who applied it", {}, [back(2), takeOff, byOther("office-2", 100)], ["STAFF office-2 false ", false]],
    ["applied automatically", {}, [back(2), marked(AUTO, AUTO)], ["SYSTEM  true ", true]],
    ["the note on the payment", {}, [back(2), marked({ notes: "as agreed" })], ["SYSTEM  false as agreed", false]],
    ["automatic on the memo only, as before the payment had a mark", {}, [back(2), marked({}, AUTO)], ["SYSTEM  false ", true]],
  ];
  it.each(KEEPS)("a new price keeps: %s", async (_n, sale, list, [part, memo]) => {
    const { w } = await run(sale, list);
    for (const [tea, amount] of [
      [45, 90],
      [40, 80],
      [0, 0],
      [50, 100],
    ]) {
      await w.adjust(tea);
      if (amount) expect(await putBy(w)).toEqual([`${amount} ${part}`, memo]);
    }
  });

  it("two parts on one invoice by two people: each keeps its own", async () => {
    const { w } = await run({}, [back(2), takeOff, byOther("office-2", 60)]);
    const first0 = { where: { tenantId: w.tenantId }, data: { ...AUTO, notes: "first" } };
    await h.prisma.invoicePayment.updateMany(first0);
    await byOther("office-3", 40)(w);
    await w.adjust(45);
    await w.adjust(0);
    await w.adjust(55);
    expect(await putBy(w)).toEqual([
      "60 STAFF office-2 true first",
      "50 STAFF office-3 false ",
      true,
    ]);
  });

  it("a part that is new on an invoice: the system's, not automatic, no note", async () => {
    const staff = marked({
      ...AUTO,
      notes: "first",
      recordedVia: "STAFF",
      recordedById: "office-2",
    });
    const { w } = await run({ ...SPLIT, paid: 245 }, [back(2), staff, second(55)]);
    expect(await creditOn(w)).toEqual([100, 10]);
    expect(await putBy(w)).toEqual(["100 STAFF office-2 true first", "10 SYSTEM  false ", true]);
  });

  it("put there by one person, 45.00, taken off and put back at the same amount by another, then 50.00: the other's", async () => {
    const one = steps(takeOff, byOther("office-3", 100));
    const other = steps(takeOff, byOther("office-2", 90));
    const { w } = await run({}, [back(2), one, adjust(45), other, adjust(50)]);
    expect(await putBy(w)).toEqual(["100 STAFF office-2 false ", false]);
  });

  it("put there by staff, and the order waits for a price review: saved, the credit is left to spend", async () => {
    const { w } = await run({}, [back(2), takeOff, byOther("office-2", 100)]);
    const data = {
      tenantId: w.tenantId,
      orderId: w.orderId,
      kind: "PRICE_CHANGED_OFFLINE" as const,
    };
    await h.prisma.orderReviewFlag.create({ data: { ...data, detail: {} } });
    await w.adjust(45);
    expect(await w.figures()).toMatchObject({ memo: 90, owes: 500, open: 90 });
  });

  /** The history row as this branch wrote it before: without the marks (4), and without the dates too (2). */
  it.each([4, 2])("a placement written with %s entries a part is still read", async (size) => {
    const { w } = await run({}, [back(2), adjust(45), adjust(0)]);
    const at = { tenantId: w.tenantId, action: "return.credit-placed" };
    for (const row of await h.prisma.auditLog.findMany({ where: at })) {
      const meta = row.meta as any;
      for (const p of [meta.extra.set, meta.extra.now])
        if (p) p.on = p.on.map((part: unknown[]) => part.slice(0, size));
      await h.prisma.auditLog.update({ where: { id: row.id }, data: { meta } });
    }
    const where = { invoiceId: w.invoices[0], productId: w.products[0] };
    const line = await h.prisma.invoiceItem.findFirstOrThrow({ where });
    const items = [{ itemId: line.id, newUnitPrice: 50 }];
    await w.inTenant(() =>
      h.invoicesService.applyPriceAdjustment(w.invoices[0], { scope: "SINGLE", items }),
    );
    expect(await putBy(w)).toEqual(["100 SYSTEM  false ", false]);
  });

  it("through 0.00 and back: the memo's expiry, and its place out of the sweep", async () => {
    const { w } = await run({}, [back(2), adjust(45)]);
    // set on the second memo, so it's the last one's that count
    const keep = { expiresAt: new Date(Date.now() + 90 * DAY), autoApplyExcluded: true };
    await h.prisma.creditNote.update({ where: { id: (await w.memo()).id }, data: keep });
    await w.adjust(0);
    await w.adjust(50);
    expect(await w.memo()).toMatchObject(keep);
    expect(await w.figures()).toMatchObject({ memo: 100, owes: 450, open: 0 });
  });

  it("the history names both memos", async () => {
    const { w } = await run({}, [back(2)]);
    const old = await w.memo();
    await w.adjust(45);
    const fresh = await w.memo();
    const rows = await h.prisma.auditLog.findMany({
      where: { tenantId: w.tenantId, entityType: "CreditNote" },
    });
    const of = (id: string) => rows.filter((r) => r.entityId === id).map((r) => r.action);
    expect(of(old.id)).toContain("SUPERSEDED");
    expect(of(fresh.id)).toContain("REISSUED");
  });

  it("a fault after the old memo is void: nothing is changed", async () => {
    const { w, got } = await run(BOOKS, [back(2)]);
    const books = await w.books();
    const mint = jest
      .spyOn(creditNotes, "mintStandaloneInTx")
      .mockRejectedValueOnce(new Error("the power went"));
    await expect(w.adjust(45)).rejects.toThrow("the power went");
    mint.mockRestore();
    expect(await w.figures()).toEqual(got);
    expect(await w.memos()).toEqual(["live 108.25"]);
    expect(await w.books()).toEqual(books);
  });

  /** Both start while the order is held, so neither can finish before the other has read. */
  async function together(w: W, a: Step, b: Step) {
    const going: Array<Promise<unknown>> = [];
    await h.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${w.orderId} FOR UPDATE`;
        going.push(a(w), b(w));
        for (const p of going) p.catch(() => undefined);
        await new Promise((done) => setTimeout(done, 1500));
      },
      { timeout: 20_000 },
    );
    await Promise.all(going);
  }

  it.each<[string, Step[], number, number]>([
    ["a return", [back(2)], 90, 410],
    ["no return", [], 0, 500],
  ])("45.00 with the order held for 6 seconds, %s: saved", async (_name, list, memo, owes) => {
    const { w } = await run({}, list);
    let going: Promise<unknown> | undefined;
    await h.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${w.orderId} FOR UPDATE`;
        going = w.adjust(45);
        going.catch(() => undefined);
        await new Promise((done) => setTimeout(done, 6000));
      },
      { timeout: 20_000 },
    );
    await going;
    expect(await w.figures()).toMatchObject({ memo, owes, open: 0 });
  });

  it("45.00 while the first return is being saved, its 100.00 already worked out: it follows", async () => {
    const w = await sold();
    let going: Promise<unknown> | undefined;
    const mint = creditNotes.mintStandaloneInTx.bind(creditNotes);
    const spy = jest
      .spyOn(creditNotes, "mintStandaloneInTx")
      .mockImplementationOnce(async (...args) => {
        going = w.adjust(45);
        going.catch(() => undefined);
        await new Promise((done) => setTimeout(done, 1500));
        return mint(...args);
      });
    await w.back(2);
    await going;
    spy.mockRestore();
    expect(await w.figures()).toMatchObject({ memo: 90, owes: 410, open: 0 });
  });

  it.each([0, 1])("45.00 while one more Tea comes back (%d): no refusal", async (turn) => {
    const { w } = await run({}, [back(2)]);
    await (turn ? together(w, adjust(45), back(1)) : together(w, back(1), adjust(45)));
    expect(await w.figures()).toMatchObject({ memo: 135, owes: 365, open: 0 });
  });

  it.each([0, 1])(
    "the second invoice at 45.00 while a Tea of the first comes back (%d): both saved",
    async (turn) => {
      // the 5 are the second invoice's 4 and one of the first's
      const { w } = await run(TWO, [back(5)]);
      await (turn ? together(w, one(1, 45), back(1)) : together(w, back(1), one(1, 45)));
      const sums = async () => {
        const { invoiced, memo, owes, open } = await w.figures();
        return [invoiced, memo, owes, open];
      };
      expect(await sums()).toEqual([530, 280, 250, 0]);
      await w.adjustAll(0);
      await w.adjustAll(50);
      expect(await sums()).toEqual([550, 300, 250, 0]);
    },
  );

  it.each([0, 1])(
    "the second invoice at 45.00 while one more Tea of it comes back (%d): at the new price",
    async (turn) => {
      const { w } = await run(TWO, [back(2)]);
      await (turn ? together(w, one(1, 45), back(1)) : together(w, back(1), one(1, 45)));
      const { invoiced, memo, owes, open } = await w.figures();
      expect([invoiced, memo, owes, open]).toEqual([530, 135, 395, 0]);
    },
  );

  it.each([0, 1])("45.00 while the return is undone (%d): no refusal", async (turn) => {
    const { w } = await run(BOOKS, [back(2)]);
    await (turn ? together(w, adjust(45), undo) : together(w, undo, adjust(45)));
    expect(await w.figures()).toMatchObject({ memo: 0, open: 0 });
    expect((await w.books()).ledgerNet).toBe(450);
  });

  /**
   * A real deadlock, `times` in a row: the order is held until `step` holds the return and waits for the order, then the
   * return is asked for. This side waits far longer before it looks for a deadlock, so Postgres always ends `step`.
   */
  async function deadlocked(w: W, step: Step, times: number): Promise<unknown> {
    let going: Promise<unknown> | undefined;
    for (let n = 0; n < times; n++)
      await h.prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET LOCAL deadlock_timeout = '20s'`;
          await tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${w.orderId} FOR UPDATE`;
          going ??= step(w).then(
            () => null,
            (e) => e,
          );
          for (let waits = 0; waits === 0; await new Promise((done) => setTimeout(done, 20)))
            // not on `tx`: one transaction keeps its first list of connections
            [{ waits }] = await h.prisma.$queryRaw<Array<{ waits: number }>>`
              SELECT count(*)::int AS waits FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          await tx.$executeRaw`SELECT id FROM "Return" WHERE "tenantId" = ${w.tenantId} FOR UPDATE`;
        },
        { timeout: 20_000 },
      );
    return going;
  }

  /** What the person's browser gets for this error, through the app's own filter. */
  function answerTo(error: unknown) {
    const res: any = { header: () => res };
    res.status = jest.fn(() => res);
    res.json = jest.fn();
    const next = { catch: () => res.status(500) };
    const host = {
      getType: () => "http",
      switchToHttp: () => ({ getRequest: () => ({}), getResponse: () => res }),
    };
    new LockConflictFilter(next).catch(error, host as any);
    return [res.status.mock.calls[0][0], res.json.mock.calls[0]?.[0]];
  }

  it("45.00, ended once by a deadlock: tried again and saved", async () => {
    const { w } = await run(BOOKS, [back(2)]);
    expect(await deadlocked(w, adjust(45), 1)).toBeNull();
    expect(await w.memos()).toEqual(["void 108.25", "live 97.43"]);
    expect((await w.books()).ledgerNet).toBe(360);
  });

  it.each<[string, Step, number]>([
    ["45.00, ended three times by a deadlock", adjust(45), 3],
    ["the undo, ended by a deadlock", undo, 1],
  ])("%s: try again, and nothing is saved", async (_name, step, times) => {
    const { w, got } = await run(BOOKS, [back(2)]);
    const [books, memos] = [await w.books(), await w.memos()];
    const error = await deadlocked(w, step, times);
    expect(answerTo(error)).toEqual([503, LOCK_UNAVAILABLE_BODY]);
    expect(await w.figures()).toEqual(got);
    expect([await w.books(), await w.memos()]).toEqual([books, memos]);
    await step(w); // pressed again
  });

  it("the answer names the memos", async () => {
    const { w } = await run({}, [back(2), adjust(45)]);
    const [old, fresh] = await h.prisma.creditNote.findMany({
      where: { tenantId: w.tenantId },
      orderBy: { creditNoteNumber: "asc" },
    });
    expect(w.said[0]).toMatchObject({
      memos: [{ old: old.creditNoteNumber, new: fresh.creditNoteNumber, from: 100, to: 90 }],
      kept: [],
    });
  });

  it("two invoices of one return, every invoice since: the first old and the last new memo", async () => {
    const { w } = await run(SPLIT, [back(6), all(45)]);
    const notes = await h.prisma.creditNote.findMany({
      where: { tenantId: w.tenantId },
      orderBy: { creditNoteNumber: "asc" },
    });
    expect(w.said[0].memos).toEqual([
      { old: notes[0].creditNoteNumber, new: notes.at(-1)!.creditNoteNumber, from: 300, to: 270 },
    ]);
  });

  /** The memo stays, the price is saved, and the answer gives both amounts and why. */
  // prettier-ignore
  const STAYS: Array<[string, Step[], number, number, string]> = [
    ["typed at 40.00", [typed(40)], 80, 90, "TYPED"],
    ["approved at 70.00", [(w) => w.hold(), (w) => w.approve(70)], 70, 90, "APPROVED_LOWER"],
    ["half used on another invoice", [back(2), (w) => w.moveMemo(50)], 100, 90, "USED"],
    ["paid out in cash", [back(2), takeOff, payOut], 100, 90, "USED"],
  ];

  it.each(STAYS)(
    "45.00, memo %s: it stays and says why",
    async (_n, list, amount, worth, reason) => {
      const { w, got } = await run({}, [...list, adjust(45)]);
      expect(got).toMatchObject({ invoiced: 500, memo: amount });
      expect(await w.memos()).toEqual([`live ${amount}`]);
      const number = (await w.memo()).creditNoteNumber;
      const { memos, kept } = w.said[0];
      expect({ memos, kept }).toEqual({
        memos: [],
        kept: [{ number, amount, atNewPrice: worth, reason }],
      });
    },
  );

  it("a typed Mug beside Tea: the Mug stays, the Tea follows", async () => {
    const { w } = await run({}, [
      (w) =>
        w.back(2, 0, {}, w.orderId, [
          {
            productId: w.products[1],
            boxes: 0,
            pieces: 1,
            creditUnitPrice: 4,
            overrideReason: "chipped",
          },
        ]),
      adjust(45, 8),
    ]);
    expect(await w.memos()).toEqual(["void 104", "live 94"]);
  });

  it("goods Acme never bought beside Tea: their list price stays, the Tea follows", async () => {
    const w = await sold();
    const jar = await h.prisma.product.create({
      data: { name: "Jar", unit: "ea", pricePerUnit: 7, currentStock: 10, tenantId: w.tenantId },
    });
    await w.back(2, 0, {}, w.orderId, [{ productId: jar.id, boxes: 0, pieces: 1 }]);
    await w.adjust(45);
    expect(await w.memos()).toEqual(["void 107", "live 97"]);
  });

  const byHand =
    (onLine?: boolean): Step =>
    async (w) => {
      const line = await h.prisma.invoiceItem.findFirstOrThrow({
        where: { invoiceId: w.invoices[0], productId: w.products[0] },
      });
      await w.inTenant(() =>
        creditNotes.create({
          customerId: w.customerId,
          invoiceId: w.invoices[0],
          amount: 30,
          reason: "goodwill",
          ...(onLine && { items: [{ invoiceItemId: line.id, amount: 30 }] }),
        } as any),
      );
    };

  it("a memo made by hand stays", async () => {
    const { w } = await run({}, [byHand(), adjust(45)]);
    expect(await w.memos()).toEqual(["live 30"]);
  });

  /** A return of 2 Tea from the Returns page, credited. */
  const standard: Step = async (w) => {
    const memo = await h.prisma.creditNote.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        creditNoteNumber: "CN-STANDARD",
        amount: 100,
      },
    });
    await h.prisma.return.create({
      data: {
        tenantId: w.tenantId,
        orderId: w.orderId,
        customerId: w.customerId,
        status: "REFUNDED",
        reason: "DAMAGED",
        refundMethod: "CREDIT_NOTE",
        creditNoteId: memo.id,
        items: { create: { tenantId: w.tenantId, productId: w.products[0], qty: 2 } },
      },
    });
  };

  const paidByStandard: Step = async (w) => {
    await standard(w);
    const by = { via: "STAFF" as const, userId: w.admin.sub };
    const { id } = await w.memo();
    await w.inTenant(() => creditNotes.applyToInvoice(id, w.invoices[0], by, 100));
    await cash(450)(w);
  };

  /** What the price panel says before a save, and that the save then does it. */
  // prettier-ignore
  const PANEL: Array<[string, Step[], string[], string[]]> = [
    ["a return", [back(2)], ["live 100"], []],
    ["a return, its price set by hand", [typed(40)], [], ["live 80"]],
    ["a return, its memo half used elsewhere", [back(2), (w) => w.moveMemo(50)], [], ["live 100"]],
    ["a memo made by hand for a line", [byHand(true)], [], ["live 30"]],
    ["a memo made by hand for the whole invoice", [byHand()], [], ["live 30"]],
    ["a return from the Returns page", [standard], [], ["live 100"]],
    ["a return, and a memo made by hand for its line", [back(2), byHand(true)], ["live 100"], ["live 30"]],
    ["nothing came back", [], [], []],
  ];

  it.each(PANEL)("the panel names, after %s", async (_name, list, follow, stay) => {
    const { w } = await run({}, list);
    const read: any = await w.inTenant(() => h.invoicesService.findOne(w.invoices[0], w.admin));
    const notes = () => h.prisma.creditNote.findMany({ where: { tenantId: w.tenantId } });
    const named = async (numbers: string[] = []) =>
      (await notes())
        .filter((n) => numbers.includes(n.creditNoteNumber))
        .map((n) => `${n.status === "VOID" ? "void" : "live"} ${cents(n.amount)}`);
    const { returnMemos } = read;
    expect([await named(returnMemos?.follow), await named(returnMemos?.stay)]).toEqual([
      follow,
      stay,
    ]);
    await w.adjust(45);
    expect([await named(returnMemos?.follow), await named(returnMemos?.stay)]).toEqual([
      follow.map((m) => m.replace("live", "void")),
      stay,
    ]);
  });

  it("the two lists for the panel come together with the moved prices: office only", async () => {
    const { w } = await run({}, [back(2), byHand(true)]);
    const read = async (user?: object) => {
      const inv: any = await w.inTenant(() =>
        h.invoicesService.findOne(w.invoices[0], user as JwtPayload),
      );
      return inv.returnMemos && [inv.returnMemos.follow.length, inv.returnMemos.stay.length];
    };
    expect(await read(w.admin)).toEqual([1, 1]);
    expect(await read({ ...w.admin, role: "DRIVER" })).toBeUndefined();
    expect(await read()).toBeUndefined();
  });

  /** What master refuses, and why. Nothing is written. */
  // prettier-ignore
  const REFUSED: Array<[string, Sale, Step[], Step, RegExp]> = [
    ["the order page", {}, [back(2)], (w) => w.saveOrder(45), /ORDER_EDIT_BELOW_CREDIT/],
    ["Save changes on the sent invoice", {}, [back(2)], (w) => w.saveInvoice(45), /ORDER_EDIT_BELOW_CREDIT/],
    ["Save changes on a draft", { status: "DRAFT" }, [back(2)], (w) => w.saveInvoice(45), /INVOICE_EDIT_REFUSED/],
    ["the order page, memo half used", { paid: 500 }, [back(2)], (w) => w.saveOrder(45), /ORDER_EDIT_BELOW_CREDIT/],
    ["Save changes, memo half used", { paid: 500 }, [back(2)], (w) => w.saveInvoice(45), /ORDER_EDIT_BELOW_CREDIT/],
    ["a credit typed at 48.00 after the price", {}, [adjust(45)], typed(48), /RETURN_CREDIT_OVER_CAP/],
  ];

  it.each(REFUSED)("refused: %s", async (_name, sale, returns, price, why) => {
    const { w, got } = await run(sale, returns);
    const refusal = await price(w).then(
      () => "saved",
      (e) => JSON.stringify(e.getResponse?.() ?? String(e)),
    );
    expect(refusal).toMatch(why);
    expect(await w.figures()).toEqual(got);
  });
});
