/**
 * B1660 PR-3a: the five quote fields the Credit memo form builds on (carryingOrderId, noProductsReason, leftToCredit,
 * restockDefault, sourceInvoiceNumber), proved against the REAL quote and the REAL capture on Postgres, so "the capture accepts
 * the carrying order" and "leftToCredit is what the capture enforces" are observed, not mirrored.
 *
 * Fixture: an 8% tenant tax rate; each sale is 10 at $10.00. Rows 7 to 9 of the decision's PR-3a list are guards: 7 is here;
 * 8 (price cap) is inline-returns-quote.last-paid-cap.w1316.spec.ts and 9 (sourceOrderId never draws on another sale) is
 * inline-returns-walk-in.spec.ts, both run unchanged before and after this PR.
 *
 * Run via `npm run local:test:db` (compose Postgres) - collected only by jest.db.config.js.
 */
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
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { InlineReturnsService } from "./inline-returns.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const DAY = 86_400_000;

describeDb("B1660 PR-3a - the Credit memo quote fields, real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let quoteService: InlineReturnsQuoteService;
  let inline: any;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(
    `qa-b1660-${run}`,
    "inline-returns-quote.credit-memo.b1660.db.spec.ts",
  );
  let tenantId = "";
  let operatorId = "";
  const orderIds: string[] = [];
  const customerIds: string[] = [];
  const productIds: string[] = [];
  const userIds: string[] = [];
  const invoiceIds: string[] = [];
  let seq = 0;

  const staff = (): JwtPayload =>
    ({
      sub: operatorId,
      username: "operator",
      role: "OPERATOR",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    }) as JwtPayload;

  async function customer(tag: string) {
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
      data: { userId: u.id, businessName: `${tag} acme`, contactName: "B1660 Tester", tenantId },
    });
    customerIds.push(c.id);
    return c.id;
  }

  async function product(tag: string) {
    const p = await raw.product.create({
      data: {
        name: `${tag} widget ${run} ${++seq}`,
        unit: "each",
        pricePerUnit: "10.00",
        currentStock: "1000",
        tenantId,
      },
    });
    productIds.push(p.id);
    return p.id;
  }

  async function order(customerId: string, status: string, daysAgo: number) {
    const o = await raw.order.create({
      data: {
        customerId,
        tenantId,
        status: status as any,
        subtotal: "100.00",
        total: "100.00",
        createdAt: new Date(Date.now() - daysAgo * DAY),
      },
    });
    orderIds.push(o.id);
    return o.id;
  }

  /** A SENT invoice of 10 at $10.00 + 8% tax, one line of the product; `orderId` null = an invoice-first sale. */
  async function invoice(
    customerId: string,
    productId: string,
    orderId: string | null,
    daysAgo: number,
  ) {
    const invoiceNumber = `INV-B1660-${run}-${++seq}`;
    const inv = await raw.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId,
        invoiceNumber,
        status: "SENT",
        subtotal: "100.00",
        taxAmount: "8.00",
        total: "108.00",
        issueDate: new Date(Date.now() - daysAgo * DAY),
      },
    });
    invoiceIds.push(inv.id);
    await raw.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: inv.id,
        productId,
        description: "Widget",
        qty: 10,
        unitPrice: "10.00",
        subtotal: "100.00",
        taxRate: "0.08",
      },
    });
    return { id: inv.id, invoiceNumber };
  }

  const quote = (customerId: string, productId: string, pieces: number, reason?: string) =>
    tenantCtx.run(tenantId, () =>
      quoteService.quote(
        {
          customerId,
          items: [{ productId, boxes: 0, pieces, ...(reason ? { reason } : {}) }],
        } as any,
        staff(),
        { memoFields: true }, // the Credit memo door asks for the five fields; the gated quote does not
      ),
    ) as Promise<any>;

  /** The quote as the Credit memo route serves it (InlineReturnsService.quote, door "credit-memo"): also carries headroomRefusal. */
  const doorQuote = (customerId: string, productId: string, pieces: number) =>
    tenantCtx.run(tenantId, () =>
      inline.quote(
        { customerId, items: [{ productId, boxes: 0, pieces }] } as any,
        staff(),
        "credit-memo",
      ),
    ) as Promise<any>;

  const capture = (
    customerId: string,
    orderId: string,
    productId: string,
    pieces: number,
    extra: Record<string, unknown> = {},
  ) =>
    tenantCtx.run(tenantId, () =>
      inline.capture(
        {
          customerId,
          orderId,
          returnKey: `b1660-${run}-${++seq}`,
          resolution: "STORE_CREDIT",
          items: [{ productId, boxes: 0, pieces, ...extra }],
        },
        staff(),
        "credit-memo",
      ),
    );

  /** The capture's own per-line check (read-only), for a take of `pieces` on one source line. */
  const captureAllows = (sourceInvoiceItemId: string, pieces: number, subtotal = 0) =>
    tenantCtx
      .run(tenantId, () =>
        inline.assertWithinLineHeadroom(
          prisma.forTenant(),
          [{ sourceInvoiceItemId, pieces, subtotal }],
          { readOnly: true },
        ),
      )
      .then(
        () => true,
        (e: any) =>
          e?.response?.code === "RETURN_REFUND_OVER_LINE_HEADROOM" ? false : Promise.reject(e),
      );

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
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway: { emitCreditNoteCreated: jest.fn() },
      ledger,
      creditNotes,
      numbering,
      // the memo door never asks; a call here would be the regression
      addonService: { hasAddon: jest.fn(async () => false) },
      quoteService,
      idempotency,
    });

    tenantId = (await raw.tenant.create({ data: { slug, name: `B1660 ${slug}` } })).id;
    const op = await raw.user.create({
      data: {
        email: `b1660-op-${run}@example.test`,
        username: `b1660-op-${run}`,
        role: "OPERATOR",
        tenantId,
      },
    });
    userIds.push(op.id);
    operatorId = op.id;
    await raw.systemConfig.create({ data: { tenantId, key: "settings.taxRate", value: "8" } });
  }, 120_000);

  afterAll(async () => {
    await raw.orderCreditNote.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.returnItem.deleteMany({ where: { return: { orderId: { in: orderIds } } } });
    await raw.return.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.creditNoteItem.deleteMany({ where: { creditNote: { tenantId } } });
    await raw.invoicePayment.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
    await raw.creditNote.deleteMany({ where: { tenantId } });
    await raw.stockMovement.deleteMany({ where: { productId: { in: productIds } } });
    await raw.invoiceItem.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
    await raw.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await raw.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.order.deleteMany({ where: { id: { in: orderIds } } });
    await raw.customer.deleteMany({ where: { id: { in: customerIds } } });
    await raw.user.deleteMany({ where: { id: { in: userIds } } });
    await raw.product.deleteMany({ where: { id: { in: productIds } } });
    await raw.systemConfig.deleteMany({ where: { tenantId } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
    await raw.$disconnect();
    await pool.end();
  }, 120_000);

  it("tests 1, 4 and 10: carryingOrderId is the order of the first matched sale line, each line carries sourceInvoiceNumber, and the capture accepts that order", async () => {
    const c = await customer("t1");
    const p = await product("t1");
    const older = await order(c, "CONFIRMED", 20);
    await invoice(c, p, older, 20);
    const newer = await order(c, "CONFIRMED", 5);
    const inv = await invoice(c, p, newer, 5);
    // the customer's NEWEST live order has no sale of this product: the first matched sale's order must still win (test 1 vs 2)
    await order(c, "CONFIRMED", 1);

    const q = await quote(c, p, 3);
    expect(q.chunks[0].sourceOrderId).toBe(newer);
    expect(q.carryingOrderId).toBe(newer);
    expect(q.noProductsReason).toBeNull();
    expect(q.chunks[0].sourceInvoiceNumber).toBe(inv.invoiceNumber);
    expect(q.productBreakdown[p].chunks[0].sourceInvoiceNumber).toBe(inv.invoiceNumber);

    const ret = await capture(c, q.carryingOrderId, p, 3);
    expect(ret?.ret?.orderId ?? ret?.orderId).toBe(newer);
    expect(inline.addonService.hasAddon).not.toHaveBeenCalled();
  }, 90_000);

  it("tests 2 and 4: nothing matched -> the customer's newest live order (a newer cancelled one is skipped), and the capture accepts it", async () => {
    const c = await customer("t2");
    const p = await product("t2");
    const live = await order(c, "CONFIRMED", 9);
    await order(c, "CANCELLED", 2);

    const q = await quote(c, p, 2);
    expect(q.chunks.every((ch: any) => ch.sourceOrderId == null)).toBe(true);
    expect(q.carryingOrderId).toBe(live);
    expect(q.noProductsReason).toBeNull();

    const ret = await capture(c, q.carryingOrderId, p, 2);
    expect(ret?.ret?.orderId ?? ret?.orderId).toBe(live);
  }, 90_000);

  it("test 3: customer with no order: carryingOrderId null, and noProductsReason says which (NO_SALES, ORDERLESS_INVOICES)", async () => {
    const p = await product("t3");
    const none = await customer("t3-none");
    const a = await quote(none, p, 1);
    expect({ carryingOrderId: a.carryingOrderId, reason: a.noProductsReason }).toEqual({
      carryingOrderId: null,
      reason: "NO_SALES",
    });

    // SA condition 3: the memo door's response always carries all five keys (null where there is no value, never missing)
    const memo = await tenantCtx.run(tenantId, () =>
      inline.quote(
        { customerId: none, items: [{ productId: p, boxes: 0, pieces: 1 }] },
        staff(),
        "credit-memo",
      ),
    );
    expect(memo).toHaveProperty("carryingOrderId", null);
    expect(memo).toHaveProperty("noProductsReason", "NO_SALES");
    expect(memo.chunks.length).toBeGreaterThan(0);
    for (const ch of [
      ...memo.chunks,
      ...Object.values<any>(memo.productBreakdown).flatMap((b) => b.chunks),
    ]) {
      expect(ch).toHaveProperty("sourceInvoiceNumber");
      expect(ch).toHaveProperty("leftToCredit");
      expect(ch).toHaveProperty("restockDefault");
    }

    const invoiceFirst = await customer("t3-inv");
    await invoice(invoiceFirst, p, null, 3);
    const b = await quote(invoiceFirst, p, 1);
    expect({ carryingOrderId: b.carryingOrderId, reason: b.noProductsReason }).toEqual({
      carryingOrderId: null,
      reason: "ORDERLESS_INVOICES",
    });

    // SA L1: only invoices with NO order count as orderless. A customer whose only order is cancelled, with an invoice on it,
    // has no products to credit (NO_SALES), not "invoices with no stock behind them".
    const cancelledOnly = await customer("t3-cancelled");
    const cancelled = await order(cancelledOnly, "CANCELLED", 6);
    await invoice(cancelledOnly, p, cancelled, 6);
    const d = await quote(cancelledOnly, p, 1);
    expect({ carryingOrderId: d.carryingOrderId, reason: d.noProductsReason }).toEqual({
      carryingOrderId: null,
      reason: "NO_SALES",
    });
  }, 90_000);

  it("SA 02:12Z #1: the memo quote accepts items [] and still answers carryingOrderId and noProductsReason", async () => {
    const none = await customer("t3b-none");
    const live = await customer("t3b-live");
    const o = await order(live, "CONFIRMED", 2);
    const empty = (customerId: string) =>
      tenantCtx.run(tenantId, () =>
        inline.quote({ customerId, items: [] }, staff(), "credit-memo"),
      ) as Promise<any>;
    const a = await empty(none);
    expect({ id: a.carryingOrderId, reason: a.noProductsReason, chunks: a.chunks }).toEqual({
      id: null,
      reason: "NO_SALES",
      chunks: [],
    });
    const b = await empty(live);
    expect({ id: b.carryingOrderId, reason: b.noProductsReason }).toEqual({
      id: o,
      reason: null,
    });
  }, 90_000);

  it("test 5 (L-425): leftToCredit per line equals what the capture enforces for the same line; 0 when fully credited", async () => {
    const c = await customer("t5");
    const p = await product("t5");
    const o = await order(c, "CONFIRMED", 4);
    const inv = await invoice(c, p, o, 4);
    await capture(c, o, p, 4);

    const q = await quote(c, p, 1);
    const line = q.chunks.find((ch: any) => ch.sourceInvoiceItemId);
    expect(line.leftToCredit).toBe(6);
    expect(await captureAllows(line.sourceInvoiceItemId, 6)).toBe(true);
    expect(await captureAllows(line.sourceInvoiceItemId, 7)).toBe(false);

    // The other door onto the same line: a credit note for the remaining 6 (L-425's second counter). The capture's counter
    // now has 0 left; a chunk on this line must say 0, and the capture refuses 1 more.
    const cn = await raw.creditNote.create({
      data: {
        tenantId,
        customerId: c,
        invoiceId: inv.id,
        creditNoteNumber: `CN-B1660-${run}-${++seq}`,
        amount: "64.80",
        status: "ISSUED",
      },
    });
    await raw.creditNoteItem.create({
      data: {
        tenantId,
        creditNoteId: cn.id,
        invoiceItemId: line.sourceInvoiceItemId,
        qty: 6,
        amount: "60.00",
      },
    });
    const after = await quote(c, p, 1);
    // the pricer still matches the line (it does not read credit notes per line): the field is what warns the form
    const onLine = after.chunks.filter(
      (x: any) => x.sourceInvoiceItemId === line.sourceInvoiceItemId,
    );
    expect(onLine.length).toBeGreaterThan(0);
    for (const ch of onLine) expect(ch.leftToCredit).toBe(0);
    expect(await captureAllows(line.sourceInvoiceItemId, 1, 10)).toBe(false);
  }, 120_000);

  it("test 5b (L-425, money half): a line whose money is used up has leftToCredit 0 though qty is left, and the capture refuses it with its code", async () => {
    const c = await customer("t5b");
    const p = await product("t5b");
    const o = await order(c, "CONFIRMED", 4);
    const inv = await invoice(c, p, o, 4);
    const before = await quote(c, p, 1);
    const line = before.chunks.find((ch: any) => ch.sourceInvoiceItemId);
    expect(line.leftToCredit).toBe(10);

    // Money with NO qty: the whole $100.00, qty 0. Made by hand: master's credit-note writer derives a qty from the amount for
    // a row typed without one (credit-notes.service.ts, SA-1054 A-5), so it cannot make this shape; this pins the money half
    // of leftToCredit on its own. PR-3b's "Just an amount" goes through that writer and so also takes qty.
    const cn = await raw.creditNote.create({
      data: {
        tenantId,
        customerId: c,
        invoiceId: inv.id,
        creditNoteNumber: `CN-B1660-${run}-${++seq}`,
        amount: "100.00",
        status: "ISSUED",
      },
    });
    await raw.creditNoteItem.create({
      data: {
        tenantId,
        creditNoteId: cn.id,
        invoiceItemId: line.sourceInvoiceItemId,
        qty: 0,
        amount: "100.00",
      },
    });
    const after = await quote(c, p, 1);
    const onLine = after.chunks.filter(
      (x: any) => x.sourceInvoiceItemId === line.sourceInvoiceItemId,
    );
    expect(onLine.length).toBeGreaterThan(0);
    for (const ch of onLine) expect(ch.leftToCredit).toBe(0);
    // the capture's own check, with the money of one piece: refused (its qty half alone would have allowed it)
    expect(await captureAllows(line.sourceInvoiceItemId, 1, 0)).toBe(true);
    expect(await captureAllows(line.sourceInvoiceItemId, 1, 10)).toBe(false);
    // and the real capture refuses with the stable code the form maps
    await expect(capture(c, o, p, 1)).rejects.toMatchObject({
      response: { code: "RETURN_REFUND_OVER_LINE_HEADROOM" },
    });
  }, 120_000);

  it("SA 02:12Z #3: the B947 ORDER-POOL refusal: the per-line check passes on the sourced line, the pool refuses, with its code and message, and nothing is written", async () => {
    const c = await customer("t5c");
    const p = await product("t5c");
    const o = await order(c, "CONFIRMED", 8);
    const x = await invoice(c, p, o, 6); // the older invoice of the order
    await invoice(c, p, o, 2); // the newer one: the quote sources the take here (newest first)
    const xLine = await raw.invoiceItem.findFirstOrThrow({ where: { invoiceId: x.id } });
    // the order's own line, so the quote can classify the earlier STANDARD return below
    await raw.orderItem.create({
      data: { tenantId, orderId: o, productId: p, qty: 20, unitPrice: "10.00", subtotal: "200.00" },
    });

    // The pool's room is used up by credit the sourced line (the newer invoice's) cannot see: an item on X's line, and an
    // itemless refund lump on X (a STANDARD return, attributed to the product through its Return) that the pool's fill
    // replays onto the NEXT line with room, the newer invoice's. 20 pieces billed on the order, 10 + 10 credited.
    const itemNote = await raw.creditNote.create({
      data: {
        tenantId,
        customerId: c,
        invoiceId: x.id,
        creditNoteNumber: `CN-B1660-${run}-${++seq}`,
        amount: "100.00",
        status: "ISSUED",
      },
    });
    await raw.creditNoteItem.create({
      data: {
        tenantId,
        creditNoteId: itemNote.id,
        invoiceItemId: xLine.id,
        qty: 10,
        amount: "100.00",
      },
    });
    const lump = await raw.creditNote.create({
      data: {
        tenantId,
        customerId: c,
        invoiceId: x.id,
        creditNoteNumber: `CN-B1660-${run}-${++seq}`,
        amount: "100.00",
        status: "ISSUED",
      },
    });
    await raw.return.create({
      data: {
        tenantId,
        orderId: o,
        customerId: c,
        reason: "EXCESS_ORDER",
        status: "REFUNDED",
        refundMethod: "CREDIT_NOTE",
        refundAmount: "100.00",
        creditNoteId: lump.id,
        items: { create: [{ tenantId, productId: p, qty: 10 }] },
      },
    });

    const q = await quote(c, p, 1);
    const line = q.chunks.find((ch: any) => ch.sourceInvoiceItemId);
    expect(line.sourceInvoiceItemId).not.toBe(xLine.id);
    // W-3008: leftToCredit counts over the whole order, as the pool does: nothing is left (it said 10, and the save refused).
    // The whole capture check (per line, then the pool, then the order room) refuses the take: that refusal is the pool's.
    expect(line.leftToCredit).toBe(0);
    expect(await captureAllows(line.sourceInvoiceItemId, 1, 10)).toBe(false);

    const counts = async () => ({
      returns: await raw.return.count({ where: { orderId: o } }),
      returnItems: await raw.returnItem.count({ where: { return: { orderId: o } } }),
      notes: await raw.creditNote.count({ where: { tenantId, customerId: c } }),
      movements: await raw.stockMovement.count({ where: { productId: p } }),
    });
    const before = await counts();
    const err: any = await capture(c, o, p, 1).catch((e) => e);
    expect(err?.getResponse?.()).toMatchObject({ code: "RETURN_REFUND_OVER_LINE_HEADROOM" });
    expect(err.getResponse().message).toMatch(/order's invoice lines/);
    expect(err.getResponse().message).not.toMatch(/more than the invoice line is worth/);
    expect(await counts()).toEqual(before); // the refusal wrote nothing
  }, 120_000);

  it("PR-3c (plan-w1504 lens ruling): a line with only PART of its money left gives that part; then the memo quote's headroomRefusal is the capture's 409 body", async () => {
    const c = await customer("t5c");
    const p = await product("t5c");
    const o = await order(c, "CONFIRMED", 4);
    const inv = await invoice(c, p, o, 4);
    const before = await doorQuote(c, p, 10);
    const line = before.chunks.find((ch: any) => ch.sourceInvoiceItemId);
    expect(line.leftToCredit).toBe(10);
    expect(before.headroomRefusal).toBeNull();

    // $60 of the line's $100 used by an amount-only credit (PR-3b writes money with no qty)
    const cn = await raw.creditNote.create({
      data: {
        tenantId,
        customerId: c,
        invoiceId: inv.id,
        creditNoteNumber: `CN-B1660-${run}-${++seq}`,
        amount: "60.00",
        status: "ISSUED",
      },
    });
    await raw.creditNoteItem.create({
      data: {
        tenantId,
        creditNoteId: cn.id,
        invoiceItemId: line.sourceInvoiceItemId,
        qty: 0,
        amount: "60.00",
      },
    });

    // W-3008: all 10 back credits the $40 left and the whole $8 tax, and the quote says so (it refused)
    const all = await doorQuote(c, p, 10);
    expect(all).toMatchObject({ total: 48, alreadyCredited: 60, headroomRefusal: null });
    // a take that fits is null, and the capture takes it
    expect((await doorQuote(c, p, 4)).headroomRefusal).toBeNull();
    await expect(capture(c, o, p, 4)).resolves.toBeTruthy();
    // nothing left. One helper, two uses: the capture refuses the same take with that very body
    const over = await doorQuote(c, p, 6);
    expect(over.headroomRefusal).toMatchObject({
      code: "RETURN_REFUND_OVER_LINE_HEADROOM",
      productId: p,
      requested: 60,
      remaining: 0,
    });
    const err: any = await capture(c, o, p, 6).catch((e: unknown) => e);
    expect(err.getResponse()).toEqual(over.headroomRefusal);
  }, 120_000);

  it("test 6: restockDefault is true; false for Damaged or Bad quality; false for a never-sold product", async () => {
    const c = await customer("t6");
    const sold = await product("t6-sold");
    const never = await product("t6-never");
    const o = await order(c, "CONFIRMED", 3);
    await invoice(c, sold, o, 3);

    expect((await quote(c, sold, 1)).chunks[0].restockDefault).toBe(true);
    expect((await quote(c, sold, 1, "DAMAGED")).chunks[0].restockDefault).toBe(false);
    expect((await quote(c, sold, 1, "QUALITY_ISSUE")).chunks[0].restockDefault).toBe(false);
    const n = await quote(c, never, 1);
    expect(n.chunks[0].neverSold).toBe(true);
    expect(n.chunks[0].restockDefault).toBe(false);
    expect(n.chunks[0].leftToCredit).toBeNull(); // no source line: null, never 0 (SA read condition 2)
  }, 90_000);

  it("SA condition 4b: a reason changes only restockDefault: totals, tax and per-line prices are identical with and without Damaged", async () => {
    const c = await customer("t6b");
    const p = await product("t6b");
    const o = await order(c, "CONFIRMED", 3);
    await invoice(c, p, o, 3);
    const money = (q: any) => ({
      subtotal: q.subtotal,
      taxAmount: q.taxAmount,
      categoryTax: q.categoryTax,
      total: q.total,
      lines: q.chunks.map((ch: any) => [
        ch.sourceInvoiceItemId,
        ch.pieces,
        ch.unitPrice,
        ch.subtotal,
        ch.taxAmount,
      ]),
    });
    const plain = await quote(c, p, 3);
    const damaged = await quote(c, p, 3, "DAMAGED");
    expect(money(damaged)).toEqual(money(plain));
    expect([plain.chunks[0].restockDefault, damaged.chunks[0].restockDefault]).toEqual([
      true,
      false,
    ]);
  }, 90_000);

  it("test 7 (guard, trap 1): a never-sold product: tax 0, and the capture never restocks it even when the client sends restock true", async () => {
    const c = await customer("t7");
    const sold = await product("t7-sold");
    const never = await product("t7-never");
    const o = await order(c, "CONFIRMED", 3);
    await invoice(c, sold, o, 3);

    const q = await quote(c, never, 2);
    expect(q.chunks[0].neverSold).toBe(true);
    expect(q.taxAmount).toBe(0);
    await capture(c, o, never, 2, { restock: true });
    const rets = await raw.return.findMany({ where: { customerId: c } });
    const items = await raw.returnItem.findMany({
      where: { returnId: { in: rets.map((r) => r.id) } },
    });
    expect(items).toHaveLength(1);
    expect(items[0].restock).toBe(false);
    expect(await raw.stockMovement.count({ where: { productId: never, type: "RETURN" } })).toBe(0);
  }, 90_000);
});
