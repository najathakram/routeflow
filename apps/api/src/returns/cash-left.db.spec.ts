/**
 * W-3361 PR 1a on real Postgres: undoing a return whose credit was paid out. The credit is taken back and the money that left
 * goes on one new invoice, on both screens (INLINE: POST /inline-returns/:id/cancel, STANDARD: POST /returns/:id/undo).
 *
 * Fixture: 6 of product P at $2.00, delivered, one PAID invoice of $12.00; all 6 come back, so the credit is $12.00.
 * Runs only under `npm run local:test:db`. Throwaway `qa-w3361-*` tenants (assertTestTenant); acme placeholders.
 */
import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { BookkeepingService } from "../bookkeeping/bookkeeping.service";
import { IdempotencyService } from "../common/idempotency.service";
import { fetchAccrualNetSales } from "../common/invoiced-sales";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { buildAccountStatement } from "../customers/account-statement";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { voidInvoiceAndAuditInTx } from "../invoices/invoice-void-tx";
import { COUNTER_DEFAULT_REGISTER } from "@routeflow/pricing";
import { readWindowFacts } from "../orders/counter-sale/day-close/day-close-facts";
import { PrismaService } from "../prisma/prisma.service";
import { decideRefund, recordRefund } from "../refunds/refund-writer";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { InlineReturnsService } from "./inline-returns.service";
import { ReturnUndoService } from "./return-undo";
import { ReturnsService } from "./returns.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
type Kind = "INLINE" | "STANDARD";
type SeedOpts = {
  walkIn?: boolean;
  other?: number;
  taxRate?: number;
  delivered?: number;
  boxed?: boolean;
};
const ALL_TIME = { gte: new Date("2000-01-01"), lte: new Date("2100-01-01") };

describeDb("W-3361 PR 1a: undo after the credit was paid out — real Postgres", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let mod: any;
  let inline: any;
  let seq = 0;
  const emitInvoiceUpdated = jest.fn();
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const gateway: any = new Proxy({ emitInvoiceUpdated } as any, {
      get: (t, k) => (k in t ? t[k] : k === "then" || typeof k === "symbol" ? undefined : () => {}),
    });
    mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        ReturnsService,
        ReturnUndoService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        NumberingService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: async () => true } },
        { provide: RouteFlowGateway, useValue: gateway },
      ],
    }).compile();
    const config: any = { get: async () => null, getAll: async () => ({}) };
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway,
      ledger: mod.get(RegulatedLedgerService),
      creditNotes: mod.get(CreditNotesService),
      numbering: mod.get(NumberingService),
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(prisma, config),
      idempotency: new IdempotencyService(),
    });
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      for (const model of [
        "commissionAccrual",
        "agentAssignment",
        "salesAgentRate",
        "salesAgent",
        "customerRefund",
        "stockMovement",
        "invoicePayment",
        "returnParkedRestock",
        "orderCreditNote",
        "returnItem",
        "return",
        "creditNoteItem",
        "creditNote",
        "invoiceItem",
        "invoice",
        "orderReviewFlag",
        "orderItem",
        "order",
        "product",
        "customer",
        "auditLog",
        "user",
      ])
        await (prisma as any)[model].deleteMany(where).catch(() => undefined);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma?.$disconnect();
  }, 120_000);

  async function seed(opts: SeedOpts = {}) {
    const slug = assertTestTenant(`qa-w3361-${RUN}-${++seq}`, "cash-left.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    tenantIds.push(tenantId);
    const user = async (tag: string, role: "TENANT_ADMIN" | "CUSTOMER") =>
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
    const adminId = await user("a", "TENANT_ADMIN");
    const customer = await prisma.customer.create({
      data: {
        userId: await user("c", "CUSTOMER"),
        businessName: "Acme Retail",
        contactName: "Acme",
        isWalkIn: !!opts.walkIn,
        tenantId,
      },
    });
    const agent = await prisma.salesAgent.create({ data: { tenantId, name: "Acme agent" } });
    const effectiveFrom = new Date("2020-01-01");
    await prisma.salesAgentRate.create({
      data: { tenantId, agentId: agent.id, ratePct: 10, effectiveFrom },
    });
    await prisma.agentAssignment.create({
      data: { tenantId, agentId: agent.id, customerId: customer.id, effectiveFrom },
    });
    const rate = opts.taxRate ?? 0;
    // Boxed: 2 boxes of 12 and 6 pieces at $24.00 a box, as the order page saves such a line.
    const pack = opts.boxed ? { boxes: 2, pieces: 6, unitsPerBox: 12 } : {};
    const [sold, price, goods] = opts.boxed ? [30, 24, 60] : [6, 2, 12];
    const tax = goods * rate;
    const product = await prisma.product.create({
      data: {
        tenantId,
        name: `Acme widget ${slug}`,
        unit: opts.boxed ? "Box" : "each",
        pricePerUnit: price,
        ...(opts.boxed ? { unitsPerBox: 12 } : {}),
      },
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-${slug}`,
        subtotal: goods,
        tax,
        total: goods + tax,
        status: "DELIVERED",
      },
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        name: product.name,
        position: 0,
        qty: opts.delivered ?? sold,
        deliveredQty: opts.delivered ?? sold,
        unitPrice: price,
        subtotal: goods,
        ...pack,
      },
    });
    const bill = (tag: string, amount: number, orderId: string | null) =>
      prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId,
          invoiceNumber: `${tag}-${slug}`,
          status: "SENT",
          subtotal: amount,
          taxAmount: orderId ? tax : 0,
          total: amount + (orderId ? tax : 0),
        },
      });
    const invoice = await bill("I", goods, order.id);
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        orderItemId: line.id,
        productId: product.id,
        description: "Acme widget",
        qty: sold,
        unitPrice: price,
        subtotal: goods,
        taxRate: rate,
        ...pack,
      },
    });
    await prisma.invoicePayment.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        amount: goods + tax,
        method: "CASH",
        status: "PAID",
        paidAt: new Date(),
      },
    });
    await prisma.invoice.update({ where: { id: invoice.id }, data: { status: "PAID" } });
    const other = opts.other ? await bill("O", opts.other, null) : null;
    const admin: any = { sub: adminId, username: "a", role: "TENANT_ADMIN", tenantId };
    return { tenantId, admin, customer, product, order, line, invoice, other };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;
  const as = <T>(s: Seed, fn: () => Promise<T>) => ctx.run(s.tenantId, fn);

  /**
   * Goods come back for store credit (all 6 pieces unless said), each form's own request: "Record return" always sends boxes
   * and pieces, with a placeholder qty of 1 (`buildCaptureRequest`); "Create return" sends the line and its count, a bare qty
   * only for a line without boxes (`lineCountFields`).
   */
  const giveBack = (s: Seed, kind: Kind, qty = 6, boxes?: number): Promise<string> =>
    as(s, async () => {
      if (kind === "INLINE")
        return (
          await inline.capture(
            {
              customerId: s.customer.id,
              orderId: s.order.id,
              preferOrderId: s.order.id,
              items: [{ productId: s.product.id, qty: 1, boxes: boxes ?? 0, pieces: qty }],
              returnKey: randomUUID(),
              resolution: "STORE_CREDIT",
              reason: "EXCESS_ORDER",
            },
            s.admin,
          )
        ).id;
      const returns: any = mod.get(ReturnsService);
      const r = await returns.create(
        {
          customerId: s.customer.id,
          orderId: s.order.id,
          reason: "EXCESS_ORDER",
          items: [
            {
              productId: s.product.id,
              orderItemId: s.line.id,
              ...(boxes === undefined ? { qty } : { boxes, pieces: qty }),
            },
          ],
        },
        s.admin.sub,
        "TENANT_ADMIN",
      );
      await returns.approve(r.id);
      await returns.receive(r.id, s.admin.sub, { restock: true });
      await returns.processRefund(r.id, undefined, s.admin);
      return r.id;
    });
  const memoOf = async (returnId: string) => {
    const r = await prisma.return.findUniqueOrThrow({ where: { id: returnId } });
    return prisma.creditNote.findUniqueOrThrow({ where: { id: r.creditNoteId as string } });
  };
  const payOut = async (s: Seed, returnId: string, amount: number, over: any = {}) => {
    const memo = await memoOf(returnId);
    return as(s, () =>
      recordRefund(prisma, {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        sourceKind: "CREDIT_NOTE",
        sourceId: memo.id,
        amount,
        tender: "CASH",
        registerKey: null,
        reason: "Paid out",
        idempotencyKey: randomUUID(),
        requestedById: s.admin.sub,
        threshold: 0,
        selfApprove: true,
        ...over,
      }),
    );
  };
  /** The press itself: `shown` is the paid-out amount the page had on screen (undefined = an old page). */
  const press = (s: Seed, kind: Kind, id: string, shown?: number, user: any = s.admin) =>
    as<any>(s, () =>
      kind === "INLINE"
        ? inline.cancel(id, user, shown)
        : mod.get(ReturnUndoService).undo(id, user, shown),
    );
  /** What a person does: the page reads the preview, then sends what it showed. */
  const undo = async (s: Seed, kind: Kind, id: string): Promise<any> =>
    press(s, kind, id, (await previewCash(s, kind, id))?.amount ?? 0);
  const previewCash = async (s: Seed, kind: Kind, id: string) => {
    const noteId = (await memoOf(id)).id;
    return as(s, async () =>
      kind === "INLINE"
        ? (await mod.get(CreditNotesService).voidPreview(noteId)).cash
        : (await mod.get(ReturnUndoService).preview(id)).cash,
    );
  };
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: any) => ({ status: e.getStatus?.(), code: e.getResponse?.().code, message: e.message }),
    );
  /** The invoices this change writes: no order, one line per return. */
  const cashInvoices = (s: Seed) =>
    prisma.invoice.findMany({
      where: { tenantId: s.tenantId, items: { some: { systemKind: "NSF_FEE" } } },
      include: { items: true },
    });
  /** What the customer owes: invoices less payments less open credit. */
  async function owes(s: Seed) {
    const where = { tenantId: s.tenantId, status: { not: "VOID" as const } };
    const invoices = await prisma.invoice.findMany({ where, include: { payments: true } });
    const notes = await prisma.creditNote.findMany({ where });
    const cents =
      invoices.reduce(
        (n, i) =>
          n +
          Number(i.total) -
          i.payments.filter((p) => p.status !== "VOID").reduce((a, p) => a + Number(p.amount), 0),
        0,
      ) - notes.reduce((n, c) => n + Number(c.amount) - Number(c.amountUsed), 0);
    return cents.toFixed(2);
  }
  const shelf = async (s: Seed) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id: s.product.id } })).currentStock);

  describe.each<Kind>(["INLINE", "STANDARD"])("%s", (kind) => {
    it("all 12.00 paid out in cash: the undo saves and 12.00 is owed on one new invoice", async () => {
      const s = await seed();
      const before = await shelf(s);
      const id = await giveBack(s, kind);
      expect(await owes(s)).toBe("-12.00");
      await payOut(s, id, 12);
      expect(await owes(s)).toBe("0.00");
      const memo = await memoOf(id);
      emitInvoiceUpdated.mockClear();
      const said = await undo(s, kind, id).catch((e) => e.getResponse?.() ?? e);
      expect(said).toMatchObject({ status: "CANCELLED", cashInvoice: { amount: 12 } });
      expect(await owes(s)).toBe("12.00");
      expect(await shelf(s)).toBe(before);
      const [bill, ...more] = await cashInvoices(s);
      expect(more).toEqual([]);
      expect(said.cashInvoice).toMatchObject({ id: bill.id, invoiceNumber: bill.invoiceNumber });
      expect(bill).toMatchObject({ status: "SENT", orderId: null, feeForPaymentId: null });
      expect([bill.subtotal, bill.taxAmount, bill.total].map(Number)).toEqual([12, 0, 12]);
      expect(bill.items.map((i) => i.description)).toEqual([
        expect.stringMatching(
          /^Cash paid out on [A-Z][a-z]{2} \d{1,2} for \S+\. The goods are not back\.$/,
        ),
      ]);
      expect(emitInvoiceUpdated).toHaveBeenCalledTimes(1);
      const old = await prisma.creditNote.findUniqueOrThrow({ where: { id: memo.id } });
      expect([old.status, Number(old.amountUsed)]).toEqual(["VOID", 0]);
      const refund = await prisma.customerRefund.findFirstOrThrow({
        where: { tenantId: s.tenantId },
      });
      const own = await prisma.creditNote.findUniqueOrThrow({
        where: { id: refund.creditNoteId as string },
      });
      expect(own).toMatchObject({
        status: "APPLIED",
        reason: expect.stringMatching(/^Cash paid out for /),
      });
      expect([own.amount, own.amountUsed, refund.amount].map(Number)).toEqual([12, 12, 12]);
      const audits = await prisma.auditLog.findMany({
        where: { tenantId: s.tenantId, action: "refund.moved" },
      });
      expect(audits).toHaveLength(1);
      for (const ref of [old.id, own.id, id, bill.id, bill.invoiceNumber])
        expect(JSON.stringify(audits[0])).toContain(ref);
    });

    /** Refused, and nothing written: no invoice, the return and the shelf as they were. */
    const refusedClean = async (s: Seed, id: string, p: Promise<unknown>, code: string) => {
      const at = [await owes(s), await shelf(s)];
      expect(await refusal(p)).toMatchObject({
        status: code === "RETURN_CANCEL_RETRY" ? 409 : 400,
        code,
      });
      expect(await cashInvoices(s)).toEqual([]);
      expect([await owes(s), await shelf(s)]).toEqual(at);
      expect((await prisma.return.findUniqueOrThrow({ where: { id } })).status).toBe("REFUNDED");
    };

    it("a: paid out after the page was read: asks to try again, and the next press says 12.00", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      const shown = (await previewCash(s, kind, id))?.amount ?? 0;
      await payOut(s, id, 12);
      await refusedClean(s, id, press(s, kind, id, shown), "RETURN_CANCEL_RETRY");
      expect((await undo(s, kind, id)).cashInvoice.amount).toBe(12);
      expect(await owes(s)).toBe("12.00");
    });

    it("b: 5.00 shown, then the other 7.00 leaves too: asks to try again", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      await payOut(s, id, 5);
      const shown = (await previewCash(s, kind, id))!.amount;
      await payOut(s, id, 7);
      await refusedClean(s, id, press(s, kind, id, shown), "RETURN_CANCEL_RETRY");
      expect((await undo(s, kind, id)).cashInvoice.amount).toBe(12);
    });

    it("c: an old page sends nothing: refused as before while cash left, saved as before when none did", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      await payOut(s, id, 12);
      await refusedClean(s, id, press(s, kind, id), "RETURN_CREDIT_CONSUMED");
      const plain = await seed();
      const other = await giveBack(plain, kind);
      expect(await press(plain, kind, other)).toMatchObject({ status: "CANCELLED" });
      expect(await owes(plain)).toBe("0.00");
    });

    it("an operator with ORDERS only", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      const slug = `op-${randomUUID().slice(0, 8)}`;
      const row = await prisma.user.create({
        data: {
          email: `${slug}@example.invalid`,
          username: slug,
          role: "OPERATOR",
          tenantId: s.tenantId,
          deniedPermissionGroups: ["FINANCE"],
        },
      });
      const user = { ...s.admin, sub: row.id, role: "OPERATOR" };
      await payOut(s, id, 12);
      for (const shown of [12, 0, undefined])
        await refusedClean(s, id, press(s, kind, id, shown, user), "RETURN_CREDIT_CONSUMED");
      await prisma.user.update({ where: { id: row.id }, data: { deniedPermissionGroups: [] } });
      expect((await press(s, kind, id, 12, user)).cashInvoice.amount).toBe(12);
    });

    it("two pay-outs on two days: a line for each, with its own day and amount", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      await payOut(s, id, 5);
      await payOut(s, id, 7);
      for (const [amount, day] of [
        [5, "20"],
        [7, "22"],
      ] as const)
        await prisma.customerRefund.updateMany({
          where: { tenantId: s.tenantId, amount },
          data: { refundedAt: new Date(`2026-12-${day}T18:00:00Z`) },
        });
      await undo(s, kind, id);
      const [bill, ...more] = await cashInvoices(s);
      expect(more).toEqual([]);
      const lines = [...bill.items].sort((a, b) => a.position! - b.position!);
      expect(lines.map((l) => [l.description.slice(0, 23), Number(l.subtotal)])).toEqual([
        ["Cash paid out on Dec 20", 5],
        ["Cash paid out on Dec 22", 7],
      ]);
      expect(Number(bill.total)).toBe(12);
    });

    it("pressed again after a lost answer: already undone, and it names the invoice", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      await payOut(s, id, 12);
      const { cashInvoice } = await undo(s, kind, id);
      const again: any = await press(s, kind, id, 12).catch((e) => e.getResponse());
      expect(again).toMatchObject({
        message: expect.stringMatching(/already cancelled/),
        cashInvoice, // its own: other businesses have the same return number
      });
      expect(await cashInvoices(s)).toHaveLength(1);
    });

    it.each([
      { said: "1 box", boxes: 1, pieces: 0, back: 12, credit: 24 },
      { said: "1 box and 6 pieces", boxes: 1, pieces: 6, back: 18, credit: 36 },
    ])("a line sold in boxes, $said back, paid out, undone: $credit owed", async (c) => {
      const s = await seed({ boxed: true });
      const before = await shelf(s);
      const id = await giveBack(s, kind, c.pieces, c.boxes);
      expect([Number((await memoOf(id)).amount), await shelf(s)]).toEqual([
        c.credit,
        before + c.back,
      ]);
      await payOut(s, id, c.credit);
      expect(await previewCash(s, kind, id)).toMatchObject({
        amount: c.credit,
        overCredited: false,
      });
      expect((await undo(s, kind, id)).cashInvoice.amount).toBe(c.credit);
      expect([await owes(s), await shelf(s)]).toEqual([c.credit.toFixed(2), before]);
      // The same goods come back a second time, and that return is undone too.
      const again = await giveBack(s, kind, c.pieces, c.boxes);
      expect(await owes(s)).toBe("0.00");
      await undo(s, kind, again);
      expect([await owes(s), await shelf(s)]).toEqual([c.credit.toFixed(2), before]);
    });

    it("the page is told before the press", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      expect(await previewCash(s, kind, id)).toBeNull();
      await payOut(s, id, 12);
      expect(await previewCash(s, kind, id)).toMatchObject({
        amount: 12,
        inCash: true,
        canBill: true,
      });
    });

    it("5.00 of the 12.00 paid out: 5.00 is billed, the other 7.00 is taken back", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      await payOut(s, id, 5);
      await undo(s, kind, id);
      expect((await cashInvoices(s)).map((i) => Number(i.total))).toEqual([5]);
      expect(await owes(s)).toBe("5.00");
    });

    it("5.00 used on another invoice and 7.00 paid out: that invoice owes its 5.00 again, 7.00 is billed", async () => {
      const s = await seed({ other: 5 });
      const id = await giveBack(s, kind);
      const memo = await memoOf(id);
      const otherId = s.other!.id;
      if (Number(memo.amountUsed) === 0)
        await as(s, () =>
          mod
            .get(CreditNotesService)
            .applyToInvoice(memo.id, otherId, { via: "STAFF", userId: s.admin.sub }, 5),
        );
      await payOut(s, id, 7);
      expect(await owes(s)).toBe("0.00");
      await undo(s, kind, id);
      expect((await cashInvoices(s)).map((i) => Number(i.total))).toEqual([7]);
      expect(
        await prisma.invoicePayment.count({ where: { invoiceId: otherId, status: "PAID" } }),
      ).toBe(0);
      expect(await owes(s)).toBe("12.00");
    });

    it("a check: the line doesn't say cash", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      await payOut(s, id, 12, { tender: "CHECK", reference: "1042" });
      expect(await previewCash(s, kind, id)).toMatchObject({ inCash: false });
      await undo(s, kind, id);
      expect((await cashInvoices(s))[0].items[0].description).toMatch(/^Credit paid out on /);
    });

    it("the goods come back again: a new 12.00 credit, balance 0", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      await payOut(s, id, 12);
      await undo(s, kind, id);
      const again = await giveBack(s, kind);
      expect(Number((await memoOf(again)).amount)).toBe(12);
      expect(await owes(s)).toBe("0.00");
    });

    it("undo pressed twice at once: one invoice", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      await payOut(s, id, 12);
      await Promise.all([refusal(press(s, kind, id, 12)), refusal(press(s, kind, id, 12))]);
      expect(await cashInvoices(s)).toHaveLength(1);
      expect(await owes(s)).toBe("12.00");
    });

    it("undo and pay-out at the same moment: one of them or both, and the balance is the cash that left", async () => {
      for (let i = 0; i < 5; i++) {
        const s = await seed();
        const id = await giveBack(s, kind);
        await Promise.all([refusal(press(s, kind, id, 12 * (i % 2))), refusal(payOut(s, id, 12))]);
        const out = await prisma.customerRefund.count({
          where: { tenantId: s.tenantId, status: "PAID" },
        });
        const undone =
          (await prisma.return.findUniqueOrThrow({ where: { id } })).status === "CANCELLED";
        expect((await cashInvoices(s)).length).toBe(undone ? out : 0);
        expect(await owes(s)).toBe(undone && out ? "12.00" : "0.00");
      }
    });

    it("a pay-out still waiting for approval: undone with no invoice, and it can't be approved after", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      const asked: any = await payOut(s, id, 12, { selfApprove: false });
      await undo(s, kind, id);
      expect(await cashInvoices(s)).toEqual([]);
      const row = await prisma.customerRefund.findFirstOrThrow({ where: { tenantId: s.tenantId } });
      expect([row.status, asked.status ?? row.status]).toEqual(["REQUESTED", "REQUESTED"]);
      const late = await refusal(
        as(s, () =>
          decideRefund(prisma, {
            tenantId: s.tenantId,
            refundId: row.id,
            decision: "APPROVE",
            decidedById: s.admin.sub,
            reason: "ok",
          } as any),
        ),
      );
      expect(late).not.toBeNull();
      expect(await owes(s)).toBe("0.00");
    });

    it("use nothing explains: refused as before, nothing written", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      await payOut(s, id, 5);
      const memo = await memoOf(id);
      await prisma.creditNote.update({ where: { id: memo.id }, data: { amountUsed: 8 } });
      expect(await previewCash(s, kind, id)).toBeNull();
      expect(await refusal(undo(s, kind, id))).toMatchObject({
        status: 400,
        code: "RETURN_CREDIT_CONSUMED",
      });
      expect(await cashInvoices(s)).toEqual([]);
      expect(Number((await memoOf(id)).amountUsed)).toBe(8);
    });

    it("nobody to bill: refused with the amount, nothing written", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      await payOut(s, id, 12);
      await prisma.customer.update({ where: { id: s.customer.id }, data: { isWalkIn: true } });
      expect(await previewCash(s, kind, id)).toMatchObject({ amount: 12, canBill: false });
      expect(await refusal(undo(s, kind, id))).toMatchObject({
        status: 400,
        code: "RETURN_CREDIT_CONSUMED",
        message: expect.stringContaining("$12.00"),
      });
      expect(await cashInvoices(s)).toEqual([]);
      expect((await prisma.return.findUniqueOrThrow({ where: { id } })).status).not.toBe(
        "CANCELLED",
      );
    });

    it("refund history and the statement show the 12.00 once, and the day it left keeps its figures", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      await payOut(s, id, 12, { registerKey: COUNTER_DEFAULT_REGISTER });
      const books: any = Object.assign(Object.create(BookkeepingService.prototype), { prisma });
      const read = () =>
        as(s, async () => ({
          history: await books.getRefundHistory(),
          statement: await buildAccountStatement(prisma, s.customer, { staff: true }),
          day: await readWindowFacts(prisma.forTenant(), s.tenantId, COUNTER_DEFAULT_REGISTER, {
            start: ALL_TIME.gte,
            end: ALL_TIME.lte,
          }),
        }));
      const before = await read();
      await undo(s, kind, id);
      const after = await read();
      const shown = (h: any) => h.data.map((r: any) => r.amount);
      expect(shown(after.history)).toEqual(shown(before.history));
      expect(shown(after.history)).toEqual([12]);
      expect(after.statement.recentRefunds).toEqual(before.statement.recentRefunds);
      expect(after.statement.recentRefunds).toHaveLength(1);
      expect(after.statement.openInvoices.map((i) => i.unpaid)).toEqual([12]);
      expect([before.day.cashPayouts, after.day.cashPayouts]).toEqual([12, 12]);
    });

    it("voiding the new invoice waives it: nothing owed, the pay-out stays on record", async () => {
      const s = await seed();
      const id = await giveBack(s, kind);
      await payOut(s, id, 12);
      const { cashInvoice } = await undo(s, kind, id);
      const deps: any = {
        creditNotes: mod.get(CreditNotesService),
        commissionEngine: mod.get(CommissionEngineService),
        ledger: mod.get(RegulatedLedgerService),
        rederiveInvoicedQty: async () => undefined,
      };
      await as(s, () =>
        prisma.tenantTransaction((tx: any) =>
          voidInvoiceAndAuditInTx(deps, tx, cashInvoice.id, null, {
            actor: { userId: s.admin.sub, impersonatedBy: null, via: "STAFF" },
            door: "invoice-void",
          }),
        ),
      );
      expect(await owes(s)).toBe("0.00");
      expect(
        await prisma.customerRefund.count({ where: { tenantId: s.tenantId, status: "PAID" } }),
      ).toBe(1);
    });

    it("net sales, tax and commission end where the same undo without cash ends", async () => {
      const figures = async (cash: boolean) => {
        const s = await seed({ taxRate: 0.1 });
        const engine = mod.get(CommissionEngineService);
        await as(s, () => engine.syncInvoiceCommission(s.invoice.id));
        const id = await giveBack(s, kind);
        if (cash) await payOut(s, id, 13.2);
        await undo(s, kind, id);
        const net: any = await as(s, () =>
          fetchAccrualNetSales(prisma as any, s.tenantId, ALL_TIME as any),
        );
        const accruals = await prisma.commissionAccrual.findMany({
          where: { tenantId: s.tenantId },
        });
        const invoices = await prisma.invoice.findMany({
          where: { tenantId: s.tenantId, status: { not: "VOID" } },
        });
        return {
          net: net.net,
          tax: invoices.reduce((n, i) => n + Number(i.taxAmount), 0),
          commission: accruals.reduce((n, a) => n + Number(a.accruedAmount), 0),
          owes: await owes(s),
        };
      };
      const plain = await figures(false);
      expect(plain).toEqual({ net: 12, tax: 1.2, commission: 1.2, owes: "0.00" });
      expect(await figures(true)).toEqual({ ...plain, owes: "13.20" });
    });
  });

  /**
   * 40 handed over, the bill cut to 6 ($12.00). `back`: pieces per return; `paid`: what left of each return's credit (null =
   * all of it); `undo`: which return. `owed`: the right balance, or null where master's stop stays because another return of the
   * sale keeps credit for pieces nobody was billed for.
   */
  describe("40 delivered, 6 billed", () => {
    type Row = {
      back: number[];
      paid: Record<number, number | null>;
      undo: number;
      owed: string | null;
      /** Before the undo: the product gets a box size, or the order line holds such boxes. */
      box?: number;
      lineBox?: number;
    };
    const rows: Row[] = [
      { back: [4, 36], paid: { 1: null }, undo: 1, owed: null },
      { back: [4, 36], paid: { 1: 1 }, undo: 1, owed: null },
      { back: [5, 35], paid: { 1: null }, undo: 1, owed: null },
      { back: [3, 8], paid: { 1: null }, undo: 1, owed: null },
      { back: [2, 2, 36], paid: { 2: null }, undo: 2, owed: null },
      { back: [4, 36], paid: { 0: null, 1: null }, undo: 1, owed: null },
      // The pack of the 4 can't be read any more: refused, never "nobody has too much credit".
      { back: [4, 36], paid: { 1: null }, undo: 1, owed: null, box: 12 },
      { back: [4, 36], paid: { 1: null }, undo: 1, owed: null, lineBox: 1200 },
      { back: [4, 36], paid: { 0: null }, undo: 0, owed: "4.00" },
      { back: [34, 6], paid: { 0: null }, undo: 0, owed: "12.00" },
      { back: [6, 34], paid: { 0: null }, undo: 0, owed: "12.00" },
    ];
    it.each(rows)(
      "$back back, paid out $paid, undo #$undo, box $box $lineBox: $owed",
      async (row) => {
        const s = await seed({ delivered: 40 });
        await prisma.orderItem.updateMany({ where: { orderId: s.order.id }, data: { qty: 6 } });
        const ids: string[] = [];
        for (const [n, qty] of row.back.entries()) {
          ids.push(await giveBack(s, "INLINE", qty));
          if (n in row.paid)
            await payOut(s, ids[n], row.paid[n] ?? Number((await memoOf(ids[n])).amount));
        }
        if (row.box)
          await prisma.product.update({
            where: { id: s.product.id },
            data: { unitsPerBox: row.box },
          });
        if (row.lineBox) {
          const unitsPerBox = row.lineBox;
          await prisma.orderItem.update({ where: { id: s.line.id }, data: { unitsPerBox } });
          await prisma.invoiceItem.updateMany({
            where: { invoiceId: s.invoice.id },
            data: { qty: 6 * unitsPerBox, boxes: 6, pieces: 0, unitsPerBox },
          });
        }
        const id = ids[row.undo];
        const cash = await previewCash(s, "INLINE", id);
        expect(cash).toMatchObject({ canBill: true, overCredited: row.owed === null });
        const at = await owes(s);
        if (row.owed !== null) {
          await undo(s, "INLINE", id);
          return expect(await owes(s)).toBe(row.owed);
        }
        for (const shown of [undefined, cash!.amount])
          expect(await refusal(press(s, "INLINE", id, shown))).toMatchObject({
            status: 400,
            code: "RETURN_CREDIT_CONSUMED",
          });
        expect(await cashInvoices(s)).toEqual([]);
        expect(await owes(s)).toBe(at);
      },
    );
  });
});
