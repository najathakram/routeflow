/**
 * W-3907: a return is undone after its invoice got a new price: the tax ledger must hold the whole sale at the new price.
 * Real Postgres, real services. Acme's sale: 10 Tea at 50.00, a tracked product, delivered and billed on one invoice.
 *
 * Throwaway `qa-undoledger-*` businesses only. Run through scripts/local-db-specs.mjs.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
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
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "../invoices/correction/testing/invoice-led-db-harness";
import { OFFICE_MARKED_NOTE } from "../orders/office-evidence-completion";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { InlineReturnsService } from "./inline-returns.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const cents = (n: unknown) => roundMoney(Number(n));

/** 10 Tea at `price`. `box`: each is a case of that many; `mugs`: 50.00 of untracked goods too; `twice`: 10 more, on a newer invoice. */
type Sale = {
  status?: "DRAFT";
  untracked?: boolean;
  levy?: number;
  off?: number;
  price?: number;
  box?: number;
  mugs?: boolean;
  twice?: boolean;
  /** Sold in parts or by weight: this many, not 10. */
  qty?: number;
};

describeDb("the tax ledger after a return is undone (real Postgres)", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let ledger: RegulatedLedgerService;
  let inline: any;
  const tenants: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    const { prisma } = h;
    const gateway = new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : jest.fn()) });
    const config = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    const numbering = new NumberingService(prisma);
    const logger = new Logger("undo-ledger");
    ledger = h.module.get(RegulatedLedgerService);
    const creditNotes = Object.assign(Object.create(CreditNotesService.prototype), {
      prisma,
      gateway,
      ledger,
      numbering,
      commissionEngine: {
        syncInvoiceCommissionSafe: async () => undefined,
        syncOrderInvoices: async () => undefined,
      },
      logger,
    });
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway,
      ledger,
      creditNotes,
      numbering,
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(prisma, config),
      idempotency: new IdempotencyService(),
      logger,
    });
    Object.assign(h.invoicesService, { creditNotes });
  }, 120_000);

  afterAll(async () => {
    await deleteTestTenants(h?.prisma, tenants);
    await h?.prisma.$disconnect();
  }, 120_000);

  async function sold(o: Sale = {}) {
    const { prisma } = h;
    const slug = assertTestTenant(
      `qa-undoledger-${RUN}-${tenants.length}`,
      "inline-return-undo-ledger.db.spec.ts",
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
    const userId = await user("c", "CUSTOMER");
    const customerId = (
      await prisma.customer.create({
        data: { userId, businessName: "Acme Retail", contactName: "Tester", tenantId },
      })
    ).id;
    const admin = {
      sub: await user("a", "TENANT_ADMIN"),
      role: "TENANT_ADMIN",
      tenantId,
    } as JwtPayload;
    const levy = o.levy
      ? { categoryTaxType: "PERCENT_OF_SALE" as const, categoryTaxRate: o.levy }
      : {};
    const trackedCategoryId = o.untracked
      ? null
      : (
          await prisma.trackedCategory.create({
            data: {
              name: "Tracked",
              taxType: o.levy ? "PERCENT_OF_SALE" : "NONE",
              rate: o.levy ?? 0,
              tenantId,
            },
          })
        ).id;
    const price = o.price ?? 50;
    const unitsPerBox = o.box ?? null;
    const qty = o.qty ?? 10;
    const subtotal = roundMoney(price * qty - (o.off ?? 0));
    const tax = roundMoney(subtotal * (o.levy ?? 0));
    const mugs = o.mugs ? 50 : 0;
    const total = subtotal + tax + mugs;
    const bills = o.twice ? 2 : 1;
    const sold = { deliveredQty: qty * bills, invoicedQty: qty * bills, qty: qty * bills };
    const { id: productId } = await prisma.product.create({
      data: {
        name: `Tea ${slug}`,
        unit: o.box ? "box" : "ea",
        unitsPerBox,
        pricePerUnit: price,
        currentStock: 1000,
        trackedCategoryId,
        tenantId,
      },
    });
    const { id: orderId } = await prisma.order.create({
      data: {
        customerId,
        status: "DELIVERED",
        subtotal: subtotal * bills,
        tax,
        total: total * bills,
        tenantId,
      },
    });
    const line = { tenantId, productId, qty, unitPrice: price, unitsPerBox, subtotal };
    const { id: orderItemId } = await prisma.orderItem.create({
      data: { ...line, ...sold, orderId, status: "DELIVERED", subtotal: subtotal * bills },
    });
    await prisma.deliveryMutation.create({
      data: {
        tenantId,
        orderId,
        orderItemId,
        productId,
        type: "DELIVERED",
        quantityDelivered: sold.qty,
        note: OFFICE_MARKED_NOTE,
      },
    });
    await h.bookSale(tenantId, orderId, [{ productId, qty: sold.qty }]);
    const invoices: Array<{ id: string; items: Array<{ id: string }> }> = [];
    for (let n = 0; n < bills; n++) {
      const inv = await prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          orderId,
          invoiceNumber: `INV-UL-${RUN}-${tenants.length}-${n}`,
          status: o.status ?? "SENT",
          subtotal: subtotal + mugs,
          taxAmount: tax,
          total,
          items: {
            create: [
              {
                ...line,
                ...levy,
                orderItemId,
                description: "Tea",
                position: 0,
                discount: o.off ?? 0,
                taxRate: 0,
                trackedCategoryId,
                categoryTaxAmount: tax,
              },
              ...(o.mugs
                ? [
                    {
                      tenantId,
                      description: "Mugs",
                      qty: 5,
                      unitPrice: 10,
                      subtotal: 50,
                      position: 1,
                    },
                  ]
                : []),
            ],
          },
        },
        include: { items: { orderBy: { position: "asc" } } },
      });
      invoices.push(inv);
      if (trackedCategoryId)
        await ledger.writeSaleEntries({
          tenantId,
          orderId,
          invoiceId: inv.id,
          soldAt: new Date(),
          lines: [
            {
              invoiceItemId: inv.items[0].id,
              orderItemId,
              trackedCategoryId,
              qty,
              packAtSale: unitsPerBox,
              netSales: subtotal,
              categoryTax: tax,
            },
          ],
          db: prisma,
          lockedPeriod: "REFUSE",
        });
    }
    const inv = invoices[0];
    const invoiceItemId = inv.items[0].id;

    const inTenant = <T>(run: () => Promise<T>): Promise<T> => h.tenantCtx.run(tenantId, run);
    return {
      back: (pieces: number) =>
        inTenant(() =>
          inline.capture(
            {
              customerId,
              orderId,
              preferOrderId: orderId,
              items: [{ productId, boxes: 0, pieces }],
              returnKey: randomUUID(),
            },
            admin,
          ),
        ),
      /** "Adjust prices" on the invoice page. */
      adjust: async (newUnitPrice: number) => {
        const item = await prisma.invoiceItem.findFirstOrThrow({
          where: { invoiceId: inv.id, description: "Tea" },
        });
        await inTenant(() =>
          h.invoicesService.applyPriceAdjustment(inv.id, {
            scope: "SINGLE",
            items: [{ itemId: item.id, newUnitPrice }],
          }),
        );
      },
      /** "Undo" on the newest return, or on the oldest. */
      undo: async (createdAt: "desc" | "asc" = "desc") => {
        const ret = await prisma.return.findFirstOrThrow({
          where: { tenantId, status: { not: "CANCELLED" } },
          orderBy: { createdAt },
        });
        await inTenant(() => inline.cancel(ret.id, admin));
      },
      /** The rows as they were written before each held its pieces: a case counted as 1. */
      legacy: async () => {
        const held = await prisma.regulatedSalesLedger.findMany({
          where: { tenantId },
          orderBy: { createdAt: "asc" },
        });
        for (const [n, r] of held.entries())
          await prisma.regulatedSalesLedger.update({
            where: { id: r.id },
            data: {
              unitBasisQty: r.qty,
              createdAt: new Date(Date.UTC(2026, 0, 5 + n, 12)),
            },
          });
      },
      /** The pack is changed while the invoice is a draft: its next save books the sale in the new one. */
      repack: async (pack: number) => {
        const data = { unitsPerBox: pack };
        await prisma.product.update({ where: { id: productId }, data });
        await prisma.orderItem.update({ where: { id: orderItemId }, data });
        await prisma.invoiceItem.update({ where: { id: invoiceItemId }, data });
      },
      /** The office says how many were in a case, for the return that waits on it. */
      answer: async () => {
        const waits = await prisma.regulatedLedgerParkedReversal.findFirstOrThrow({
          where: { tenantId },
        });
        await inTenant(() => ledger.resolveParkedReversal(prisma, waits as any, 24));
      },
      send: () => inTenant(() => h.invoicesService.send(inv.id)),
      /** A credit memo typed by hand: 20.00 off for 1 damaged Tea that stays with Acme. */
      allow: async () => {
        const note = await prisma.creditNote.create({
          data: {
            tenantId,
            customerId,
            invoiceId: inv.id,
            creditNoteNumber: `CN-UL-${RUN}-${tenants.length}`,
            amount: 20,
            items: { create: { tenantId, invoiceItemId, trackedCategoryId, amount: 20, qty: 1 } },
          },
        });
        await inTenant(() =>
          ledger.reverseCreditNoteEntries({ creditNoteId: note.id, db: prisma }),
        );
      },
      /** That credit memo, voided. */
      unallow: async () => {
        const { id } = await prisma.creditNote.findFirstOrThrow({
          where: { tenantId, creditNoteNumber: { startsWith: "CN-UL" } },
        });
        await prisma.creditNote.update({ where: { id }, data: { status: "VOID" } });
        await inTenant(() =>
          ledger.settleRegulatedLedger(prisma, { kind: "ADJUSTMENT_UNDONE", creditNoteId: id }),
        );
      },
      /** The ledger, oldest row first: what wrote it, pieces, net sales. */
      rows: async () =>
        (
          await prisma.regulatedSalesLedger.findMany({
            where: { tenantId },
            orderBy: { createdAt: "asc" },
          })
        ).map((l) =>
          [
            l.entryType,
            l.returnId ? "return" : l.creditNoteId ? "memo" : "sale",
            cents(l.qty),
            cents(l.netSales),
          ].join(" "),
        ),
      net: async () => {
        const { _sum } = await prisma.regulatedSalesLedger.aggregate({
          where: { tenantId },
          _sum: { qty: true, netSales: true, categoryTax: true },
        });
        return [_sum.qty, _sum.netSales, _sum.categoryTax].map(cents);
      },
      saved: async () => ({
        returns: (await prisma.return.findMany({ where: { tenantId } })).map((r) => r.status),
        memos: (await prisma.creditNote.findMany({ where: { tenantId } })).map((m) => m.status),
        shelf: cents(
          (await prisma.product.findUniqueOrThrow({ where: { id: productId } })).currentStock,
        ),
      }),
    };
  }
  type W = Awaited<ReturnType<typeof sold>>;
  type Step = (w: W) => Promise<unknown>;

  const run = async (sale: Sale, steps: Step[]) => {
    const w = await sold(sale);
    for (const step of steps) await step(w);
    return w;
  };
  const back =
    (pieces: number): Step =>
    (w) =>
      w.back(pieces);
  const adjust =
    (price: number): Step =>
    (w) =>
      w.adjust(price);
  const repack =
    (pack: number): Step =>
    (w) =>
      w.repack(pack);
  const undo: Step = (w) => w.undo();
  const allow: Step = (w) => w.allow();
  const unallow: Step = (w) => w.unallow();
  const undoOldest: Step = (w) => w.undo("asc");
  const send: Step = (w) => w.send();
  const legacy: Step = (w) => w.legacy();
  const answer: Step = (w) => w.answer();

  const PLAIN = ["SALE sale 10 500", "REVERSAL return -2 -100", "REVERSAL return 2 100"];

  it.each([
    [45, "REVERSAL sale 0 -40", "REVERSAL sale 0 -10", 450],
    [55, "SALE sale 0 40", "SALE sale 0 10", 550],
  ])("%d.00, then undone: one row more, the whole sale", async (price, first, last, net) => {
    const w = await run({}, [back(2), adjust(price), undo]);
    expect(await w.rows()).toEqual([...PLAIN.slice(0, 2), first, PLAIN[2], last]);
    expect(await w.net()).toEqual([10, net, 0]);
  });

  it("undone without a price change: no row more", async () => {
    expect(await (await run({}, [back(2), undo])).rows()).toEqual(PLAIN);
  });

  const DRAFT: Sale = { status: "DRAFT" };
  const OLD: Sale = { price: 600, box: 24 };
  /** 1 back on a draft, the pack changed, sent, 1 back in the new pack, a new price: the newest undone. */
  const packs = (to: number, price = 588): Step[] => [
    back(1),
    repack(to),
    adjust(590),
    send,
    back(1),
    adjust(price),
    undo,
  ];

  /** 1 piece back, so many times. */
  const ones = (times: number): Step[] => Array.from({ length: times }, () => back(1));

  /** The last numbers: pieces, net sales and excise the ledger holds, and the rows it took. */
  // prettier-ignore
  const UNDONE: Array<[string, Sale, Step[], number[], number]> = [
    ["the price before the return", {}, [adjust(45), back(2), undo], [10, 450, 0], 4],
    ["45.00, then 55.00", {}, [back(2), adjust(45), adjust(55), undo], [10, 550, 0], 6],
    ["45.00, 55.00 and 50.00 again", {}, [back(2), adjust(45), adjust(55), adjust(50), undo], [10, 500, 0], 6],
    ["another return that stays", {}, [back(2), back(1), adjust(45), undo], [8, 360, 0], 6],
    ["an uneven price, another return that stays", { off: 0.01 }, [back(3), back(3), undo], [7, 349.99, 0], 4],
    ["45.00, with an excise of 10 %", { levy: 0.1 }, [back(2), adjust(45), undo], [10, 450, 45], 5],
    ["a product that is not tracked", { untracked: true }, [back(2), adjust(45), undo], [0, 0, 0], 0],
    ["a credit memo by hand", {}, [allow, back(2), undo], [9, 480, 0], 4],
    ["45.00 and a credit memo by hand", {}, [adjust(45), allow, back(2), undo], [9, 430, 0], 5],
    ["45.00 on a draft", DRAFT, [back(2), adjust(45), undo], [10, 450, 0], 5],
    ["45.00 on a draft, then sent", DRAFT, [back(2), adjust(45), undo, send], [10, 450, 0], 5],
    ["45.00 on a draft, sent before the undo", DRAFT, [back(2), adjust(45), send, undo], [10, 450, 0], 5],
    ["45.00 on a draft, 40.00 when sent", DRAFT, [back(2), adjust(45), send, adjust(40), undo], [10, 400, 0], 7],
    // the price changed before the returns: each is undone at its own amount, to the cent
    ["590.00, then 1 of 3 back twice", { price: 600, box: 3 }, [adjust(590), back(1), back(1), undo], [9.67, 5703.33, 0], 5],
    ["45.00, then 1 of 12 back twice", { box: 12 }, [adjust(45), back(1), back(1), undo], [9.92, 446.25, 0], 5],
    ["450.00, then 1 and 2 of 12 back", { price: 500, box: 12 }, [adjust(450), back(1), back(2), undo], [9.92, 4462.5, 0], 5],
    ["450.00, then 5 and 1 of 12 back", { price: 500, box: 12 }, [adjust(450), back(5), back(1), undo], [9.58, 4312.5, 0], 5],
    ["45.00 on an uneven line, 3 and 2 back", { off: 0.05 }, [adjust(45), back(3), back(2), undo], [7, 314.96, 0], 5],
    ["45.00 on an uneven line, 1 and 1 back", { off: 0.05 }, [adjust(45), back(1), back(1), undo], [9, 404.95, 0], 5],
    ["no price change, 1 of 3 back twice", { price: 600, box: 3 }, [back(1), back(1), undo], [9.67, 5800, 0], 4],
    ["no price change, 1 of 12 back twice", { box: 12 }, [back(1), back(1), undo], [9.92, 495.83, 0], 4],
    ["45.00 with 1 of 12 back", { box: 12 }, [back(1), adjust(45), undo], [10, 450, 0], 5],
    // nothing was left, so the price change wrote no row
    ["all back, then 45.00", { mugs: true }, [back(10), adjust(45), undo], [10, 450, 0], 4],
    ["45.00, all back, then 40.00", { mugs: true }, [adjust(45), back(10), adjust(40), undo], [10, 400, 0], 5],
    ["all back in two, 45.00, one undone", { mugs: true }, [back(4), back(6), adjust(45), undo], [6, 270, 0], 5],
    ["all back in two, 45.00, both undone", { mugs: true }, [back(4), back(6), adjust(45), undo, undo], [10, 450, 0], 7],
    ["two invoices, the older one to 45.00", { twice: true }, [back(2), adjust(45), undo], [20, 950, 0], 6],
    ["45.00, then a credit memo by hand", {}, [back(2), adjust(45), allow, undo], [9, 430, 0], 6],
    ["a credit memo by hand, then 45.00", {}, [allow, back(2), adjust(45), undo], [9, 430, 0], 6],
    ["a voided credit memo by hand", {}, [allow, unallow, back(2), adjust(45), undo], [10, 450, 0], 7],
    ["returns on both sides of 45.00, all undone", { mugs: true }, [back(2), adjust(45), back(3), undoOldest, undo], [10, 450, 0], 7],
    // part of a case on both sides of the new price: what is left counts in pieces
    ["pieces of 3 on both sides of 590.00, the oldest undone", { price: 600, box: 3 }, [back(1), adjust(590), back(1), undoOldest], [9.67, 5703.33, 0], 6],
    ["pieces of 3, two after 599.50, the oldest undone", { price: 600, box: 3 }, [back(1), adjust(599.5), back(1), back(1), undoOldest], [9.33, 5595.33, 0], 7],
    ["pieces of 24, a whole case still back, the oldest undone", { price: 600, box: 24 }, [back(1), back(19), adjust(588), back(1), back(4), undoOldest], [9, 5292, 0], 8],
    // the sale and its first return are from before the ledger held pieces; the office's answer corrects both
    ["pieces of 24, an old sale, the newest undone", OLD, [back(24), legacy, back(5), answer, adjust(588), undo], [9, 5292, 0], 8],
    ["pieces of 24, an old sale, the oldest undone", OLD, [back(24), legacy, back(5), answer, adjust(588), undoOldest], [9.79, 5757.5, 0], 8],
    ["pieces of 24, an old sale, both undone, the newest first", OLD, [back(24), legacy, back(5), answer, adjust(588), undo, undo], [10, 5880, 0], 10],
    ["pieces of 24, an old sale, both undone, the oldest first", OLD, [back(24), legacy, back(5), answer, adjust(588), undoOldest, undo], [10, 5880, 0], 10],
    ["pieces of 24, an old sale with 2 whole cases back, the oldest undone", OLD, [back(48), legacy, back(5), answer, adjust(588), undoOldest], [9.79, 5757.5, 0], 8],
    // other ways to sell
    ["loose pieces on both sides of 45.00, the oldest undone", {}, [back(1), adjust(45), back(2), undoOldest], [8, 360, 0], 6],
    ["12.5 sold, on both sides of 45.00, the oldest undone", { qty: 12.5 }, [back(1), adjust(45), back(2), undoOldest], [10.5, 472.5, 0], 6],
    ["2.5 cases of 12 sold, on both sides of 540.00, the oldest undone", { price: 600, box: 12, qty: 2.5 }, [back(1), adjust(540), back(5), undoOldest], [2.08, 1125, 0], 6],
    ["10.002 sold by weight, 450.00, undone", { price: 500, qty: 10.002 }, [back(2), adjust(450), undo], [10, 4500.9, 0], 5],
    ["cases on a draft, priced again once sent, the oldest undone", { ...DRAFT, price: 600, box: 24 }, [adjust(590), send, back(1), adjust(588), back(1), undoOldest], [9.96, 5855.5, 0], 8],
    // what came back counts in the pack it was sold in
    ["a pack of 24 changed to 25", { ...DRAFT, price: 600, box: 24 }, packs(25), [9.96, 5855.5, 0], 8],
    ["a pack of 30 changed to 32", { ...DRAFT, price: 600, box: 30 }, packs(32), [9.97, 5860.4, 0], 8],
    ["a pack of 48 changed to 50", { ...DRAFT, price: 600, box: 48 }, packs(50), [9.98, 5867.75, 0], 8],
    ["a pack of 96 changed to 100, the newest undone", { ...DRAFT, price: 600, box: 96 }, packs(100), [9.99, 5873.88, 0], 8],
    ["a pack of 96 changed to 100, the oldest undone", { ...DRAFT, price: 600, box: 96 }, [back(1), repack(100), adjust(590), send, back(1), adjust(588), undoOldest], [9.99, 5874.12, 0], 8],
    ["a pack of 24 changed to 25, 599.50", { ...DRAFT, price: 600, box: 24 }, packs(25, 599.5), [9.96, 5970.02, 0], 8],
    ["10.002 cases of 24, the oldest undone", { price: 600, box: 24, qty: 10.002 }, [back(1), adjust(588), back(1), undoOldest], [9.96, 5856.68, 0], 6],
    ["pieces of 24, an old sale the office never answered, the oldest undone", OLD, [back(1), back(19), adjust(588), back(1), back(4), legacy, undoOldest], [9, 5292, 0], 8],
    // the return that takes the last goods also holds the other rows' roundings
    ["pieces of 3, all back, 599.50, one piece undone", { price: 600, box: 3, mugs: true }, [back(1), back(1), back(28), adjust(599.5), undoOldest], [0.33, 199.83, 0], 6],
    ["pieces of 24 on both sides of 599.50, all back, the oldest undone", { price: 600, box: 24, mugs: true }, [back(7), adjust(599.5), back(7), back(7), back(219), undoOldest], [0.29, 174.85, 0], 8],
    ["10.002 cases of 24, 599.00, undone", { price: 600, box: 24, qty: 10.002 }, [back(1), adjust(599), undo], [10, 5991.2, 0], 5],
    ["pieces of 400 on both sides of 588.00, the oldest undone", { price: 600, box: 400 }, [back(1), back(1), adjust(588), back(1), back(1), undoOldest], [9.99, 5875.59, 0], 8],
    // the quantities add up to nothing left while 1 piece is still sold: 2 pieces after the undo
    ["pieces of 400, 1 case, all but one back, the oldest undone", { price: 600, box: 400, qty: 1, mugs: true }, [...ones(4), back(395), adjust(588), undoOldest], [0, 2.94, 0], 8],
    ["pieces of 400, 10 cases, all but one back, the oldest undone", { price: 600, box: 400, mugs: true }, [...ones(4), back(3995), adjust(596), undoOldest], [0, 2.98, 0], 8],
    // an old row holds its part of a case where the pieces are now
    ["pieces of 200, an old sale, 1 of 8 undone", { price: 600, box: 200 }, [...ones(8), adjust(588), legacy, undoOldest], [9.97, 5859.42, 0], 12],
    ["pieces of 400, an old sale, 1 of 3 undone", { price: 600, box: 400 }, [...ones(3), adjust(588), legacy, undoOldest], [9.99, 5877.06, 0], 7],
    ["pieces of 400, an old sale, 599.50, 1 of 5 undone", { price: 600, box: 400 }, [...ones(5), adjust(599.5), legacy, undoOldest], [9.99, 5989.01, 0], 9],
    ["pieces of 3, an old sale, all back, one undone", { price: 600, box: 3, mugs: true }, [...ones(2), back(28), adjust(599.5), legacy, undoOldest], [0.33, 199.83, 0], 6],
    ["pieces of 24, an old sale, all back, one undone", { price: 600, box: 24, mugs: true }, [back(7), back(7), back(7), back(219), adjust(599.5), legacy, undoOldest], [0.29, 174.85, 0], 7],
    ["pieces of 12, an old sale, all back, one undone", { price: 600, box: 12, mugs: true }, [...ones(3), back(117), adjust(599.5), legacy, undoOldest], [0.08, 49.96, 0], 7],
  ];

  it.each(UNDONE)("undone after %s", async (_name, sale, steps, net, rows) => {
    const w = await run(sale, steps);
    expect([await w.net(), (await w.rows()).length]).toEqual([net, rows]);
  });

  it("a fault after the undo's rows: nothing is saved", async () => {
    const w = await run({}, [back(2), adjust(45)]);
    const before = [await w.rows(), await w.saved()];
    const sync = jest
      .spyOn(ledger, "correctSaleForPriceChange")
      .mockRejectedValueOnce(new Error("the power went"));
    try {
      await expect(w.undo()).rejects.toThrow("the power went");
    } finally {
      sync.mockRestore();
    }
    expect([await w.rows(), await w.saved()]).toEqual(before);
  });

  /** Either may win. Undone first, master is right too; the price first, master holds 460.00. */
  it("undone while the price changes: whichever is first, the whole sale at 45.00", async () => {
    const w = await run({}, [back(2)]);
    await Promise.all([w.undo(), w.adjust(45)]);
    expect(await w.net()).toEqual([10, 450, 0]);
  });
});
