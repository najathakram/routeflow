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
import { describeDb } from "../common/testing/db-spec";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { NumberingService } from "../import/numbering.service";
import { OFFICE_MARKED_NOTE } from "../orders/office-evidence-completion";
import { recordRefund } from "../refunds/refund-writer";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../returns/inline-returns.service";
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

type Sale = {
  /** Which goods are on which invoice: [tea, mugs] each. */
  bills?: Array<[number, number]>;
  rate?: number;
  lineOff?: number;
  orderOff?: number;
  status?: "SENT" | "DRAFT";
  paid?: number;
  /** A check of this amount that has not cleared yet. */
  check?: number;
  /** Tea is a tracked category: its sale has rows in the tax ledger. */
  regulated?: boolean;
  switchOff?: boolean;
};

describeDb("a new price on an invoice after a return (real Postgres)", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let creditNotes: CreditNotesService;
  let inline: any;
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
    Object.assign(h.invoicesService, { creditNotes });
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
          tenantId,
        },
      })
    ).id;
    const admin = {
      sub: await user("a", "TENANT_ADMIN"),
      role: "TENANT_ADMIN",
      tenantId,
    } as JwtPayload;
    const goods = [
      { name: "Tea", qty: 10, price: 50, off: o.lineOff ?? 0 },
      { name: "Mugs", qty: 5, price: 10, off: 0 },
    ];
    const subtotal = 550 - (o.lineOff ?? 0);
    const off = o.orderOff ?? 0;
    const tax = roundMoney((subtotal - off) * rate);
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
    const trackedCategoryId = o.regulated
      ? (
          await prisma.trackedCategory.create({
            data: { name: "Tracked", taxType: "NONE", tenantId },
          })
        ).id
      : null;
    for (const [i, g] of goods.entries()) {
      const { id: productId } = await prisma.product.create({
        data: {
          name: `${g.name} ${slug}`,
          unit: "ea",
          pricePerUnit: g.price,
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
          subtotal: g.qty * g.price - g.off,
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
                subtotal: bill[i] * g.price - (n ? 0 : g.off),
                taxRate: rate,
                trackedCategoryId: i ? null : trackedCategoryId,
              },
            ]
          : [],
      );
      const sub = items.reduce((t, l) => t + l.subtotal, 0);
      const less = n ? 0 : off;
      const taxAmount = roundMoney((sub - less) * rate);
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
            categoryTax: 0,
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
      await prisma.invoice.update({ where: { id: invoices[0] }, data: { status: "PARTIAL" } });
    }

    const inTenant = <T>(run: () => Promise<T>): Promise<T> => h.tenantCtx.run(tenantId, run);
    const itemsOf = (invoiceId: string) =>
      prisma.invoiceItem.findMany({ where: { invoiceId }, orderBy: { position: "asc" } });
    const w = {
      tenantId,
      customerId,
      orderId: order.id,
      invoices,
      admin,
      inTenant,
      /** "Record return" on the invoice page. */
      back: (tea: number, mugs = 0, over: object = {}) =>
        inTenant<any>(() =>
          inline.capture(
            {
              customerId,
              orderId: order.id,
              preferOrderId: order.id,
              items: [tea, mugs].flatMap((n, i) =>
                n ? [{ productId: lines[i].productId, boxes: 0, pieces: n, ...over }] : [],
              ),
              returnKey: randomUUID(),
            },
            admin,
          ),
        ),
      /** "Adjust prices" on the invoice page, on every invoice that bills the goods. */
      adjust: async (tea: number, mugs = 10) => {
        for (const id of invoices) {
          const items = (await itemsOf(id)).map((l) => ({
            itemId: l.id,
            newUnitPrice: l.productId === lines[0].productId ? tea : mugs,
          }));
          await inTenant(() =>
            h.invoicesService.applyPriceAdjustment(id, { scope: "SINGLE", items }),
          );
        }
      },
      /** The same panel, "all of this customer's invoices since". */
      adjustAll: async (tea: number) => {
        const line = (await itemsOf(invoices[0]))[0];
        await inTenant(() =>
          h.invoicesService.applyPriceAdjustment(invoices[0], {
            scope: "ALL_CUSTOMER_SINCE",
            sinceDate: "2020-01-01",
            items: [{ itemId: line.id, newUnitPrice: tea }],
          }),
        );
      },
      /** "Save changes" on the invoice's edit page. */
      saveInvoice: async (tea: number) => {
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
            { items, expectedUpdatedAt: inv.updatedAt.toISOString() } as any,
            admin,
          ),
        );
      },
      /** The price alone on the order page. */
      saveOrder: (tea: number) =>
        inTenant(() =>
          h.orders.updateOrderItems(
            order.id,
            { replaceAll: false, items: [{ id: lines[0].id, unitPrice: tea }] },
            admin,
          ),
        ),
      /** The memo is taken off its invoice and put on another one of Acme's, 300.00. Gives that invoice's id. */
      moveMemo: async () => {
        const memo = await w.memo();
        const other = await prisma.invoice.create({
          data: {
            tenantId,
            customerId,
            invoiceNumber: `INV-PR-${RUN}-${seq}-other`,
            status: "SENT",
            subtotal: 300,
            total: 300,
          },
        });
        await inTenant(() => creditNotes.unapplyFromInvoice(memo.id, invoices[0], admin.sub));
        await inTenant(() =>
          creditNotes.applyToInvoice(memo.id, other.id, { via: "STAFF", userId: admin.sub }),
        );
      },
      /** "Undo" on the newest return. */
      undo: async () => {
        const ret = await prisma.return.findFirstOrThrow({
          where: { tenantId },
          orderBy: { createdAt: "desc" },
        });
        await inTenant(() => inline.cancel(ret.id, admin));
      },
      /** A driver's return held for the office, who types 70.00 over the 100.00 it is worth (the route takes an amount). */
      approveHeld: async () => {
        const held = await prisma.return.create({
          data: {
            tenantId,
            orderId: order.id,
            customerId,
            kind: "INLINE",
            status: "RECEIVED",
            reason: "DAMAGED",
            holdReason: "DRIVER_CAP",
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
                unitPrice: 50,
                subtotal: 100,
                priceSource: "SOURCE_INVOICE",
              },
            },
          },
        });
        await inTenant(() => inline.approve(held.id, admin, { amount: 70 }));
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
      memo: () => prisma.creditNote.findFirstOrThrow({ where: { tenantId } }),
      figures: async () => {
        const o2 = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
        const invs = await prisma.invoice.findMany({
          where: { orderId: order.id, status: { not: "VOID" } },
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
    ["55.00, 500.00 already paid, the order page", { paid: 500 }, [back(2)], (w) => w.saveOrder(55), 110, 0],
    ["55.00, 500.00 already paid, Save changes", { paid: 500 }, [back(2)], (w) => w.saveInvoice(55), 110, 0],
    ["45.00, draft invoice", { status: "DRAFT" }, [back(2)], adjust(45), 90, 410],
    ["45.00, stock switch off", { switchOff: true }, [back(2)], adjust(45), 90, 410],
    ["45.00 and Mugs 8.00, only Tea back", {}, [back(2)], adjust(45, 8), 90, 400],
    ["45.00, every invoice since", {}, [back(2)], (w) => w.adjustAll(45), 90, 410],
    ["55.00, Save changes on the sent invoice", {}, [back(2)], (w) => w.saveInvoice(55), 110, 490],
    ["55.00, Save changes on a draft", { status: "DRAFT" }, [back(2)], (w) => w.saveInvoice(55), 110, 490],
    ["55.00, the order page", {}, [back(2)], (w) => w.saveOrder(55), 110, 490],
    ["45.00 saved twice", {}, [back(2)], async (w) => { await w.adjust(45); await w.adjust(45); }, 90, 410],
    // Right on master already, and must stay so.
    ["45.00, then 50.00 again", {}, [back(2)], async (w) => { await w.adjust(45); await w.adjust(50); }, 100, 450],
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

  /** Master's answer today where the memo is not on its own invoice any more. Held until the owner rules. */
  // prettier-ignore
  const HELD: Array<[string, Step[], string, number, number]> = [
    ["taken off the invoice, unused", [back(2), takeOff], "ISSUED", 100, 0],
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

  /** The memo moved to another invoice of Acme's, 300.00: master's answer in both orders. Held as above. */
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

    const held = await run({}, [(w) => w.approveHeld(), adjust(45)]);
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
    expect(after.ledger.at(-1)).toBe(row);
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

  /** What master refuses, and why. Nothing is written. */
  // prettier-ignore
  const REFUSED: Array<[string, Sale, Step[], Step, RegExp]> = [
    ["the order page", {}, [back(2)], (w) => w.saveOrder(45), /ORDER_EDIT_BELOW_CREDIT/],
    ["Save changes on the sent invoice", {}, [back(2)], (w) => w.saveInvoice(45), /ORDER_EDIT_BELOW_CREDIT/],
    ["Save changes on a draft", { status: "DRAFT" }, [back(2)], (w) => w.saveInvoice(45), /INVOICE_EDIT_REFUSED/],
    ["Adjust prices, the memo paid the whole bill", PART, [back(10)], adjust(45), /PAID invoice/],
    ["Adjust prices, memo half used", { paid: 500 }, [back(2)], adjust(45), /PAID invoice/],
    ["Adjust prices to 55.00, memo half used", { paid: 500 }, [back(2)], adjust(55), /PAID invoice/],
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
