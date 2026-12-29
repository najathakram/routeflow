/**
 * W-3361 PR 1a on real Postgres: undoing a return whose credit was paid out. The credit is taken back and the money that left
 * goes on one new invoice, on both screens (INLINE: POST /inline-returns/:id/cancel, STANDARD: POST /returns/:id/undo).
 *
 * Fixture: 6 of product P at $2.00, delivered, one PAID invoice of $12.00; all 6 come back, so the credit is $12.00.
 * Runs only under `npm run local:test:db`. Throwaway `qa-w3361-*` tenants (assertTestTenant); acme placeholders.
 */
import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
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
import { InvoicesService } from "../invoices/invoices.service";
import { COUNTER_DEFAULT_REGISTER } from "@routeflow/pricing";
import { OrdersService } from "../orders/orders.service";
import { readWindowFacts } from "../orders/counter-sale/day-close/day-close-facts";
import { PrismaService } from "../prisma/prisma.service";
import { decideRefund, recordRefund } from "../refunds/refund-writer";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { RoutesService } from "../routes/routes.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { InlineReturnsService } from "./inline-returns.service";
import { ReturnUndoService } from "./return-undo";
import type { UndoReturnDto } from "./dto/undo-return.dto";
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
  /** Pieces on the invoice, 6 unless said. */
  sold?: number;
};
const ALL_TIME = { gte: new Date("2000-01-01"), lte: new Date("2100-01-01") };

describeDb("W-3361 PR 1a: undo after the credit was paid out — real Postgres", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let mod: any;
  let inline: any;
  let invoices: any;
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
    invoices = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      gateway,
      creditNotes: mod.get(CreditNotesService),
      ledger: mod.get(RegulatedLedgerService),
      commissionEngine: mod.get(CommissionEngineService),
      numbering: mod.get(NumberingService),
      authority: { can: async () => false },
      logger: new Logger("w3361"),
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
        "advancePayment",
        "returnParkedRestock",
        "orderCreditNote",
        "returnItem",
        "return",
        "creditNoteItem",
        "creditNote",
        "invoiceItem",
        "invoice",
        "orderReviewFlag",
        "orderRevision",
        "orderItem",
        "order",
        "routeRunStop",
        "routeRun",
        "routeStop",
        "route",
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
    const [sold, price, goods] = opts.boxed
      ? [30, 24, 60]
      : [opts.sold ?? 6, 2, 2 * (opts.sold ?? 6)];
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
  /** The press itself: `shown` is what the page sends, or the paid-out amount it had on screen (undefined = an old page). */
  const press = (
    s: Seed,
    kind: Kind,
    id: string,
    shown?: number | UndoReturnDto,
    user: any = s.admin,
  ) => {
    const dto = typeof shown === "object" ? shown : { expectedCash: shown };
    return as<any>(s, () =>
      kind === "INLINE"
        ? inline.cancel(id, user, dto)
        : mod.get(ReturnUndoService).undo(id, user, dto),
    );
  };
  /** What a person does: the page reads the preview, then sends what it showed. */
  const undo = async (s: Seed, kind: Kind, id: string): Promise<any> =>
    press(s, kind, id, (await previewCash(s, kind, id))?.amount ?? 0);
  const previewCash = (s: Seed, kind: Kind, id: string) =>
    as(s, async () =>
      kind === "INLINE"
        ? (await inline.undoPreview(id, s.admin)).cash
        : (await mod.get(ReturnUndoService).preview(id)).cash,
    );
  const voidDeps = (): any => ({
    creditNotes: mod.get(CreditNotesService),
    commissionEngine: mod.get(CommissionEngineService),
    ledger: mod.get(RegulatedLedgerService),
    rederiveInvoicedQty: async () => undefined,
  });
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
      const said = await previewCash(s, kind, id);
      expect([said.amount, said.overCredited ?? false]).toEqual([c.credit, false]);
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
      const consumed = { status: 400, code: "RETURN_CREDIT_CONSUMED" };
      // "Record return" runs the undo to say what it does, so the page has the refusal before the press
      if (kind === "INLINE")
        expect(await refusal(previewCash(s, kind, id))).toMatchObject(consumed);
      else expect(await previewCash(s, kind, id)).toBeNull();
      expect(await refusal(press(s, kind, id, 0))).toMatchObject(consumed);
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
      await as(s, () =>
        prisma.tenantTransaction((tx: any) =>
          voidInvoiceAndAuditInTx(voidDeps(), tx, cashInvoice.id, null, {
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
   * 40 handed over, the bill cut to 6 ($12.00), and no stock booked: the count isn't certain, so nothing is settled. `back`: pieces per return; `paid`: what left of each return's credit (null =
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
        const at = await owes(s);
        if (row.owed !== null) {
          await undo(s, "INLINE", id);
          return expect(await owes(s)).toBe(row.owed);
        }
        const left = await prisma.customerRefund.aggregate({
          where: { creditNoteId: (await memoOf(id)).id },
          _sum: { amount: true },
        });
        for (const asked of [
          () => previewCash(s, "INLINE", id),
          () => press(s, "INLINE", id),
          () => press(s, "INLINE", id, Number(left._sum.amount)),
        ])
          expect(await refusal(asked())).toMatchObject({
            status: 400,
            code: "RETURN_CREDIT_CONSUMED",
          });
        expect(await cashInvoices(s)).toEqual([]);
        expect(await owes(s)).toBe(at);
      },
    );
  });

  /**
   * PR 1a2, "Where should it go?": the person puts the balance on the invoice the goods were sold on. 12 sold at $2.00 on INV-10
   * ($24.00); 6 come back and the $12.00 credit is paid out. The new invoice is still written; INV-10 pays it.
   */
  describe.each<Kind>(["INLINE", "STANDARD"])("%s, the older invoice (1a2)", (kind) => {
    type Pay = {
      amount: number;
      method?: "CASH" | "CHECK" | "ADVANCE";
      status?: "PAID" | "PENDING";
      day?: string;
      groupId?: string;
    };
    /** The invoice's payments, as if they had been entered so. */
    const pay = async (s: Seed, pays: Pay[]) => {
      await prisma.invoicePayment.deleteMany({
        where: { invoiceId: s.invoice.id, method: { not: "CREDIT_NOTE" } },
      });
      for (const [n, p] of pays.entries())
        await prisma.invoicePayment.create({
          data: {
            tenantId: s.tenantId,
            invoiceId: s.invoice.id,
            amount: p.amount,
            method: p.method ?? "CASH",
            status: p.status ?? "PAID",
            reference: p.method === "CHECK" ? `10${n}` : null,
            paidAt: new Date(p.day ?? `2026-12-${20 - n}T18:00:00Z`),
            ...(p.method === "CHECK" && { checkStatus: "RECORDED" as const }),
            ...(p.groupId && { paymentGroupId: p.groupId }),
          },
        });
      const { total, paid } = await inv10(s);
      await prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { status: paid >= total ? "PAID" : paid > 0 ? "PARTIAL" : "SENT" },
      });
    };
    const statusOf = async (id: string) => {
      const i = await prisma.invoice.findUniqueOrThrow({
        where: { id },
        include: { payments: { orderBy: [{ paidAt: "desc" }, { id: "desc" }] } },
      });
      const live = i.payments.filter((p) => p.status === "PAID");
      const paid = live.reduce((n, p) => n + Math.round(Number(p.amount) * 100), 0) / 100;
      const due = Math.round((Number(i.total) - paid) * 100) / 100;
      return { status: i.status, total: Number(i.total), paid, due, payments: i.payments };
    };
    const inv10 = (s: Seed) => statusOf(s.invoice.id);
    /** 6 of the 12 back, the whole credit paid out, then INV-10's payments as given. */
    const paidOut = async (pays: Pay[] = [{ amount: 24 }], opts: SeedOpts = {}) => {
      const s = await seed({ sold: 12, ...opts });
      const id = await giveBack(s, kind);
      await payOut(s, id, Number((await memoOf(id)).amount));
      await pay(s, pays);
      return { s, id };
    };
    /** What the page sends when the older invoice is picked. */
    const picked = async (s: Seed, id: string) => {
      const cash: any = await previewCash(s, kind, id);
      expect(cash.older).toMatchObject({ invoiceId: s.invoice.id });
      return {
        expectedCash: cash.amount,
        olderInvoiceId: cash.older.invoiceId,
        olderOwes: cash.older.owes,
      };
    };
    const undoOlder = async (s: Seed, id: string) => press(s, kind, id, await picked(s, id));
    const lines = (s: Seed) => prisma.invoiceItem.findMany({ where: { invoiceId: s.invoice.id } });
    const advances = (s: Seed) =>
      prisma.advancePayment.findMany({
        where: { tenantId: s.tenantId },
        orderBy: { receivedAt: "desc" },
      });
    const bounce = (s: Seed, invoiceId: string, paymentId: string) =>
      as(s, () =>
        invoices.setCheckStatus(
          invoiceId,
          paymentId,
          { status: "BOUNCED", nsfFeeAmount: 0 },
          s.admin,
        ),
      );
    const voidPay = (s: Seed, invoiceId: string, paymentId: string, reason: string) =>
      as(s, () => invoices.voidPayment(invoiceId, paymentId, s.admin, { reason }));
    /** Everybody's open balance: invoices less money, less credit still to spend. */
    const customerOwes = async (s: Seed) =>
      (
        Number(await owes(s)) - (await advances(s)).reduce((n, a) => n + Number(a.balance), 0)
      ).toFixed(2);

    /** The sentence that ties the two invoices together. */
    const moved = async (s: Seed, id: string, to: string) => {
      const ret = await prisma.return.findUniqueOrThrow({ where: { id } });
      const { invoiceNumber } = await prisma.invoice.findUniqueOrThrow({ where: { id: to } });
      return `$12.00 paid on ${s.invoice.invoiceNumber} was moved to ${invoiceNumber}: credit paid out for ${ret.returnNumber}, and the goods are not back.`;
    };
    const notesOf = async (id: string) =>
      (await prisma.invoice.findUniqueOrThrow({ where: { id } })).notes;

    it("24.00 paid: INV-10 opens again and owes 12.00, the cash is on a paid invoice", async () => {
      const { s, id } = await paidOut();
      await prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { dueDate: new Date("2026-12-12") },
      });
      expect(await previewCash(s, kind, id)).toMatchObject({
        older: {
          invoiceNumber: s.invoice.invoiceNumber,
          owes: 12,
          opensAgain: true,
          dueDate: new Date("2026-12-12"),
        },
      });
      const at = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
      const items = await lines(s);
      emitInvoiceUpdated.mockClear();
      const said = await undoOlder(s, id);
      expect(said.cashInvoice).toMatchObject({
        amount: 12,
        paidFrom: { invoiceNumber: s.invoice.invoiceNumber, owes: 12 },
      });
      const now = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
      const words = await moved(s, id, said.cashInvoice.id);
      const changed = { status: "PARTIAL", paidAt: null, notes: words };
      expect(now).toEqual({ ...at, ...changed, updatedAt: expect.any(Date) });
      expect(await lines(s)).toEqual(items);
      expect(await inv10(s)).toMatchObject({ due: 12, paid: 12 });
      expect(await statusOf(said.cashInvoice.id)).toMatchObject({ status: "PAID", due: 0 });
      expect(await customerOwes(s)).toBe("12.00");
      const [credit, ...more] = await advances(s);
      expect(more).toEqual([]);
      expect([credit.amount, credit.balance].map(Number)).toEqual([12, 0]);
      expect(credit.receivedAt).toEqual((await inv10(s)).payments[0].paidAt);
      const [made] = await prisma.auditLog.findMany({
        where: { tenantId: s.tenantId, action: "customer-credit.created" },
      });
      const text = JSON.stringify(made);
      for (const ref of [credit.sourcePaymentId!, s.invoice.id, said.cashInvoice.id])
        expect(text).toContain(ref);
      expect(text).toContain(words);
      expect(text).not.toContain(s.order.id); // else a raise of the order would spend it
      const told = emitInvoiceUpdated.mock.calls.map(([, e]) => [e.invoiceId, e.status]);
      expect(told).toEqual(
        expect.arrayContaining([
          [s.invoice.id, "PARTIAL"],
          [said.cashInvoice.id, "PAID"],
        ]),
      );
    });

    it.each<{ name: string; pays: Pay[] }>([
      { name: "one payment gave", pays: [{ amount: 24 }] },
      { name: "two payments gave", pays: [{ amount: 8 }, { amount: 16 }] },
    ])("the new invoice's notes name INV-10, once ($name)", async ({ pays }) => {
      const { s, id } = await paidOut(pays);
      const { cashInvoice } = await undoOlder(s, id);
      expect(await notesOf(cashInvoice.id)).toBe(await moved(s, id, cashInvoice.id));
    });

    it.each([
      ["a typed line", "Leave at the back door."],
      ["5,000 letters", "n".repeat(5000)],
    ])("notes on INV-10 (%s) stay, the sentence goes under them", async (_, typed) => {
      const { s, id } = await paidOut();
      await prisma.invoice.update({ where: { id: s.invoice.id }, data: { notes: typed } });
      const { cashInvoice } = await undoOlder(s, id);
      const words = await moved(s, id, cashInvoice.id);
      expect(await notesOf(s.invoice.id)).toBe(`${typed}\n${words}`);
    });

    it("no choice sent: 1a, INV-10 stays paid", async () => {
      const { s, id } = await paidOut();
      const { cashInvoice } = await undo(s, kind, id);
      expect([await notesOf(s.invoice.id), await notesOf(cashInvoice.id)]).toEqual([null, null]);
      expect(cashInvoice).not.toHaveProperty("paidFrom");
      expect(await inv10(s)).toMatchObject({ status: "PAID", paid: 24 });
      expect(await statusOf(cashInvoice.id)).toMatchObject({ status: "SENT", due: 12 });
    });

    it.each<{ name: string; pays: Pay[]; owed: number; left: number[] }>([
      { name: "15.00 of 24.00", pays: [{ amount: 15 }], owed: 21, left: [3] },
      { name: "8.00, then 16.00", pays: [{ amount: 8 }, { amount: 16 }], owed: 12, left: [8, 4] },
      {
        name: "three times 8.00",
        pays: [{ amount: 8 }, { amount: 8 }, { amount: 8 }],
        owed: 12,
        left: [0, 4, 8],
      },
      { name: "exactly 12.00", pays: [{ amount: 12 }], owed: 24, left: [0] },
    ])("$name paid: INV-10 owes $owed", async (c) => {
      const { s, id } = await paidOut(c.pays);
      expect((await picked(s, id)).olderOwes).toBe(c.owed);
      await undoOlder(s, id);
      const now = await inv10(s);
      expect(now.due).toBe(c.owed);
      expect(now.payments.map((p) => Number(p.amount))).toEqual(c.left);
      expect(await customerOwes(s)).toBe(c.owed.toFixed(2));
    });

    it.each<{ name: string; why: string; set: (s: Seed, id: string) => Promise<unknown> }>([
      { name: "10.00 paid", why: "SHORT", set: (s) => pay(s, [{ amount: 10 }]) },
      { name: "nothing paid", why: "SHORT", set: (s) => pay(s, []) },
      {
        name: "paid with credit",
        why: "SHORT",
        set: (s) => pay(s, [{ amount: 24, method: "ADVANCE" }]),
      },
      {
        name: "a check not cleared",
        why: "SHORT",
        set: (s) => pay(s, [{ amount: 24, method: "CHECK", status: "PENDING" }]),
      },
      {
        name: "paid at the till",
        why: "TILL",
        set: (s) => prisma.order.update({ where: { id: s.order.id }, data: { counterSale: true } }),
      },
      ...(["VOID", "WRITTEN_OFF"] as const).map((status) => ({
        name: status,
        why: "CLOSED",
        set: (s: Seed) => prisma.invoice.update({ where: { id: s.invoice.id }, data: { status } }),
      })),
      {
        name: "moved to another customer",
        why: "CLOSED",
        set: async (s) => {
          const user = await prisma.user.create({
            data: {
              email: `${randomUUID()}@example.invalid`,
              username: randomUUID(),
              role: "CUSTOMER",
              tenantId: s.tenantId,
            },
          });
          const { id: customerId } = await prisma.customer.create({
            data: {
              tenantId: s.tenantId,
              userId: user.id,
              businessName: "Acme Two",
              contactName: "Acme",
            },
          });
          await prisma.invoice.update({ where: { id: s.invoice.id }, data: { customerId } });
        },
      },
      {
        name: "goods of two invoices",
        why: "SEVERAL",
        set: async (s, id) => {
          const { id: invoiceId } = await prisma.invoice.create({
            data: {
              tenantId: s.tenantId,
              customerId: s.customer.id,
              orderId: s.order.id,
              invoiceNumber: `T-${randomUUID().slice(0, 8)}`,
              status: "SENT",
              subtotal: 2,
              total: 2,
            },
          });
          const line = await prisma.invoiceItem.create({
            data: {
              tenantId: s.tenantId,
              invoiceId,
              description: "Acme widget",
              qty: 1,
              unitPrice: 2,
              subtotal: 2,
            },
          });
          if (kind === "INLINE")
            await prisma.returnItem.create({
              data: {
                tenantId: s.tenantId,
                returnId: id,
                productId: s.product.id,
                qty: 0,
                sourceInvoiceItemId: line.id,
              },
            });
        },
      },
    ])("$name: only the new invoice, with the reason, and it saves", async (c) => {
      const { s, id } = await paidOut();
      await c.set(s, id);
      const cash: any = await previewCash(s, kind, id);
      expect(cash).toMatchObject({ amount: 12, canBill: true });
      expect(cash.older).toEqual({
        invoiceNumber: c.why === "SEVERAL" ? null : s.invoice.invoiceNumber,
        why: c.why,
      });
      const before = await inv10(s);
      expect((await undo(s, kind, id)).cashInvoice.amount).toBe(12);
      expect(await inv10(s)).toEqual(before);
    });

    it.each(["CASH", "CHECK"] as const)(
      "%s paid to the driver, run closed: the run counts 24.00 before and after",
      async (method) => {
        const { s, id } = await paidOut([{ amount: 24, method }]);
        const { tenantId } = s;
        const route = await prisma.route.create({ data: { tenantId, name: "Acme route" } });
        const run = await prisma.routeRun.create({
          data: {
            tenantId,
            routeId: route.id,
            status: "COMPLETED",
            scheduledDate: new Date("2026-12-20"),
            startedAt: new Date("2026-12-20T12:00:00Z"),
          },
        });
        const at = await prisma.routeStop.create({
          data: { tenantId, routeId: route.id, customerId: s.customer.id, stopNumber: 1 },
        });
        const stop = await prisma.routeRunStop.create({
          data: { tenantId, routeRunId: run.id, routeStopId: at.id, stopNumber: 1 },
        });
        await prisma.order.update({
          where: { id: s.order.id },
          data: { routeRunId: run.id, routeRunStopId: stop.id },
        });
        const routes: any = Object.assign(Object.create(RoutesService.prototype), { prisma });
        const counted = () =>
          as(s, async () => {
            const one = await routes.getRunCashCollections(run.id, run.startedAt);
            const [many] = await routes.enrichRunsWithCollectedPayments([run]);
            return [one, many.collectedPayments].map((c: any) => [c.cashTotal, c.checkTotal]);
          });
        const before = await counted();
        const full = method === "CASH" ? [24, 0] : [0, 24];
        expect(before).toEqual([full, full]);
        const { cashInvoice } = await undoOlder(s, id);
        expect(await counted()).toEqual(before);
        expect((await inv10(s)).due).toBe(12);
        if (method === "CASH") return;
        // The driver's check comes back unpaid: nothing of it is left anywhere.
        await bounce(s, s.invoice.id, (await inv10(s)).payments[0].id);
        expect([(await inv10(s)).due, (await statusOf(cashInvoice.id)).due]).toEqual([24, 12]);
        expect(await customerOwes(s)).toBe("36.00");
      },
    );

    const applyTo = async (s: Seed, id: string, invoiceId: string) => {
      const memo = await memoOf(id);
      await as(s, () =>
        mod
          .get(CreditNotesService)
          .applyToInvoice(memo.id, invoiceId, { via: "STAFF", userId: s.admin.sub }, 5),
      );
    };

    it("5.00 of the credit had paid INV-10 itself: the page says 12.00, and 12.00 it is", async () => {
      const s = await seed({ sold: 12 });
      const id = await giveBack(s, kind);
      await payOut(s, id, 7);
      await pay(s, [{ amount: 19 }]);
      await applyTo(s, id, s.invoice.id);
      expect(await picked(s, id)).toMatchObject({ expectedCash: 7, olderOwes: 12 });
      await undoOlder(s, id);
      expect((await inv10(s)).due).toBe(12);
      expect(await customerOwes(s)).toBe("12.00");
    });

    it.each([true, false])(
      "5.00 had paid INV-77 (older picked: %s): it opens by 5.00",
      async (o) => {
        const s = await seed({ sold: 12, other: 5 });
        const id = await giveBack(s, kind);
        const used = Number((await memoOf(id)).amountUsed); // the inline return's credit pays INV-77 by itself
        await payOut(s, id, 7);
        if (used === 0) await applyTo(s, id, s.other!.id);
        await (o ? undoOlder(s, id) : undo(s, kind, id));
        expect((await statusOf(s.other!.id)).due).toBe(5);
        expect((await inv10(s)).due).toBe(o ? 7 : 0);
        expect(await customerOwes(s)).toBe("12.00");
      },
    );

    it.each<{ name: string; pays: Pay[]; set: (s: Seed) => Promise<unknown>; next: number }>([
      {
        name: "INV-10's payment is voided",
        pays: [{ amount: 24 }],
        set: async (s) => voidPay(s, s.invoice.id, (await inv10(s)).payments[0].id, "STAFF_VOID"),
        next: 36,
      },
      {
        name: "another 3.00 is paid on it",
        pays: [{ amount: 15 }],
        set: (s) => pay(s, [{ amount: 3 }, { amount: 15 }]),
        next: 18,
      },
    ])("$name while the page is open: retry, nothing written, the next press saves", async (c) => {
      const { s, id } = await paidOut(c.pays);
      const sent = await picked(s, id);
      await c.set(s);
      const at = [await customerOwes(s), await shelf(s), await inv10(s)];
      for (const old of [sent, { ...sent, olderInvoiceId: randomUUID() }])
        expect(await refusal(press(s, kind, id, old))).toMatchObject({
          status: 409,
          code: "RETURN_CANCEL_RETRY",
        });
      expect([await customerOwes(s), await shelf(s), await inv10(s)]).toEqual(at);
      expect([await cashInvoices(s), await advances(s)]).toEqual([[], []]);
      const cash: any = await previewCash(s, kind, id);
      if (cash.older.why) await undo(s, kind, id);
      else await undoOlder(s, id);
      expect(await customerOwes(s)).toBe(c.next.toFixed(2));
    });

    it("the check bounces in the same moment: one of the two comes second and is right", async () => {
      for (let i = 0; i < 4; i++) {
        const { s, id } = await paidOut([{ amount: 24, method: "CHECK" }]);
        const sent = await picked(s, id);
        const check = (await inv10(s)).payments[0].id;
        const [undone, back] = await Promise.all([
          refusal(press(s, kind, id, sent)),
          refusal(bounce(s, s.invoice.id, check)),
        ]);
        if (back) {
          // As for any credit made in that moment: nothing written, and the second mark is right.
          expect(back).toMatchObject({ status: 409, code: "ADVANCE_BALANCE_CHANGED" });
          await bounce(s, s.invoice.id, check);
        }
        if (undone) {
          expect(undone).toMatchObject({ status: 409, code: "RETURN_CANCEL_RETRY" });
          await undo(s, kind, id);
        }
        expect(await customerOwes(s)).toBe("36.00");
        expect((await inv10(s)).due).toBe(24);
      }
    });

    it("twice at once, and once more after a lost answer: one invoice, lowered once, both named", async () => {
      const { s, id } = await paidOut();
      const sent = await picked(s, id);
      await Promise.all([refusal(press(s, kind, id, sent)), refusal(press(s, kind, id, sent))]);
      const again: any = await press(s, kind, id, sent).catch((e) => e.getResponse());
      const [bill, ...more] = await cashInvoices(s);
      expect(more).toEqual([]);
      expect(again.cashInvoice).toEqual({
        id: bill.id,
        invoiceNumber: bill.invoiceNumber,
        amount: 12,
        paidFrom: { invoiceNumber: s.invoice.invoiceNumber, owes: 12 },
      });
      expect((await inv10(s)).payments.map((p) => Number(p.amount))).toEqual([12]);
      expect(await customerOwes(s)).toBe("12.00");
    });

    describe("afterwards", () => {
      it("INV-10's check bounces: 24.00 and 12.00 are owed", async () => {
        const { s, id } = await paidOut([{ amount: 24, method: "CHECK" }]);
        const { cashInvoice } = await undoOlder(s, id);
        await bounce(s, s.invoice.id, (await inv10(s)).payments[0].id);
        expect([(await inv10(s)).due, (await statusOf(cashInvoice.id)).due]).toEqual([24, 12]);
        expect(await customerOwes(s)).toBe("36.00");
      });

      it("one check over INV-10 and INV-11, marked on both: all three are owed in full", async () => {
        const groupId = randomUUID();
        const { s, id } = await paidOut([{ amount: 24, method: "CHECK", groupId }], { other: 5 });
        const second = await prisma.invoicePayment.create({
          data: {
            tenantId: s.tenantId,
            invoiceId: s.other!.id,
            amount: 5,
            method: "CHECK",
            status: "PAID",
            checkStatus: "RECORDED",
            paymentGroupId: groupId,
          },
        });
        await prisma.invoice.update({ where: { id: s.other!.id }, data: { status: "PAID" } });
        const { cashInvoice } = await undoOlder(s, id);
        await bounce(s, s.invoice.id, (await inv10(s)).payments[0].id);
        expect((await statusOf(cashInvoice.id)).due).toBe(12);
        if ((await statusOf(s.other!.id)).due === 0) await bounce(s, s.other!.id, second.id);
        expect([(await inv10(s)).due, (await statusOf(s.other!.id)).due]).toEqual([24, 5]);
        expect(await customerOwes(s)).toBe("41.00");
      });

      it("INV-10's payment went on the wrong invoice: the new invoice stays paid", async () => {
        const { s, id } = await paidOut();
        const { cashInvoice } = await undoOlder(s, id);
        await voidPay(s, s.invoice.id, (await inv10(s)).payments[0].id, "MISAPPLIED");
        expect((await statusOf(cashInvoice.id)).due).toBe(0);
        expect((await inv10(s)).due).toBe(24);
      });

      it("the goods come back again: nothing is owed after the 12.00 credit", async () => {
        const { s, id } = await paidOut();
        await undoOlder(s, id);
        const again = await giveBack(s, kind);
        expect(Number((await memoOf(again)).amount)).toBe(12);
        expect(await customerOwes(s)).toBe("0.00");
      });

      it("the new invoice is voided: its 12.00 is the customer's credit", async () => {
        const { s, id } = await paidOut();
        const { cashInvoice } = await undoOlder(s, id);
        await as(s, () =>
          prisma.tenantTransaction((tx: any) =>
            voidInvoiceAndAuditInTx(voidDeps(), tx, cashInvoice.id, null, {
              actor: { userId: s.admin.sub, impersonatedBy: null, via: "STAFF" },
              door: "invoice-void",
            }),
          ),
        );
        expect((await advances(s)).map((a) => Number(a.balance))).toEqual([12]);
        expect([(await inv10(s)).due, await customerOwes(s)]).toEqual([12, "0.00"]);
      });

      it.each([
        [9, 6],
        [15, 18],
      ])("INV-10's order goes from 12 to %s pieces: %s.00 is owed", async (qty, due) => {
        const { s, id } = await paidOut();
        await undoOlder(s, id);
        await prisma.orderItem.update({ where: { id: s.line.id }, data: { invoicedQty: 12 } });
        // delivered pieces are lowered on a reopened order only
        await prisma.order.update({ where: { id: s.order.id }, data: { status: "CONFIRMED" } });
        const orders: any = Object.assign(Object.create(OrdersService.prototype), {
          prisma,
          gateway: invoices.gateway,
          systemConfig: { get: async () => null, getAll: async () => ({}) },
          featureConfig: { getEffectiveMode: async () => "off" },
          entitlements: { hasFlag: async () => true },
          sellingRestrictions: {
            getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
            assertLinesSellable: async () => undefined,
          },
          authGuard: { assertAuthorizedOrThrow: async () => undefined },
          promotionsService: { activeForCatalog: async () => [] },
          tenantCtx: ctx,
          invoicesService: invoices,
          creditNotes: mod.get(CreditNotesService),
          inlineReturns: {},
          notifications: { sendToCustomer: async () => undefined, sendToUser: async () => 1 },
          messaging: { notifyEvent: async () => undefined },
          oversellReader: { read: async () => false },
          logger: new Logger("w3361-orders"),
        });
        const items = [{ id: s.line.id, qty, correctDelivered: true }];
        await as(s, () =>
          orders.updateOrderItems(s.order.id, { replaceAll: false, items }, s.admin),
        );
        expect(await inv10(s)).toMatchObject({ total: qty * 2, paid: 12, due });
        expect(await customerOwes(s)).toBe(due.toFixed(2));
      });

      it("a second return of INV-10, paid out and undone: offered again", async () => {
        const s = await seed({ sold: 12 });
        const [a, b] = [await giveBack(s, kind, 3), await giveBack(s, kind, 3)];
        for (const id of [a, b]) await payOut(s, id, 6);
        await undoOlder(s, a);
        expect((await picked(s, b)).olderOwes).toBe(12);
        await undoOlder(s, b);
        expect((await inv10(s)).payments.map((p) => Number(p.amount))).toEqual([12]);
        expect(await customerOwes(s)).toBe("12.00");
        expect(await cashInvoices(s)).toHaveLength(2);
      });
    });

    it("money received, cash flow, refunds, sales, tax and commission: as with the new invoice", async () => {
      const books: any = Object.assign(Object.create(BookkeepingService.prototype), {
        prisma,
        requireTenantId: () => prisma.getTenantId(),
      });
      const figures = async (older: boolean) => {
        const { s, id } = await paidOut([{ amount: 26.4 }], { taxRate: 0.1 });
        await as(s, () => mod.get(CommissionEngineService).syncInvoiceCommission(s.invoice.id));
        const range = ["2026-12-01", "2027-12-31"] as const;
        const money = () =>
          as(s, async () => {
            const { totalIn, totalOut } = await books.getCashFlow(...range);
            const got: any = await books.getPaymentsReceivedReport(...range);
            const refunds = (await books.getRefundHistory()).data.map((r: any) => r.amount);
            return {
              totalIn,
              totalOut,
              refunds,
              got: got.total,
            };
          });
        const before = await money();
        expect(before.totalIn).toBe(26.4);
        await (older ? undoOlder(s, id) : undo(s, kind, id));
        expect(await money()).toEqual(before);
        const net: any = await as(s, () =>
          fetchAccrualNetSales(prisma as any, s.tenantId, ALL_TIME as any),
        );
        const accruals = await prisma.commissionAccrual.findMany({
          where: { tenantId: s.tenantId },
        });
        return {
          before,
          monthly: await as(s, async () => (await books.getFinanceDashboard()).monthlySales),
          net: net.net,
          accrued: accruals.reduce((n, a) => n + Number(a.accruedAmount), 0),
          owes: await customerOwes(s),
        };
      };
      expect(await figures(true)).toEqual(await figures(false));
    });

    it("packs, tax by the piece and an invoice discount: INV-10's lines aren't touched", async () => {
      const s = await seed({ boxed: true, taxRate: 0.1 });
      await prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { discount: 6, total: 60 },
      });
      await prisma.invoicePayment.updateMany({
        where: { invoiceId: s.invoice.id },
        data: { amount: 60 },
      });
      const id = await giveBack(s, kind, 0, 1);
      const credit = Number((await memoOf(id)).amount);
      await payOut(s, id, credit);
      const items = await lines(s);
      const { cashInvoice } = await undoOlder(s, id);
      expect(await lines(s)).toEqual(items);
      expect((await inv10(s)).due).toBe(credit);
      expect(await statusOf(cashInvoice.id)).toMatchObject({ due: 0, total: credit });
      expect(await customerOwes(s)).toBe(credit.toFixed(2));
    });
  });
});
