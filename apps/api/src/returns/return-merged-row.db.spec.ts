/**
 * W-3157, real Postgres: before W-3008, 2 packs sold after a product became a pack of 24 joined the older line of 4 singles.
 * That one plain row of 6 (52 pieces out, 30.00) keeps the reading it always had, at every door. This code can't make such a
 * row any more, so it is put in by hand in the shape it was stored in; every return and memo goes through its real service.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-merged-<run>-<n>` tenants approved by `assertTestTenant`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({ NotificationsService: jest.fn() }));

import { randomUUID } from "crypto";
import { roundMoney } from "@routeflow/pricing";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { EncryptionService } from "../common/encryption.service";
import { IdempotencyService } from "../common/idempotency.service";
import { describeDb } from "../common/testing/db-spec";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { NumberingService } from "../import/numbering.service";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { InlineReturnsService } from "./inline-returns.service";
import { ReturnsService } from "./returns.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

/** One order line: its count, when it was written, what the bill row stored as its pack, and how much was billed or stamped. */
type Row = { qty: number; at: Date; pack: number | null; billed?: number; stamped?: number };
type Sale = {
  rows: Row[];
  out: { pieces: number; at: Date }[];
  packNow: number | null;
  neverPacked?: boolean;
};

/** 4 singles an hour ago, a pack of 24 since half an hour, then 2 packs into the same row. */
const OUT = [
  { pieces: 4, at: minutesAgo(60) },
  { pieces: 48, at: minutesAgo(10) },
];
const merged = (pack: number | null): Sale => ({
  rows: [{ qty: 6, at: minutesAgo(60), pack }],
  out: OUT,
  packNow: null,
});

describeDb("W-3157: a row that holds singles and packs reads as it always did", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const tenants: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
  }, 120_000);

  afterAll(async () => {
    const p = h.prisma;
    const where = { tenantId: { in: tenants } };
    for (const table of [
      p.auditLog,
      p.stockMovement,
      p.creditNoteItem,
      p.creditNote,
      p.returnItem,
      p.return,
      p.invoiceItem,
      p.invoice,
      p.orderItem,
      p.order,
      p.customer,
      p.product,
      p.user,
    ] as any[])
      await table.deleteMany({ where }).catch(() => undefined);
    await p.tenant.deleteMany({ where: { id: where.tenantId } }).catch(() => undefined);
    await p.$disconnect();
  }, 120_000);

  /** A delivered and sent sale at 5.00 a unit, with its real return and memo doors. */
  async function sell({ rows, out, packNow, neverPacked }: Sale) {
    const { prisma } = h;
    const slug = assertTestTenant(
      `qa-merged-${RUN}-${tenants.length + 1}`,
      "return-merged-row.db.spec.ts",
    );
    const t = { tenantId: (await prisma.tenant.create({ data: { slug, name: slug } })).id };
    tenants.push(t.tenantId);
    const user = (tag: string, role: "CUSTOMER" | "TENANT_ADMIN") =>
      prisma.user.create({
        data: { ...t, role, email: `${tag}-${slug}@example.invalid`, username: `${tag}-${slug}` },
      });
    const { id: customerId } = await prisma.customer.create({
      data: {
        ...t,
        userId: (await user("c", "CUSTOMER")).id,
        businessName: "Acme Retail",
        contactName: "Tester",
      },
    });
    const { id: productId } = await prisma.product.create({
      data: {
        ...t,
        name: `P ${slug}`,
        unit: "ea",
        pricePerUnit: 5,
        currentStock: 100,
        unitsPerBox: packNow,
      },
    });
    if (!neverPacked)
      await prisma.auditLog.create({
        data: {
          ...t,
          action: AUDIT_ACTIONS.PRODUCT_PACK_INTRODUCED,
          entityType: "Product",
          entityId: productId,
          meta: { from: null, to: 24, reading: "piece" },
          createdAt: minutesAgo(30),
        },
      });
    const total = rows.reduce((n, r) => n + (r.billed ?? r.qty) * 5, 0);
    const { id: orderId } = await prisma.order.create({
      data: { ...t, customerId, status: "DELIVERED", subtotal: total, tax: 0, total },
    });
    const lines: { id: string }[] = [];
    for (const [position, r] of rows.entries())
      lines.push(
        await prisma.orderItem.create({
          data: {
            ...t,
            orderId,
            productId,
            position,
            status: "DELIVERED",
            qty: r.billed ?? r.qty,
            deliveredQty: r.stamped ?? r.qty,
            unitPrice: 5,
            subtotal: (r.billed ?? r.qty) * 5,
            createdAt: r.at,
          },
        }),
      );
    for (const { pieces, at } of out) {
      const had = new Set((await prisma.stockMovement.findMany({ where: t })).map((m) => m.id));
      await h.bookSale(t.tenantId, orderId, [{ productId, qty: pieces }]);
      const id = { notIn: [...had] };
      await prisma.stockMovement.updateMany({ where: { ...t, id }, data: { createdAt: at } });
    }
    const invoice = await prisma.invoice.create({
      data: {
        ...t,
        customerId,
        orderId,
        invoiceNumber: `INV-MERGED-${RUN}-${tenants.length}`,
        status: "SENT",
        sentAt: new Date(),
        subtotal: total,
        taxAmount: 0,
        total,
        items: {
          create: rows.map((r, i) => ({
            ...t,
            orderItemId: lines[i].id,
            productId,
            description: "P",
            qty: r.billed ?? r.qty,
            unitPrice: 5,
            taxRate: 0,
            unitsPerBox: r.pack,
            subtotal: (r.billed ?? r.qty) * 5,
          })),
        } as any,
      },
      include: { items: true },
    });
    const { id: sub } = await user("a", "TENANT_ADMIN");
    const admin = {
      ...t,
      sub,
      username: `a-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantSlug: slug,
    } as JwtPayload;

    const gateway: any = new Proxy({}, { get: () => () => undefined });
    const ledger = h.module.get(RegulatedLedgerService);
    const credits = new CreditNotesService(
      prisma,
      gateway,
      ledger,
      h.module.get(CommissionEngineService),
      h.module.get(NumberingService),
    );
    const returns: any = h.module.get(ReturnsService);
    returns.creditNotes = credits;
    const config = new SystemConfigService(prisma, new EncryptionService({ get: () => "" } as any));
    const inline: any = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway,
      ledger,
      creditNotes: credits,
      numbering: { reserveNext: async () => `MERGED-${randomUUID()}` },
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(prisma, config),
      idempotency: new IdempotencyService(),
    });
    const as = <T>(fn: () => Promise<T>) => h.tenantCtx.run(t.tenantId, fn);
    const credited = async () => {
      const notes = await prisma.creditNote.findMany({ where: t });
      return roundMoney(notes.reduce((n, c) => n + Number(c.amount), 0));
    };
    const shelf = async () =>
      Number((await prisma.product.findUniqueOrThrow({ where: { id: productId } })).currentStock);
    /** Record return of `pieces`. */
    const record = (pieces: number) =>
      as(() =>
        inline.capture(
          {
            customerId,
            orderId,
            items: [{ productId, qty: pieces, boxes: 0, pieces }],
            returnKey: `merged-${randomUUID()}`,
            resolution: "STORE_CREDIT",
          },
          admin,
        ),
      );
    const driver = async (qty: number) => {
      const items = [{ productId, qty, restock: true }];
      const r: any = await as(() =>
        returns.create({ orderId, reason: "CUSTOMER_REFUSED", items }, sub, "DRIVER"),
      );
      await as(() => returns.approve(r.id));
      await as(() => returns.receive(r.id, sub, { restock: true }));
      await as(() => returns.processRefund(r.id, undefined, admin));
    };
    const memo = (qty: number) =>
      as(() =>
        credits.create({
          customerId,
          invoiceId: invoice.id,
          reason: "x",
          amount: qty * 5,
          items: [{ invoiceItemId: invoice.items[0].id, qty, amount: qty * 5 }],
        } as any),
      );
    return { record, driver, memo, credited, shelf };
  }

  it("billed with the pack, the pack cleared since: 24 pieces back are one pack, 5.00", async () => {
    const s = await sell(merged(24));
    await s.record(24);
    expect([await s.credited(), await s.shelf()]).toEqual([5, 72]);
  });

  it("billed after the clearing: 24 pieces back credit what they always did, not 0.00", async () => {
    const s = await sell(merged(null));
    await s.record(24);
    expect([await s.credited(), await s.shelf()]).toEqual([30, 72]);
  });

  it("a driver's return of 2 at the stop is saved", async () => {
    const s = await sell(merged(24));
    await s.driver(2);
    expect([await s.credited(), await s.shelf()]).toEqual([0, 50]);
  });

  it("billed after the clearing and the bill cut to 5: a driver's return of 2 is still saved", async () => {
    const s = await sell({
      rows: [{ qty: 6, at: minutesAgo(60), pack: null, billed: 5 }],
      out: OUT,
      packNow: null,
    });
    await s.driver(2);
    expect([await s.credited(), await s.shelf()]).toEqual([0, 50]);
  });

  it("a row with no delivered stamp is read the same: 24 pieces back are one pack, 5.00", async () => {
    const s = await sell({
      rows: [{ qty: 6, at: minutesAgo(60), pack: 24, stamped: 0 }],
      out: OUT,
      packNow: null,
    });
    await s.record(24);
    expect([await s.credited(), await s.shelf()]).toEqual([5, 72]);
  });

  it.each([24, 120])(
    "6 packs sold, the pack cleared, then billed: %i pieces back are not taken as never billed",
    async (pieces) => {
      const s = await sell({
        rows: [{ qty: 6, at: minutesAgo(10), pack: null }],
        out: [{ pieces: 144, at: minutesAgo(10) }],
        packNow: null,
      });
      await s.record(pieces);
      expect([await s.credited(), await s.shelf()]).toEqual([30, 100 - 144 + pieces]);
    },
  );

  it("one pack back, then a memo for the other 5 units: 30.00 in all", async () => {
    const s = await sell(merged(24));
    await s.record(24);
    await s.memo(5);
    expect(await s.credited()).toBe(30);
  });

  it("a new order keeps the singles and the packs on two rows: 24 pieces back are the pack, 5.00", async () => {
    const s = await sell({
      rows: [
        { qty: 4, at: minutesAgo(60), pack: 24 },
        { qty: 2, at: minutesAgo(10), pack: 24 },
      ],
      out: OUT,
      packNow: 24,
    });
    await s.record(24);
    expect([await s.credited(), await s.shelf()]).toEqual([5, 72]);
  });

  it("6 singles, then 23 more pieces handed over and not billed, is no such row: 6 back are 30.00", async () => {
    const s = await sell({
      rows: [{ qty: 6, at: minutesAgo(60), pack: 24 }],
      out: [
        { pieces: 6, at: minutesAgo(60) },
        { pieces: 23, at: minutesAgo(10) },
      ],
      packNow: null,
    });
    await s.record(6);
    expect([await s.credited(), await s.shelf()]).toEqual([30, 77]);
  });

  it("40 singles handed over and 6 billed is no such row: 34 back credit nothing", async () => {
    const s = await sell({
      rows: [{ qty: 40, at: minutesAgo(60), pack: null, billed: 6 }],
      out: [{ pieces: 40, at: minutesAgo(60) }],
      packNow: null,
      neverPacked: true,
    });
    await s.record(34);
    expect([await s.credited(), await s.shelf()]).toEqual([0, 94]);
  });
});
