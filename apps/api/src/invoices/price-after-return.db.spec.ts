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
    for (const [i, g] of goods.entries()) {
      const { id: productId } = await prisma.product.create({
        data: {
          name: `${g.name} ${slug}`,
          unit: "ea",
          pricePerUnit: g.price,
          currentStock: 1000,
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
    }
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

  /** What master refuses after a return, and why. Nothing is written. */
  // prettier-ignore
  const REFUSED: Array<[string, Sale, Step[], Step, RegExp]> = [
    ["the order page", {}, [back(2)], (w) => w.saveOrder(45), /ORDER_EDIT_BELOW_CREDIT/],
    ["Save changes on the sent invoice", {}, [back(2)], (w) => w.saveInvoice(45), /ORDER_EDIT_BELOW_CREDIT/],
    ["Save changes on a draft", { status: "DRAFT" }, [back(2)], (w) => w.saveInvoice(45), /INVOICE_EDIT_REFUSED/],
    ["Adjust prices, the memo paid the whole bill", PART, [back(10)], adjust(45), /PAID invoice/],
    ["Adjust prices, memo half used", { paid: 500 }, [back(2)], adjust(45), /PAID invoice/],
  ];

  it.each(REFUSED)("45.00 refused: %s", async (_name, sale, returns, price, why) => {
    const { w, got } = await run(sale, returns);
    const refusal = await price(w).then(
      () => "saved",
      (e) => JSON.stringify(e.getResponse?.() ?? String(e)),
    );
    expect(refusal).toMatch(why);
    expect(await w.figures()).toEqual(got);
  });
});
