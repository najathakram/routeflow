import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { ReturnsService } from "./returns.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { ReturnUndoService } from "./return-undo";
import { loadOrderRefundRoom } from "../credit-notes/line-credit-headroom";
import { loadAvailableCredit } from "../customers/available-credit";
import { readWindowFacts } from "../orders/counter-sale/day-close/day-close-facts";
import { foldDayClose } from "../orders/counter-sale/day-close/day-close-fold";
import { tillRegisterOfSale } from "./counter-close-lock";
import type { InlineReturnDoor } from "./inline-returns-doors";
import { inlineReturnAmount } from "./inline-return-refund";
import { InlineReturnsService } from "./inline-returns.service";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { IdempotencyService } from "../common/idempotency.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { refundableInvoiceOf, refundableLineShare } from "@routeflow/pricing";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import type { UndoReturnDto } from "./dto/undo-return.dto";
import { recordRefund, recordRefundInTx } from "../refunds/refund-writer";
import { voidRefusal } from "../invoices/invoice-send-guard";
import { assertNoCashRefundOnInvoice } from "../invoices/invoice-cash-refund-guard";
import { voidInvoiceAndAuditInTx } from "../invoices/invoice-void-tx";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

jest.mock("../refunds/refund-writer", () => {
  const real = jest.requireActual("../refunds/refund-writer");
  return { ...real, recordRefundInTx: jest.fn(real.recordRefundInTx) };
});

type Step = Array<[string, number]>;
type Tender = "CASH" | "CARD" | "CHECK";

async function buildHarness() {
  const run = randomUUID().slice(0, 8);
  requireLocalDatabaseUrl();
  const tenantCtx = new TenantContextService();
  const prisma = new PrismaService(tenantCtx);
  await prisma.$connect();
  const anyMethod = new Proxy(
    {},
    { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
  );
  let cnSeq = 0;
  const mod = await Test.createTestingModule({
    providers: [
      CreditNotesService,
      ReturnsService,
      RegulatedLedgerService,
      CommissionEngineService,
      AuditService,
      { provide: PrismaService, useValue: prisma },
      { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
      { provide: RouteFlowGateway, useValue: anyMethod },
      {
        provide: NumberingService,
        useValue: {
          reserveNext: jest.fn().mockImplementation(async () => `CN-3198-${run}-${++cnSeq}`),
        },
      },
    ],
  }).compile();
  const returns = mod.get(ReturnsService);
  const creditNotes = mod.get(CreditNotesService);
  const undoService = new ReturnUndoService(
    prisma,
    returns,
    creditNotes,
    anyMethod as RouteFlowGateway,
  );
  const encryption = new EncryptionService({ get: () => undefined } as any);
  const inline: InlineReturnsService = Object.assign(
    Object.create(InlineReturnsService.prototype),
    {
      prisma,
      gateway: anyMethod,
      ledger: mod.get(RegulatedLedgerService),
      creditNotes,
      numbering: mod.get(NumberingService),
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(
        prisma,
        new SystemConfigService(prisma, encryption),
      ),
      idempotency: new IdempotencyService(),
    },
  );
  const tenantIds: string[] = [];
  let seq = 0;
  async function cleanup() {
    await prisma.customerRefund.deleteMany({ where: { tenantId: { in: tenantIds } } });
    for (const id of tenantIds)
      await prisma.tenant.delete({ where: { id } }).catch(() => undefined);
    await prisma.$disconnect();
  }

  interface L {
    p: string;
    qty: number;
    price: number;
    taxRate?: number;
    order?: string;
  }
  interface I {
    lines: L[];
    discount?: number;
    taxRate?: number;
    paid?: number;
    card?: number;
    fee?: number;
  }
  /** `same`: one more sale of that customer, with the same products. */
  async function seed(invoices: I[], same?: any) {
    seq += 1;
    const slug = assertTestTenant(`qa-w3198-${run}-${seq}`, "w3198");
    const tenant = same
      ? { id: same.tenantId as string }
      : await prisma.tenant.create({ data: { slug, name: slug } });
    if (!same) tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = same
      ? { id: same.userId as string }
      : await prisma.user.create({
          data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
        });
    const customer = same
      ? { id: same.customerId as string }
      : await prisma.customer.create({
          data: { userId: user.id, businessName: "c", contactName: "c", tenantId },
        });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `O-${run}-${seq}`,
        subtotal: 0,
        tax: 0,
        total: 0,
        status: "DELIVERED",
      } as any,
    });
    const products: Record<string, string> = { ...same?.products },
      lines: Record<string, string> = {};
    const r2 = (n: number) => Math.round((n + 1e-9) * 100) / 100;
    let billed = 0,
      sub = 0,
      dis = 0,
      taxT = 0;
    const invIds: string[] = [];
    for (const [n, inv] of invoices.entries()) {
      const goods = inv.lines.reduce((t, l) => t + l.qty * l.price, 0);
      const discount = inv.discount ?? 0;
      const rate = (l: L) => l.taxRate ?? inv.taxRate ?? 0;
      const tax = r2(
        inv.lines.reduce(
          (t, l) => t + l.qty * l.price * (1 - (goods ? discount / goods : 0)) * rate(l),
          0,
        ),
      );
      const total = r2(goods + (inv.fee ?? 0) - discount + tax);
      const row = await prisma.invoice.create({
        data: {
          createdAt: new Date(Date.now() - 7_200_000 + n * 60_000),
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `I-${run}-${seq}-${n}`,
          status: r2((inv.paid ?? 0) + (inv.card ?? 0)) >= total ? "PAID" : "SENT",
          subtotal: r2(goods + (inv.fee ?? 0)),
          taxAmount: tax,
          discount,
          total,
        } as any,
      });
      invIds.push(row.id);
      for (const [method, amount] of [
        ["CASH", Math.min(inv.paid ?? 0, total)],
        ["CREDIT_CARD", inv.card ?? 0],
      ] as const)
        if (amount)
          await prisma.invoicePayment.create({
            data: { tenantId, invoiceId: row.id, amount, method, status: "PAID" } as any,
          });
      for (const l of inv.lines) {
        products[l.p] ??= (
          await prisma.product.create({
            data: { tenantId, name: `${l.p} ${slug}`, unit: "each", pricePerUnit: l.price } as any,
          })
        ).id;
        const key = l.order ?? l.p;
        if (lines[key])
          await prisma.orderItem.update({
            where: { id: lines[key] },
            data: { qty: { increment: l.qty }, subtotal: { increment: l.qty * l.price } } as any,
          });
        else
          lines[key] = (
            await prisma.orderItem.create({
              data: {
                tenantId,
                orderId: order.id,
                productId: products[l.p],
                name: l.p,
                position: Object.keys(lines).length,
                qty: l.qty,
                unitPrice: l.price,
                subtotal: l.qty * l.price,
              } as any,
            })
          ).id;
        await prisma.invoiceItem.create({
          data: {
            tenantId,
            invoiceId: row.id,
            orderItemId: lines[key],
            productId: products[l.p],
            description: l.p,
            qty: l.qty,
            unitPrice: l.price,
            subtotal: l.qty * l.price,
            taxRate: rate(l),
          } as any,
        });
      }
      if (inv.fee)
        await prisma.invoiceItem.create({
          data: {
            tenantId,
            invoiceId: row.id,
            description: "Delivery",
            qty: 1,
            unitPrice: inv.fee,
            subtotal: inv.fee,
            taxRate: 0,
          } as any,
        });
      billed = r2(billed + total);
      sub += goods;
      dis += discount;
      taxT += tax;
    }
    await prisma.order.update({
      where: { id: order.id },
      data: { subtotal: r2(sub), tax: r2(taxT), total: billed } as any,
    });
    return {
      tenantId,
      customerId: customer.id,
      userId: user.id,
      orderId: order.id,
      products,
      lines,
      billed,
      invIds,
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;
  const actor = (s: Seed) => ({ sub: s.userId, role: "OPERATOR" }) as any;
  const inTenant = <T>(s: Seed, fn: () => Promise<T>) => tenantCtx.run(s.tenantId, fn);
  /** A return with its goods in, not refunded yet. */
  async function received(s: Seed, step: Step) {
    const items = step.map(([k, qty]) =>
      k.startsWith("~")
        ? { productId: s.products[k.slice(1)], qty }
        : { productId: s.products[k], orderItemId: s.lines[k], qty },
    );
    const { id } = await inTenant(s, () =>
      returns.create({ orderId: s.orderId, reason: "DAMAGED", items } as any, s.userId),
    );
    await prisma.return.update({ where: { id }, data: { status: "RECEIVED" } });
    return id;
  }
  const windowOf = async (s: Seed, id: string) =>
    (await inTenant(s, () => returns.findOneForUser(id, actor(s)))) as any;
  /** The return page: the amount it shows and what its first press sends (in cash, also the cash left when that is less). */
  async function press(s: Seed, id: string, tender?: Tender) {
    const { refundable, refundEstimate, cashLeft } = await windowOf(s, id);
    // a server from before W-3198 sends no `refundable`: the page shows its figure and sends no amount
    if (refundable == null)
      return { shown: refundEstimate, dto: tender ? { method: "EXTERNAL_REFUND", tender } : {} };
    if (!tender) return { shown: refundable, dto: {} };
    const less = tender === "CASH" && cashLeft < refundable ? { cashShown: cashLeft } : {};
    const dto = { method: "EXTERNAL_REFUND", tender, amountShown: refundable, ...less };
    return { shown: refundable, dto };
  }
  const refund = (s: Seed, id: string, dto: object) =>
    inTenant(s, () => returns.processRefund(id, dto as any, actor(s)));
  const bill = (s: Seed, n: number) =>
    prisma.invoice.findUniqueOrThrow({ where: { id: s.invIds[n] }, include: { items: true } });
  const given = async (id: string) =>
    Number((await prisma.return.findUniqueOrThrow({ where: { id } })).refundAmount);
  /** A credit memo by hand: without lines, or on one line of invoice `n`. */
  async function memo(s: Seed, n: number, amount: number, line?: string, qty?: number) {
    const invoiceId = s.invIds[n];
    const on = line && { invoiceId, orderItemId: s.lines[line] };
    const item = on && (await prisma.invoiceItem.findFirstOrThrow({ where: on }));
    const dto = {
      customerId: s.customerId,
      invoiceId,
      amount,
      reason: "by hand",
      ...(item ? { items: [{ invoiceItemId: item.id, amount, qty }] } : {}),
    };
    return inTenant(s, () => creditNotes.create(dto as any));
  }
  /** One return, by line (`A`) or by product with no line named (`~A`): what it gave back, which is what the page showed. */
  async function back(s: Seed, step: Step, tender?: Tender) {
    const id = await received(s, step);
    const { shown, dto } = await press(s, id, tender);
    const answer: any = await refund(s, id, dto);
    const amount = await given(id);
    expect(amount).toBe(shown);
    return { id, amount, cash: answer.cashPaid as number | undefined };
  }
  /** All the cash that left for this sale: refunds in cash, and cash paid out of its memos. */
  async function cashOut(s: Seed) {
    const inCash = { orderId: s.orderId, refundMethod: "EXTERNAL_REFUND", refundTender: "CASH" };
    const [whole, parts] = await Promise.all([
      prisma.return.findMany({ where: inCash as any }),
      prisma.customerRefund.findMany({ where: { orderId: s.orderId, status: "PAID" } }),
    ]);
    const amounts = [...whole.map((r) => r.refundAmount), ...parts.map((r) => r.amount)];
    return Math.round(amounts.reduce((t, a) => t + Number(a) * 100, 0)) / 100;
  }
  /** "Record return": the goods taken back for a refund, not refunded yet. */
  const capture = (s: Seed, step: Step, more = {}, resolution = "REFUND") =>
    inTenant(s, () =>
      inline.capture(
        {
          customerId: s.customerId,
          orderId: s.orderId,
          items: step.map(([p, n]) => ({
            productId: s.products[p],
            qty: n,
            boxes: 0,
            pieces: n,
            ...more,
          })),
          returnKey: randomUUID(),
          resolution,
        } as any,
        { ...actor(s), ...("creditUnitPrice" in more && { role: "TENANT_ADMIN" }) },
      ),
    ) as Promise<any>;
  /** What the window shows before the save, with the refusal the credit memo form reads. */
  const quoteInline = (s: Seed, step: Step, more = {}, door: InlineReturnDoor = "credit-memo") =>
    inTenant(s, () =>
      inline.quote(
        {
          customerId: s.customerId,
          preferOrderId: s.orderId,
          items: step.map(([p, n]) => ({ productId: s.products[p], qty: n, boxes: 0, pieces: n })),
          ...more,
        } as any,
        actor(s),
        door,
      ),
    ) as Promise<any>;
  const refundInline = (s: Seed, id: string, tender: Tender, expectedAmount: number) =>
    inTenant(s, () => inline.refund(id, { tender, expectedAmount }, actor(s)));
  /** "Give store credit instead"; with `cash`, that much of it in cash. */
  const creditInline = (s: Seed, id: string, cash?: number) =>
    inTenant(s, () => inline.storeCreditInstead(id, actor(s), cash));
  /** The undo of either door; `dto` is what the page showed, none from an old page. */
  const undo = async (s: Seed, id: string, dto?: UndoReturnDto) => {
    const { kind } = await prisma.return.findUniqueOrThrow({ where: { id } });
    const door =
      kind === "INLINE" ? inline.cancel.bind(inline) : undoService.undo.bind(undoService);
    return inTenant(s, () => door(id, { ...actor(s), role: "TENANT_ADMIN" }, dto));
  };
  /** Cash paid out of a return's memo on the memo's own page: that row names no sale. */
  async function payOut(s: Seed, returnId: string, amount: number) {
    const { creditNoteId } = await prisma.return.findUniqueOrThrow({ where: { id: returnId } });
    return inTenant(s, () =>
      recordRefund(prisma, {
        tenantId: s.tenantId,
        customerId: s.customerId,
        sourceKind: "CREDIT_NOTE",
        sourceId: creditNoteId!,
        amount,
        tender: "CASH",
        registerKey: null,
        reason: "Paid out",
        idempotencyKey: randomUUID(),
        requestedById: s.userId,
        threshold: 0,
        selfApprove: true,
      }),
    );
  }
  /** Voids invoice `n` as the void button does, guards included. */
  const voidBill = (s: Seed, n: number) =>
    inTenant(s, () =>
      prisma.tenantTransaction(async (tx: any) => {
        const id = s.invIds[n];
        const paid = await tx.invoicePayment.aggregate({
          where: { invoiceId: id, method: { not: "CREDIT_NOTE" }, status: "PAID" },
          _sum: { amount: true },
        });
        const refused = voidRefusal(Number(paid._sum.amount ?? 0));
        if (refused) throw new Error(refused);
        await assertNoCashRefundOnInvoice(tx, id, s.orderId);
        const deps = {
          creditNotes,
          commissionEngine: mod.get(CommissionEngineService),
          ledger: mod.get(RegulatedLedgerService),
          rederiveInvoicedQty: async () => undefined,
        };
        const by = { userId: s.userId, via: "STAFF" } as any;
        await voidInvoiceAndAuditInTx(deps, tx, id, s.orderId, { actor: by, door: "invoice-void" });
      }),
    );
  /** The sale's one bill is voided and made again, the same goods at the same price; `card` pays the new one. */
  async function billedAgain(invoice: I, card = 999) {
    const s = await seed([
      { ...invoice, card: 0 },
      { ...invoice, card },
    ]);
    for (const l of invoice.lines) {
      const data = { qty: l.qty, subtotal: l.qty * l.price };
      await prisma.orderItem.update({ where: { id: s.lines[l.order ?? l.p] }, data });
    }
    await voidBill(s, 0);
    return s;
  }
  const byCategory: I[] = [
    { lines: [{ p: "A", qty: 10, price: 5 }], discount: 10, taxRate: 0.0825 },
    { lines: [{ p: "B", qty: 5, price: 4 }], discount: 4, taxRate: 0.0825 },
    { lines: [{ p: "C", qty: 2, price: 3 }], discount: 1.2, taxRate: 0.0825 },
  ];
  /** A memo the customer already had, put on this order (it pays, it is not given for these goods). */
  async function olderMemo(s: Seed, amount: number) {
    const note = await inTenant(s, () =>
      creditNotes.create({ customerId: s.customerId, amount, reason: "from before" } as any),
    );
    const data = { orderId: s.orderId, creditNoteId: note.id, tenantId: s.tenantId, amount };
    await prisma.orderCreditNote.create({ data: data as any });
  }
  const seenBy = (s: Seed, id: string, role: string) =>
    inTenant(s, () => returns.findOneForUser(id, { sub: s.userId, role } as any));
  return {
    prisma,
    seed,
    received,
    windowOf,
    press,
    given,
    cashOut,
    bill,
    olderMemo,
    seenBy,
    refund,
    memo,
    back,
    capture,
    quoteInline,
    refundInline,
    creditInline,
    undo,
    payOut,
    voidBill,
    billedAgain,
    byCategory,
    cleanup,
  };
}

describeDb(
  "W-3198: a return in parts gives back what was billed, less the discount (real Postgres)",
  () => {
    let h: Awaited<ReturnType<typeof buildHarness>>;
    beforeAll(async () => {
      h = await buildHarness();
    }, 60_000);
    afterAll(() => h.cleanup(), 120_000);

    const five: Step[] = [[["A", 4]], [["A", 6]], [["B", 2]], [["B", 3]], [["C", 2]]];
    const atOnce: Step[] = [
      [
        ["A", 10],
        ["B", 5],
        ["C", 2],
      ],
    ];
    const r2 = (n: number) => Math.round((n + 1e-9) * 100) / 100;
    const sum = (amounts: number[]) => r2(amounts.reduce((t, n) => t + n, 0));
    const A = { p: "A", qty: 10, price: 5 };
    const B = { p: "B", qty: 5, price: 4 };
    const C = { p: "C", qty: 2, price: 3 };
    const one = { lines: [A, B, C], discount: 15.2, taxRate: 0.0825 };
    const inParts = async (
      s: Awaited<ReturnType<typeof h.seed>>,
      steps: Step[],
      tender?: Tender,
    ) => {
      const got: number[] = [];
      for (const step of steps) got.push((await h.back(s, step, tender)).amount);
      return got;
    };

    it.each([
      ["five steps", five, [17.32, 25.98, 6.93, 10.39, 5.2]],
      ["one step", atOnce, [65.82]],
      ["in reverse", [...five].reverse(), null],
      ["no line named", five.map((s) => s.map(([k, q]) => [`~${k}`, q] as [string, number])), null],
    ])("by card, %s: 65.82 billed, 65.82 back", async (_, steps, figures) => {
      const got = await inParts(await h.seed([{ ...one, card: 999 }]), steps, "CARD");
      if (figures) expect(got).toEqual(figures);
      expect(sum(got)).toBe(65.82);
    });

    describe("several invoices, voided ones too", () => {
      const AB: Step = [
        ["A", 10],
        ["B", 5],
      ];

      it.each([
        ["five steps", five, [17.32, 25.98, 6.93, 10.39, 5.2]],
        ["one step", atOnce, [65.82]],
        ["in reverse", [...five].reverse(), null],
        [
          "no line named",
          five.map((s) => s.map(([k, q]) => [`~${k}`, q] as [string, number])),
          null,
        ],
      ])("three invoices, %s: 65.82 billed, 65.82 back", async (_, steps, figures) => {
        const got = await inParts(await h.seed(h.byCategory), steps);
        if (figures) expect(got).toEqual(figures);
        expect(sum(got)).toBe(65.82);
      });

      it.each([undefined, "CASH", "CARD"] as const)(
        "43.30 and 17.32 of two invoices in one return (%s): 60.62, on the page and saved",
        async (tender) => {
          const paid = tender ? 999 : 0;
          const s = await h.seed(h.byCategory.slice(0, 2).map((i) => ({ ...i, paid })));
          expect((await h.back(s, AB, tender)).amount).toBe(60.62);
        },
      );

      it.each(["VOID", "WRITTEN_OFF"] as const)(
        "the other one is %s: five returns by card, 65.82",
        async (status) => {
          const s = await h.seed([{ ...one, card: 999 }, { lines: [B] }]);
          if (status === "VOID") await h.voidBill(s, 1);
          else await h.prisma.invoice.update({ where: { id: s.invIds[1] }, data: { status } });
          expect(sum(await inParts(s, five, "CARD"))).toBe(65.82);
        },
      );

      it.each(["CARD", "CASH", undefined] as const)(
        "voided and billed again, five returns (%s): 65.82",
        async (tender) => {
          const s = await h.billedAgain(one, tender === "CASH" ? 0 : 999);
          if (tender === "CASH") {
            const [, invoiceId] = s.invIds;
            const pay = { tenantId: s.tenantId, invoiceId, amount: 65.82, method: "CASH" };
            await h.prisma.invoicePayment.create({ data: { ...pay, status: "PAID" } as any });
            await h.prisma.invoice.update({ where: { id: invoiceId }, data: { status: "PAID" } });
          }
          expect(await inParts(s, five, tender)).toEqual([17.32, 25.98, 6.93, 10.39, 5.2]);
        },
      );

      it("a voided one among three: its goods give nothing, the others all of theirs", async () => {
        const s = await h.seed(h.byCategory);
        expect((await h.back(s, [["A", 4]])).amount).toBe(17.32);
        await h.voidBill(s, 1);
        await expect(h.back(s, [["B", 5]])).rejects.toBeDefined();
        expect(await inParts(s, [[["A", 6]], [["C", 2]]])).toEqual([25.98, 5.2]);
      });

      it.each([
        [false, "CARD"],
        [true, "CARD"],
      ] as const)(
        "voided and billed again, a typed memo of 4.00 (walk-in: %s)",
        async (isWalkIn, tender) => {
          const s = await h.billedAgain({ lines: [A], discount: 10 });
          await h.memo(s, 1, 4);
          await h.prisma.customer.update({ where: { id: s.customerId }, data: { isWalkIn } });
          expect(await inParts(s, [[["A", 4]], [["A", 6]]], tender)).toEqual([16, 20]);
        },
      );

      // what is cut can't be made up to a walk-in as credit, so the goods stay open, as on master
      it.each([false, true])("a walk-in's typed memo of 5.00, billed twice: %s", async (twice) => {
        const bill = { lines: [A], card: 999 };
        const s = await (twice ? h.billedAgain(bill) : h.seed([bill]));
        await h.memo(s, twice ? 1 : 0, 5);
        const where = { where: { id: s.customerId } };
        await h.prisma.customer.update({ ...where, data: { isWalkIn: true } });
        expect((await h.back(s, [["A", 4]], "CARD")).amount).toBe(20);
        const id = await h.received(s, [["A", 6]]);
        const press = async () => h.refund(s, id, (await h.press(s, id, "CARD")).dto);
        await expect(press()).rejects.toMatchObject({ status: 409 });
        expect((await h.windowOf(s, id)).status).toBe("RECEIVED");
        await h.prisma.customer.update({ ...where, data: { isWalkIn: false } });
        await press();
        expect(await h.given(id)).toBe(25);
      });

      it("credit before the bill: the 5 B are refused, and give 20.00 once the A are billed", async () => {
        const s = await h.seed([{ lines: [B] }, { lines: [A] }]);
        const orderOf = (id: string, orderId: string | null) =>
          h.prisma.invoice.update({ where: { id }, data: { orderId } });
        for (const id of s.invIds) await orderOf(id, null);
        expect((await h.back(s, [["A", 4]])).amount).toBe(20);
        await orderOf(s.invIds[0], s.orderId);
        const id = await h.received(s, [["B", 5]]);
        const press = async () => h.refund(s, id, (await h.press(s, id)).dto);
        await expect(press()).rejects.toBeDefined();
        expect((await h.windowOf(s, id)).status).toBe("RECEIVED");
        await orderOf(s.invIds[1], s.orderId);
        await press();
        expect(await h.given(id)).toBe(20);
      });

      it("an invoice of 6.50 beside another: 2 B then 3 B give 2.60 and 3.90", async () => {
        const s = await h.seed([{ ...h.byCategory[1], discount: 14 }, h.byCategory[2]]);
        expect(await inParts(s, [[["B", 2]], [["B", 3]]])).toEqual([2.6, 3.9]);
      });

      it.each(["CASH", "CARD", "CHECK"] as const)(
        "three paid ones, in %s: 65.82",
        async (tender) => {
          const s = await h.seed(h.byCategory.map((i) => ({ ...i, paid: 999 })));
          expect(sum(await inParts(s, five, tender))).toBe(65.82);
        },
      );

      it("50.00 of 65.82 paid in cash, all back in one press: 50.00 in cash, 15.82 as credit", async () => {
        const [a, b, c] = h.byCategory;
        const s = await h.seed([
          { ...a, paid: 43.3 },
          { ...b, paid: 6.7, card: 10.62 },
          { ...c, card: 5.2 },
        ]);
        expect(await h.back(s, atOnce[0], "CASH")).toMatchObject({ amount: 65.82, cash: 50 });
        expect(await h.cashOut(s)).toBe(50);
      });

      // which invoice an earlier refund came from shows only in the order they were made, whatever paid them
      it.each([
        ["CARD", undefined],
        [undefined, "CARD"],
        [undefined, undefined],
      ] as Array<[Tender | undefined, Tender | undefined]>)(
        "one line on two invoices, 20%% off the second: six (%s), then one by one (%s)",
        async (first, then) => {
          const s = await h.seed([
            { lines: [{ p: "A", qty: 4, price: 5 }], card: 999 },
            { lines: [{ p: "A", qty: 5, price: 4 }], discount: 4, card: 999 },
          ]);
          const got = [(await h.back(s, [["A", 6]], first)).amount];
          got.push(...(await inParts(s, [[["A", 1]], [["A", 1]], [["A", 1]]], then)));
          expect(got).toEqual([26.4, 3.2, 3.2, 3.2]); // 36.00 billed
        },
      );

      it("two prices on two discounted invoices, card and credit in turns: all of it comes back", async () => {
        const taxRate = 0.0825;
        const s = await h.seed([
          { lines: [{ p: "A", qty: 3, price: 4 }], discount: 1.32, taxRate, card: 999 },
          {
            lines: [
              { p: "A", qty: 6, price: 3 },
              { p: "B", qty: 6, price: 0.99 },
            ],
            discount: 5.03,
            taxRate,
            card: 999,
          },
        ]);
        const got = [
          await h.back(s, [["A", 4]], "CARD"),
          await h.back(s, [["B", 6]]),
          await h.back(s, [["A", 1]]),
          await h.back(s, [["A", 2]]),
          await h.back(s, [["A", 2]]),
        ];
        expect(sum(got.map((g) => g.amount))).toBe(32.03); // billed
      });

      it.each([
        [
          "two rates of tax",
          [
            {
              lines: [
                { ...A, taxRate: 0.0825 },
                { ...B, taxRate: 0.02 },
              ],
              discount: 9,
            },
            { lines: [C], discount: 1.2, taxRate: 0.0825 },
          ],
        ],
        [
          "a delivery fee",
          [
            { lines: [A, B], discount: 9, taxRate: 0.0825, fee: 7 },
            { lines: [C], discount: 1.2, taxRate: 0.0825 },
          ],
        ],
        [
          "7% off",
          [
            { lines: [A, B], discount: 4.9, taxRate: 0.0825 },
            { lines: [C], discount: 1.2, taxRate: 0.0825 },
          ],
        ],
        ["a discount on one invoice only", [{ lines: [A], discount: 10 }, { lines: [B, C] }]],
        [
          "one line billed on two invoices",
          [
            { lines: [A, { ...B, qty: 2 }], discount: 8 },
            { lines: [{ ...B, qty: 3 }, C], discount: 3 },
          ],
        ],
        [
          "one of them part paid",
          [
            { lines: [A, B], discount: 9, taxRate: 0.0825, paid: 20 },
            { lines: [C], discount: 1.2, taxRate: 0.0825 },
          ],
        ],
      ] as Array<[string, any]>)(
        "%s: the steps add up to the one-step refund",
        async (_, bills) => {
          const [whole] = await inParts(await h.seed(bills), atOnce);
          expect(sum(await inParts(await h.seed(bills), five))).toBe(whole);
        },
      );

      it.each([
        ["5 then 5", 10, 1, 2, [5, 5], [49, 10]],
        ["4 then 6", 10, 1, 2, [4, 6], [39.2, 19.8]],
        ["10 then 10, 8.00 later", 10, 5, 8, [10, 10], [95, 80]],
      ])("one line billed at two prices, %s", async (_, price, discount, later, qtys, figures) => {
        const qty = qtys[0] === 10 ? 10 : 5;
        const s = await h.seed([
          { lines: [{ p: "P", qty, price }], discount },
          { lines: [{ p: "P", qty, price: later }] },
        ]);
        const steps = qtys.map((n) => [["P", n]] as Step);
        expect(await inParts(s, steps)).toEqual(figures);
      });

      it("a memo without lines of 5.20: the last return closes with 0.00 left", async () => {
        const s = await h.seed(h.byCategory);
        await h.memo(s, 0, 5.2);
        expect(await inParts(s, five)).toEqual([17.32, 25.98, 6.93, 10.39, 0]);
      });

      it("a memo by hand on one of the returned lines: only what is left of the sale", async () => {
        const s = await h.seed(h.byCategory);
        await h.memo(s, 0, 8, "A", 2);
        const got = await inParts(s, [[["A", 8]], [["B", 5]], [["C", 2]]]);
        expect(sum([8, ...got])).toBeLessThanOrEqual(65.82);
        expect(got.slice(1)).toEqual([17.32, 5.2]);
        await expect(h.memo(s, 0, 1, "A")).rejects.toBeDefined();
      });

      it.each([undefined, "C"])(
        "a memo by hand where a return's memo already sits (line: %s): only what is left",
        async (line) => {
          const s = await h.seed(h.byCategory);
          const some: Step = [
            ["A", 10],
            ["C", 1],
          ];
          expect((await h.back(s, some)).amount).toBe(45.9);
          await h.memo(s, 2, 2, line, line ? 1 : undefined);
          await expect(h.memo(s, 2, 4, line)).rejects.toThrow("(5.2). Already credited: 2.");
          await h.back(s, [["B", 5]]);
          const { room } = (await loadOrderRefundRoom(h.prisma, { orderId: s.orderId }))!;
          expect(room).toBeCloseTo(0.6, 5); // 65.82 less 45.90, 2.00 and 17.32
        },
      );

      it.each([
        [undefined, 10, 0],
        [undefined, 4, 6],
        ["CARD", 10, 0],
        ["CARD", 4, 6],
      ] as const)(
        "the credit memo form's list, refunded by %s: %d of 10 A back, up to %d left",
        async (tender, qty, left) => {
          const s = await h.seed([A, B].map((l) => ({ lines: [l], paid: tender ? 999 : 0 })));
          await h.back(s, [["A", qty]], tender);
          const { invoiceLines } = await h.quoteInline(s, [["B", 1]], { sourceOrderId: s.orderId });
          expect(invoiceLines.map((l: any) => l.leftToCredit)).toEqual([left, 5]);
        },
      );

      describe("one product at two prices, 22.50 on the first invoice and 25.00 on the second", () => {
        const two = (paid = 0) =>
          [2.25, 2.5].map((price) => ({ lines: [{ p: "A", qty: 10, price }], paid }));

        it.each(
          ([undefined, "CASH", "CARD"] as const).flatMap((tender) => [
            { tender, qtys: [5, 5, 5, 5] },
            { tender, qtys: [12, 8] },
            { tender, qtys: [3, 14, 3] },
          ]),
        )("$qtys back ($tender): 47.50", async ({ tender, qtys }) => {
          const s = await h.seed(two(tender && 999));
          const got = await inParts(
            s,
            qtys.map((n): Step => [["A", n]]),
            tender,
          );
          expect(sum(got)).toBe(47.5);
          if (qtys.length === 4) expect(got).toEqual([11.25, 11.25, 12.5, 12.5]);
        });

        it.each([false, true])('both screens, "Record return" first: %s: 47.50', async (first) => {
          const s = await h.seed(two());
          const create = async () => (await h.back(s, [["A", 10]])).amount;
          const record = async () => {
            const { id } = await h.capture(s, [["A", 10]], {}, "STORE_CREDIT");
            return h.given(id);
          };
          const got = first ? [await record(), await create()] : [await create(), await record()];
          expect(sum(got)).toBe(47.5);
        });
      });

      it.each(
        [0, 1].flatMap((off) =>
          ([undefined, "CASH", "CARD"] as const).map((tender) => ({ off, tender })),
        ),
      )(
        "6 back, 8 back, the 6 undone, 12 back; 10.00 off invoice $off ($tender): 90.00",
        async ({ off, tender }) => {
          const discounts = [0, 0];
          discounts[off] = 10;
          const s = await h.seed(
            discounts.map((discount) => ({ lines: [A], discount, paid: tender ? 999 : 0 })),
          );
          const first = await h.back(s, [["A", 6]]);
          const second = await h.back(s, [["A", 8]], tender);
          await h.undo(s, first.id);
          const last = await h.back(s, [["A", 12]], tender);
          expect(sum([second.amount, last.amount])).toBe(90);
        },
      );

      it("4 A back and a memo by hand for 6: the form says 0.00 is left, not 20.00", async () => {
        const s = await h.seed([A, B].map((l) => ({ lines: [l] })));
        await h.back(s, [["A", 4]]);
        await h.memo(s, 0, 30, "A", 6);
        const { headroomRefusal } = await h.quoteInline(s, [["A", 6]], {
          sourceOrderId: s.orderId,
        });
        expect(headroomRefusal).toMatchObject({ requested: 30, remaining: 0 });
      });

      it.each([undefined, "CARD"] as const)(
        "the customer's older memo takes nothing off (%s)",
        async (tender) => {
          const s = await h.seed([A, B].map((l) => ({ lines: [l], paid: tender ? 999 : 0 })));
          await h.olderMemo(s, 20);
          expect(await inParts(s, [AB], tender)).toEqual([70]);
        },
      );

      it("the first invoice's A all back, 20% off the second: what was given counts there", async () => {
        const s = await h.seed([{ lines: [A] }, { lines: [A, B] }]);
        expect((await h.back(s, [["A", 12]])).amount).toBe(60);
        const data = { discount: 14, total: 56 };
        await h.prisma.invoice.update({ where: { id: s.invIds[1] }, data });
        expect(await inParts(s, [[["A", 5]], [["A", 3]]])).toEqual([20, 10]); // 90.00 in all
      });

      it.each(["CARD", "CASH", undefined] as const)(
        'by "Record return" in five (%s): 65.82',
        async (tender) => {
          const s = await h.seed(h.byCategory.map((i) => ({ ...i, paid: 999 })));
          const got: number[] = [];
          for (const step of five) {
            const { total } = await h.quoteInline(s, step);
            const { id } = await h.capture(s, step);
            if (tender) await h.refundInline(s, id, tender, total);
            else await h.creditInline(s, id);
            expect(await h.given(id)).toBe(total);
            got.push(total);
          }
          expect(sum(got)).toBe(65.82);
          await expect(h.capture(s, [["A", 1]])).rejects.toBeDefined();
        },
      );

      it("both screens in turns: 65.82", async () => {
        const s = await h.seed(h.byCategory.map((i) => ({ ...i, card: 999 })));
        const got: number[] = [];
        for (const [i, step] of five.entries())
          if (i % 2) got.push((await h.back(s, step, "CARD")).amount);
          else {
            const { total } = await h.quoteInline(s, step);
            await h.refundInline(s, (await h.capture(s, step)).id, "CARD", total);
            got.push(total);
          }
        expect(sum(got)).toBe(65.82);
      });

      it("one memo over two invoices, then the rest by \"Record return\": the memo's own invoice isn't used up", async () => {
        const s = await h.seed(h.byCategory);
        const some: Step = [
          ["A", 7],
          ["B", 3],
        ];
        const first = await h.back(s, some);
        const got = [first.amount];
        for (const step of [[["B", 2]], [["A", 3]], [["C", 2]]] as Step[]) {
          const { total } = await h.quoteInline(s, step);
          const { id } = await h.capture(s, step, {}, "STORE_CREDIT");
          expect(await h.given(id)).toBe(total);
          got.push(total);
        }
        expect(sum(got)).toBe(65.82);
        const more = h.capture(s, [["B", 1]], {}, "STORE_CREDIT");
        await expect(more).rejects.toBeDefined();
      });

      it('"Record return" of goods of two invoices with 12.00 cash left: 12.00 in cash, the rest as credit', async () => {
        const [a, b] = h.byCategory;
        const s = await h.seed([
          { ...a, paid: 12, card: 31.3 },
          { ...b, card: 999 },
        ]);
        expect(await h.quoteInline(s, AB)).toMatchObject({ total: 60.62, cashLeft: 12 });
        const { id } = await h.capture(s, AB);
        expect(await h.creditInline(s, id, 12)).toMatchObject({ cashPaid: 12 });
        expect([await h.given(id), await h.cashOut(s)]).toEqual([60.62, 12]);
      });

      it("one return of two undone and made again: the same amounts, the invoices owe what they did", async () => {
        const s = await h.seed(h.byCategory);
        const first = await h.back(s, AB);
        const second = await h.back(s, [["C", 2]]);
        await h.undo(s, first.id);
        await expect(h.undo(s, first.id)).rejects.toBeDefined();
        const paid = await h.prisma.invoicePayment.findMany({
          where: { invoiceId: { in: s.invIds }, status: "PAID" },
        });
        expect(sum(paid.map((p) => Number(p.amount)))).toBe(5.2);
        expect([first.amount, second.amount]).toEqual([60.62, 5.2]);
        expect((await h.back(s, AB)).amount).toBe(60.62);
      });

      it("the same return pressed twice at once: one memo of 60.62", async () => {
        const s = await h.seed(h.byCategory);
        const id = await h.received(s, AB);
        await Promise.allSettled([h.refund(s, id, {}), h.refund(s, id, {})]);
        const notes = await h.prisma.creditNote.findMany({ where: { tenantId: s.tenantId } });
        expect(notes.map((n) => Number(n.amount))).toEqual([60.62]);
      });

      it.each([undefined, "CASH"] as const)(
        "two people at once, a return each over the same two invoices (%s): 60.62 in all",
        async (tender) => {
          const paid = tender ? 999 : 0;
          const s = await h.seed(h.byCategory.map((i) => ({ ...i, paid })));
          const steps: Step[] = [
            [
              ["A", 4],
              ["B", 2],
            ],
            [
              ["A", 6],
              ["B", 3],
            ],
          ];
          const ids = [await h.received(s, steps[0]), await h.received(s, steps[1])];
          const press = async (id: string) => h.refund(s, id, (await h.press(s, id, tender)).dto);
          await Promise.allSettled(ids.map(press));
          for (const id of ids)
            if ((await h.windowOf(s, id)).status === "RECEIVED") await press(id);
          expect(sum([await h.given(ids[0]), await h.given(ids[1])])).toBe(60.62);
        },
      );

      it("the customer's portal and a driver read the saved amount, and no staff figures before it", async () => {
        const s = await h.seed(h.byCategory);
        const id = await h.received(s, AB);
        expect(await h.seenBy(s, id, "CUSTOMER")).not.toHaveProperty("refundable");
        await h.refund(s, id, {});
        for (const role of ["CUSTOMER", "DRIVER", "OPERATOR", "TENANT_ADMIN"])
          expect(Number((await h.seenBy(s, id, role)).refundAmount)).toBe(60.62);
      });

      describe("one return over three unpaid or part paid invoices pays each its own share", () => {
        const paidBy = async (s: Awaited<ReturnType<typeof h.seed>>) => {
          const rows = await h.prisma.invoicePayment.findMany({
            where: { invoiceId: { in: s.invIds }, method: "CREDIT_NOTE", status: "PAID" },
          });
          return s.invIds.map((id) =>
            sum(rows.filter((p) => p.invoiceId === id).map((p) => Number(p.amount))),
          );
        };

        it("unpaid: 43.30, 17.32 and 5.20 off, all three paid, and the answer names all three", async () => {
          const s = await h.seed(h.byCategory);
          const answer: any = await h.refund(s, await h.received(s, atOnce[0]), {});
          expect(await paidBy(s)).toEqual([43.3, 17.32, 5.2]);
          const all = { several: true, applied: 65.82, balanceDue: 0, kept: 0 };
          expect(answer.creditApplied).toMatchObject(all);
          expect(answer.creditApplied.invoiceNumber.split(", ")).toHaveLength(3);
        });

        it("the first one 40.00 paid: 3.30 off it, the rest is kept as credit", async () => {
          const [a, b, c] = h.byCategory;
          const s = await h.seed([{ ...a, paid: 40 }, b, c]);
          const answer: any = await h.refund(s, await h.received(s, atOnce[0]), {});
          expect(await paidBy(s)).toEqual([3.3, 17.32, 5.2]);
          expect(answer.creditApplied).toMatchObject({ applied: 25.82, kept: 40 });
        });

        it("goods from two of them: the third is left alone", async () => {
          const s = await h.seed(h.byCategory);
          await h.refund(s, await h.received(s, AB), {});
          expect(await paidBy(s)).toEqual([43.3, 17.32, 0]);
        });
      });
    });

    it("no discount: the figures are what they were", async () => {
      const s = await h.seed(h.byCategory.map((i) => ({ ...i, discount: 0 })));
      expect(await inParts(s, five)).toEqual([21.65, 32.48, 8.66, 12.99, 6.5]);
    });

    it("one invoice, store credit: as before, 65.82", async () => {
      expect(sum(await inParts(await h.seed([one]), five))).toBe(65.82);
    });

    it.each(["CASH", "CARD", "CHECK"] as const)("paid, refunded in %s", async (tender) => {
      const s = await h.seed([{ ...one, paid: 999 }]);
      expect(sum(await inParts(s, five, tender))).toBe(65.82);
    });

    it("some steps in cash, some as store credit", async () => {
      const s = await h.seed([{ ...one, paid: 999 }]);
      const got: number[] = [];
      for (const [i, step] of five.entries())
        got.push((await h.back(s, step, i % 2 ? undefined : "CASH")).amount);
      expect(sum(got)).toBe(65.82);
    });

    it("cash, store credit, then cash: the last return takes the cent of rounding", async () => {
      const a = { p: "A", qty: 7, price: 0.99, taxRate: 0.02 };
      const s = await h.seed([{ lines: [a], discount: 0.69, paid: 999 }]);
      const got = [
        await h.back(s, [["A", 2]], "CASH"),
        await h.back(s, [["A", 3]]),
        await h.back(s, [["A", 2]], "CASH"),
      ];
      expect(got.map((g) => g.amount)).toEqual([1.81, 2.74, 1.81]); // 6.36 billed
    });

    it("the same with a delivery fee: the goods end at exactly what they cost, the fee stays", async () => {
      const a = { p: "A", qty: 7, price: 0.99, taxRate: 0.02 };
      const s = await h.seed([{ lines: [a], discount: 1.39, fee: 7, paid: 999 }]);
      const goods = refundableLineShare({
        invoice: refundableInvoiceOf(await h.bill(s, 0)),
        lineId: (await h.bill(s, 0)).items.find((it) => it.productId)!.id,
        returnedQty: 7,
        prior: { qty: 0, net: 0, tax: 0, categoryTax: 0 },
      }).total;
      const got = [
        await h.back(s, [["A", 2]], "CASH"),
        await h.back(s, [["A", 3]]),
        await h.back(s, [["A", 2]], "CASH"),
      ];
      expect(sum(got.map((g) => g.amount))).toBe(goods);
    });

    it.each([
      ["two rates of tax", { lines: [{ ...A, taxRate: 0.0825 }, { ...B, taxRate: 0.02 }, C] }],
      ["a delivery fee", { lines: [A, B, C], taxRate: 0.0825, fee: 7 }],
      ["7% off", { lines: [A, B, C], discount: 5.32, taxRate: 0.0825 }],
    ] as Array<[string, any]>)("%s: the steps add up to the one-step refund", async (_, bill) => {
      const paid = [{ discount: 9, card: 999, ...bill }];
      const [whole] = await inParts(await h.seed(paid), atOnce, "CARD");
      expect(sum(await inParts(await h.seed(paid), five, "CARD"))).toBe(whole);
    });

    it("the first step undone and returned again", async () => {
      const s = await h.seed([one]);
      const first = await h.back(s, five[0]);
      await h.undo(s, first.id);
      expect(await inParts(s, five)).toEqual([17.32, 25.98, 6.93, 10.39, 5.2]);
    });

    it("a refund lowered to 10.00 stays lowered: the later steps don't make it up", async () => {
      const s = await h.seed([{ ...one, card: 999 }]);
      const { id } = await h.back(s, five[0], "CARD");
      await h.prisma.return.update({ where: { id }, data: { refundAmount: 10 } });
      expect(await inParts(s, five.slice(1), "CARD")).toEqual([25.98, 6.93, 10.39, 5.2]);
    });

    const fivePaid = { ...one, paid: 999 };
    const upToLast = [17.32, 25.98, 6.93, 10.39];

    it.each([
      ["one paid invoice, in cash", [fivePaid], 5, "CASH", 0.2],
      ["one paid invoice, by card", [fivePaid], 5, "CARD", 0.2],
      ["one invoice, store credit", [one], 5, undefined, 0.2],
      ["one paid invoice, 5.20", [fivePaid], 5.2, "CASH", 0],
    ] as Array<[string, any, number, Tender | undefined, number]>)(
      "a memo without lines, %s: the last return gives what is left",
      async (_, bills, amount, tender, last) => {
        const s = await h.seed(bills);
        await h.memo(s, 0, amount);
        expect(await inParts(s, five, tender)).toEqual([...upToLast, last]);
      },
    );

    describe("62.00 paid in cash and 3.82 by card, four cash refunds", () => {
      const last = async () => {
        const s = await h.seed([{ ...one, paid: 62, card: 3.82 }]);
        expect(await inParts(s, five.slice(0, 4), "CASH")).toEqual(upToLast);
        return { s, id: await h.received(s, five[4]) };
      };

      it("the fifth in cash: 1.38 in cash and 3.82 as store credit, one memo of 5.20", async () => {
        const { s, id } = await last();
        expect(await h.windowOf(s, id)).toMatchObject({ refundable: 5.2, cashLeft: 1.38 });
        const { dto } = await h.press(s, id, "CASH");
        expect(await h.refund(s, id, dto)).toMatchObject({ cashPaid: 1.38 });
        const row = await h.prisma.return.findUniqueOrThrow({ where: { id } });
        expect(row).toMatchObject({ refundMethod: "CREDIT_NOTE", refundTender: null });
        const note = await h.prisma.creditNote.findUniqueOrThrow({
          where: { id: row.creditNoteId! },
        });
        expect([row.refundAmount, note.amount, note.amountUsed].map(Number)).toEqual([
          5.2, 5.2, 1.38,
        ]);
        expect(await h.windowOf(s, id)).toMatchObject({
          cashPaid: 1.38,
          refundAmount: row.refundAmount,
        });
        expect(await h.cashOut(s)).toBe(62);
      });

      it("an older page's cash press is refused as on master, and nothing is written", async () => {
        const { s, id } = await last();
        await expect(
          h.refund(s, id, { method: "EXTERNAL_REFUND", tender: "CASH" }),
        ).rejects.toMatchObject({
          response: { code: "REFUND_EXCEEDS_CASH_PAID", maxCashRefund: 1.38 },
        });
        expect((await h.windowOf(s, id)).status).toBe("RECEIVED");
      });

      it.each(["CARD", "CHECK", undefined] as const)(
        "the fifth by %s: all 5.20",
        async (tender) => {
          const { s, id } = await last();
          await h.refund(s, id, (await h.press(s, id, tender)).dto);
          expect(await h.given(id)).toBe(5.2);
        },
      );

      it('the fifth by "Record return" in cash: 1.38 in cash and 3.82 as store credit', async () => {
        const s = await h.seed([{ ...one, paid: 62, card: 3.82 }]);
        await inParts(s, five.slice(0, 4), "CASH");
        const ret = await h.capture(s, five[4]);
        await expect(h.refundInline(s, ret.id, "CASH", 5.2)).rejects.toMatchObject({
          response: { code: "REFUND_EXCEEDS_CASH_PAID", cashLeft: 1.38 },
        });
        expect(await h.creditInline(s, ret.id, 1.38)).toMatchObject({ cashPaid: 1.38 });
        expect(await h.given(ret.id)).toBe(5.2); // master refunds less each time, so there its 5.20 still fits the cash
        expect(await h.cashOut(s)).toBe(62);
      });

      it.each(["CARD", "store credit"])(
        'the last goods by "Record return" are 3.85 with 3.84 left: 3.84 everywhere, by %s',
        async (how) => {
          const lines = [
            { p: "A", qty: 7, price: 5 },
            { p: "B", qty: 2, price: 4 },
          ];
          const s = await h.seed([{ lines, discount: 12.47, taxRate: 0.0825, card: 33.05 }]);
          const record = async (step: Step) => {
            const quote = await h.quoteInline(s, step);
            const ret = await h.capture(s, step);
            expect(inlineReturnAmount(ret)).toBe(quote.total);
            return { quote, ret };
          };
          const card = async ({ quote, ret }: Awaited<ReturnType<typeof record>>) => {
            await h.refundInline(s, ret.id, "CARD", quote.total);
            return h.given(ret.id);
          };
          const given = [
            await card(await record([["B", 2]])),
            await card(await record([["A", 1]])),
          ];
          given.push((await h.back(s, [["A", 3]], "CARD")).amount);
          given.push((await h.back(s, [["A", 2]], "CARD")).amount);
          const last = await record([["A", 1]]);
          expect(last.quote).toMatchObject({ total: 3.84, headroomRefusal: null });
          expect(last.quote.productBreakdown[s.products.A].total).toBe(3.84);
          if (how === "CARD") given.push(await card(last));
          else {
            await h.creditInline(s, last.ret.id);
            const [note] = await h.prisma.creditNote.findMany({ where: { tenantId: s.tenantId } });
            expect(Number(note.amount)).toBe(3.84);
            expect((await loadAvailableCredit(h.prisma as any, s.customerId)).total).toBe(3.84);
            given.push(Number(note.amount));
          }
          expect(given.slice(1)).toEqual([3.84, 11.53, 7.69, 3.84]);
          expect(Math.round(given.reduce((t, n) => t + n * 100, 0))).toBe(3305);
        },
      );

      describe('the last goods by "Record return" over several sales, each a cent short', () => {
        type Seed = Awaited<ReturnType<typeof h.seed>>;
        const goods = (a: number, b: number) => [
          { p: "A", qty: a, price: 5 },
          { p: "B", qty: b, price: 3 },
        ];
        const record = async (s: Seed, step: Step) => {
          const ret = await h.capture(s, step);
          await h.refundInline(s, ret.id, "CARD", inlineReturnAmount(ret));
        };
        /** Quote, save, store credit: one figure in all three. */
        const lastAsCredit = async (s: Seed, step: Step, amount: number) => {
          const before = (await loadAvailableCredit(h.prisma as any, s.customerId)).total;
          expect(await h.quoteInline(s, step)).toMatchObject({
            total: amount,
            headroomRefusal: null,
          });
          const { id } = await h.capture(s, step);
          await h.creditInline(s, id);
          const ret = await h.prisma.return.findUniqueOrThrow({ where: { id } });
          const memo = { where: { id: ret.creditNoteId! } };
          const note = await h.prisma.creditNote.findUniqueOrThrow(memo);
          expect(Number(note.amount)).toBe(amount);
          const after = (await loadAvailableCredit(h.prisma as any, s.customerId)).total;
          expect(r2(after - before)).toBe(amount);
        };
        const nothingLeft = async (sales: Seed[]) => {
          for (const { orderId } of sales)
            expect((await loadOrderRefundRoom(h.prisma, { orderId }))!.room).toBeCloseTo(0, 5);
        };

        it("two sales: 9.15 and 2.56, where the goods come to 9.16 and 2.57", async () => {
          const bill = { taxRate: 0.0825, card: 999 };
          const s = await h.seed([{ ...bill, lines: goods(2, 3), discount: 1.14 }]);
          const other = await h.seed([{ ...bill, lines: goods(4, 4), discount: 6.72 }], s);
          await record(s, [["B", 2]]);
          await h.back(other, [["B", 1]], "CARD");
          await record(s, [["A", 3]]);
          await record(s, [["A", 1]]);
          await h.back(s, [["A", 1]], "CARD");
          await record(s, [["A", 1]]);
          await lastAsCredit(s, [["B", 4]], 11.71);
          await nothingLeft([s, other]); // each gave exactly its bill
        });

        const sales = async (memos: number[]) => {
          const all: Seed[] = [];
          for (const cents of memos) {
            all.push(await h.seed([{ lines: [{ p: "A", qty: 2, price: 5 }], card: 10 }], all[0]));
            await h.memo(all[all.length - 1], 0, cents);
          }
          return all;
        };

        it("three sales: 9.99 of each", async () => {
          const all = await sales([0.01, 0.01, 0.01]);
          await lastAsCredit(all[0], [["A", 6]], 29.97);
          await nothingLeft(all);
        });

        describe("the last goods, worth a cent less than their sale has left, take it", () => {
          const taxed = { taxRate: 0.0825, card: 999 };
          const lines = [
            { p: "A", qty: 5, price: 5 },
            { p: "B", qty: 1, price: 0.99 },
          ];
          const one = { ...taxed, lines, discount: 7.28 }; // 20.25

          it("goods of two sales in four returns: 32.44 of 32.44, not 32.43", async () => {
            const s = await h.seed([one]);
            const more = [
              { p: "A", qty: 2, price: 5 },
              { p: "B", qty: 3, price: 0.99 },
            ];
            const other = await h.seed([{ lines: more, discount: 0.78, card: 999 }], s);
            await record(s, [["A", 5]]);
            await record(s, [["B", 4]]);
            expect((await h.back(s, [["A", 1]], "CARD")).amount).toBe(3.89);
            await lastAsCredit(s, [["A", 1]], 3.9);
            await nothingLeft([s, other]);
          });

          it("in cash: the drawer gave 20.25", async () => {
            const s = await h.seed([{ ...one, card: 0, paid: 20.25 }]);
            const till = { counterSale: true, registerKey: "COUNTER" };
            const order = await h.prisma.order.update({ where: { id: s.orderId }, data: till });
            const inCash = async (step: Step) => {
              const ret = await h.capture(s, step);
              await h.refundInline(s, ret.id, "CASH", inlineReturnAmount(ret));
              return h.given(ret.id);
            };
            await inCash([["A", 3]]);
            await inCash([["B", 1]]);
            await h.back(s, [["A", 1]], "CASH");
            expect(await inCash([["A", 1]])).toBe(3.9);
            const day = {
              start: new Date(Date.now() - 86_400_000),
              end: new Date(Date.now() + 60_000),
            };
            const facts = await readWindowFacts(
              h.prisma as any,
              s.tenantId,
              tillRegisterOfSale(order)!,
              day as any,
            );
            expect(foldDayClose(facts).cashRefunds).toBe(20.25);
            await nothingLeft([s]);
          });

          it("a walk-in: the quote says 3.90 and the card gives it", async () => {
            const s = await h.seed([one]);
            const walkIn = { isWalkIn: true };
            await h.prisma.customer.update({ where: { id: s.customerId }, data: walkIn });
            await record(s, [["A", 3]]);
            await record(s, [["B", 1]]);
            await h.back(s, [["A", 1]], "CARD");
            const quote = await h.quoteInline(
              s,
              [["A", 1]],
              { sourceOrderId: s.orderId },
              "inline",
            );
            expect(quote.total).toBe(3.9);
            await record(s, [["A", 1]]);
            await nothingLeft([s]);
          });

          it("the last goods of two sales in one press: a cent for each", async () => {
            const all: Seed[] = [];
            for (let n = 0; n < 2; n++) {
              const s = await h.seed([{ lines: [{ p: "A", qty: 2, price: 5 }], card: 10 }], all[0]);
              const { id } = await h.back(s, [["A", 1]], "CARD");
              const less = { refundAmount: 4.99, creditSubtotal: 4.99 };
              await h.prisma.return.update({ where: { id }, data: less });
              all.push(s);
            }
            await lastAsCredit(all[0], [["A", 2]], 10.02);
            await nothingLeft(all);
          });
        });

        it("no sale gives a second cent: two cents short is refused, as on master", async () => {
          const all = await sales([0.01, 0.02]);
          await expect(h.capture(all[0], [["A", 4]])).rejects.toMatchObject({
            response: { code: "RETURN_REFUND_OVER_LINE_HEADROOM", remaining: 9.98 },
          });
        });
      });

      it("only staff read the new figures", async () => {
        const { s, id } = await last();
        const customer = await h.seenBy(s, id, "CUSTOMER");
        expect(customer).not.toHaveProperty("cashLeft");
        expect(customer).not.toHaveProperty("refundable");
      });
    });

    describe("a discounted bill paid part in cash: one press", () => {
      const bill = async (paid: number) => h.seed([{ ...one, paid, card: r2(65.82 - paid) }]);

      it.each([
        [42, [17.32, 25.98], 24.68], // master 21.98
        [60, [17.32, 25.98, 6.93, 10.39], 9.77], // master 8.79
      ])("%d in cash: all of it, the last with %3$d in cash", async (paid, figures, cash) => {
        const s = await bill(paid);
        const n = figures.length - 1;
        expect(await inParts(s, five.slice(0, n), "CASH")).toEqual(figures.slice(0, n));
        expect(await h.back(s, five[n], "CASH")).toMatchObject({ amount: figures[n], cash });
        expect(await h.cashOut(s)).toBe(paid);
      });

      it("33.00 in cash, the first refund lowered to 10.00: then 23.00 in cash of 25.98", async () => {
        const s = await bill(33);
        const { id } = await h.back(s, five[0], "CASH");
        await h.prisma.return.update({ where: { id }, data: { refundAmount: 10 } });
        expect(await h.back(s, five[1], "CASH")).toMatchObject({ amount: 25.98, cash: 23 });
      });

      it("24.00 in cash, 4 A refunded by card: then 24.00 in cash of 25.98", async () => {
        const s = await bill(24);
        await h.back(s, five[0], "CARD");
        expect(await h.back(s, five[1], "CASH")).toMatchObject({ amount: 25.98, cash: 24 });
      });

      it("10.00 in cash, the first refund of 17.32: 10.00 in cash (master refused)", async () => {
        const s = await bill(10);
        expect(await h.back(s, five[0], "CASH")).toMatchObject({ amount: 17.32, cash: 10 });
      });

      it("no cash left, and a press that says so: all store credit, no 0.00 payout", async () => {
        const s = await bill(0);
        expect(await h.back(s, five[0], "CASH")).toMatchObject({ amount: 17.32, cash: 0 });
        expect(await h.prisma.customerRefund.count({ where: { tenantId: s.tenantId } })).toBe(0);
      });

      it("after a mixed one no cash is left; the next goes back by card, all of it", async () => {
        const s = await bill(24);
        expect((await h.back(s, five[1], "CASH")).cash).toBe(24);
        const id = await h.received(s, five[0]);
        const window = await h.windowOf(s, id);
        expect(window.cashLeft).toBe(0);
        await h.refund(s, id, (await h.press(s, id, "CARD")).dto);
        expect(await h.given(id)).toBe(window.refundable);
        expect(await h.cashOut(s)).toBe(24);
      });

      it("a walk-in with 10.00 left: no store credit, so cash is refused and card gives all", async () => {
        const s = await bill(10);
        await h.prisma.customer.update({ where: { id: s.customerId }, data: { isWalkIn: true } });
        const id = await h.received(s, five[0]);
        await expect(h.refund(s, id, (await h.press(s, id, "CASH")).dto)).rejects.toBeDefined();
        await expect(
          h.refund(s, id, { method: "EXTERNAL_REFUND", tender: "CASH", amountShown: 17.32 }),
        ).rejects.toMatchObject({ response: { code: "REFUND_EXCEEDS_CASH_PAID" } });
        expect((await h.windowOf(s, id)).status).toBe("RECEIVED");
        await h.refund(s, id, (await h.press(s, id, "CARD")).dto);
        expect(await h.given(id)).toBe(17.32);
      });

      it.each([10, 26])("%d in cash, two cash refunds at once: never more out", async (paid) => {
        const s = await bill(paid);
        const ids = [await h.received(s, five[0]), await h.received(s, five[1])];
        const dtos = [
          (await h.press(s, ids[0], "CASH")).dto,
          (await h.press(s, ids[1], "CASH")).dto,
        ];
        const press = () =>
          Promise.allSettled(ids.map((id, n) => h.refund(s, id, dtos[n]).catch((e) => e)));
        await press();
        expect(await h.cashOut(s)).toBeLessThanOrEqual(paid);
        // whichever was told that the cash had gone reads the new figures, and the same press works
        for (const id of ids)
          if ((await h.windowOf(s, id)).status === "RECEIVED")
            await h.refund(s, id, (await h.press(s, id, "CASH")).dto);
        expect(sum([await h.given(ids[0]), await h.given(ids[1])])).toBe(43.3);
        expect(await h.cashOut(s)).toBe(paid);
      });

      it("the cash changed while the window was open: nothing is saved, the new figures work", async () => {
        const s = await bill(24);
        const id = await h.received(s, five[1]);
        const { dto } = await h.press(s, id, "CASH");
        await h.back(s, five[0], "CASH");
        await expect(h.refund(s, id, dto)).rejects.toMatchObject({
          response: { code: "RETURN_REFUND_BASIS_CHANGED" },
        });
        expect((await h.windowOf(s, id)).status).toBe("RECEIVED");
        expect(await h.refund(s, id, (await h.press(s, id, "CASH")).dto)).toMatchObject({
          cashPaid: 6.68,
        });
        expect(await h.given(id)).toBe(25.98);
      });

      it("the pay-out fails: all of it is store credit, and the answer says no cash", async () => {
        const s = await bill(24);
        (recordRefundInTx as jest.Mock).mockRejectedValueOnce(new Error("day closed"));
        expect(await h.back(s, five[1], "CASH")).toMatchObject({ amount: 25.98, cash: 0 });
        expect(await h.cashOut(s)).toBe(0);
      });

      describe("a refund in both parts is undone: the cash is billed, and the sale has its cash again", () => {
        const fifty = () =>
          h.seed([{ lines: [{ p: "A", qty: 10, price: 5 }], paid: 12, card: 38 }]);
        const cashBack = async (s: any) => {
          const id = await h.received(s, [["A", 2]]);
          expect((await h.windowOf(s, id)).cashLeft).toBe(12);
          await h.refund(s, id, (await h.press(s, id, "CASH")).dto);
          expect((await h.windowOf(s, id)).refundTender).toBe("CASH");
          expect(await h.given(id)).toBe(10);
        };

        it.each<[string, (s: any) => Promise<string>]>([
          ["Create Return", async (s) => (await h.back(s, [["A", 6]], "CASH")).id],
          [
            "Record return",
            async (s) => {
              const { id } = await h.capture(s, [["A", 6]]);
              await h.creditInline(s, id, 12);
              return id;
            },
          ],
          [
            "store credit, then 12.00 paid out on the memo's page",
            async (s) => {
              const { id } = await h.back(s, [["A", 6]]);
              await h.payOut(s, id, 12);
              return id;
            },
          ],
        ])("%s", async (_, give) => {
          const s = await fifty();
          const id = await give(s);
          for (const old of [undefined, { expectedCash: 5 }])
            await expect(h.undo(s, id, old)).rejects.toBeDefined();
          expect((await h.windowOf(s, id)).status).toBe("REFUNDED");
          const done: any = await h.undo(s, id, { expectedCash: 12 });
          expect(done.cashInvoice.amount).toBe(12);
          expect((await h.windowOf(s, id)).status).toBe("CANCELLED");
          await cashBack(s);
        });

        it("the older invoice owes the 12.00 again, and it is paid in cash once more: 12.00 left", async () => {
          const s = await h.seed([{ lines: [{ p: "A", qty: 4, price: 5 }], paid: 12, card: 8 }]);
          const [invoiceId] = s.invIds;
          await h.prisma.invoicePayment.updateMany({
            where: { invoiceId, method: "CREDIT_CARD" },
            data: { paidAt: new Date(Date.now() - 3_600_000) },
          });
          const { id } = await h.back(s, [["A", 4]], "CASH");
          await h.undo(s, id, { expectedCash: 12, olderInvoiceId: invoiceId, olderOwes: 12 });
          await h.prisma.invoicePayment.create({
            data: { tenantId: s.tenantId, invoiceId, amount: 12, method: "CASH", status: "PAID" },
          });
          await h.prisma.invoice.update({ where: { id: invoiceId }, data: { status: "PAID" } });
          await cashBack(s);
        });
      });
    });

    describe('"Record return" with less cash left than the refund', () => {
      const plain = (cash: number): any => ({ lines: [A], paid: cash, card: 50 - cash });
      const pending = async (cash: number) => {
        const s = await h.seed([plain(cash)]);
        const ret = await h.capture(s, [["A", 6]]); // 30.00
        return { s, id: ret.id as string };
      };
      const memoOf = async (id: string) => {
        const row = await h.prisma.return.findUniqueOrThrow({ where: { id } });
        return h.prisma.creditNote.findUniqueOrThrow({ where: { id: row.creditNoteId! } });
      };

      it("12.00 left of 30.00: one memo, 12.00 paid out of it; a retry answers the same", async () => {
        const { s, id } = await pending(12);
        const first = await h.creditInline(s, id, 12);
        expect(first).toMatchObject({
          status: "REFUNDED",
          refundMethod: "CREDIT_NOTE",
          cashPaid: 12,
        });
        expect(await h.creditInline(s, id, 12)).toMatchObject({ cashPaid: 12 });
        const note = await memoOf(id);
        expect([note.amount, note.amountUsed].map(Number)).toEqual([30, 12]);
        expect(await h.prisma.creditNote.count({ where: { tenantId: s.tenantId } })).toBe(1);
        expect(await h.cashOut(s)).toBe(12);
        expect(await h.windowOf(s, id)).toMatchObject({ cashPaid: 12 });
      });

      it("goods of two sales, 12.00 and 5.00 of cash: 17.00 in cash, each sale its own", async () => {
        const s = await h.seed([plain(12)]);
        const other = await h.seed([plain(5)], s);
        const ret = await h.capture(s, [["A", 16]]); // 80.00: all of one sale, 6 of the other
        await expect(h.refundInline(s, ret.id, "CASH", 80)).rejects.toMatchObject({
          response: { cashLeft: 17 },
        });
        expect(await h.creditInline(s, ret.id, 17)).toMatchObject({ cashPaid: 17 });
        expect([await h.cashOut(s), await h.cashOut(other)]).toEqual([12, 5]);
        expect(Number((await memoOf(ret.id)).amount)).toBe(80);
      });

      it("credit put on an open order never takes the cash part", async () => {
        const sold = await h.seed([plain(12)]);
        const open = await h.seed([{ lines: [B] }], sold); // 20.00, not paid
        const ret = await h.capture({ ...open, products: sold.products }, [["A", 6]]);
        expect(await h.creditInline(open, ret.id, 12)).toMatchObject({ cashPaid: 12 });
        expect(Number((await h.bill(open, 0)).total)).toBe(20);
        const paid = await h.prisma.invoicePayment.findMany({
          where: { invoiceId: open.invIds[0] },
        });
        expect(sum(paid.map((p) => Number(p.amount)))).toBe(18);
      });

      it("the quote says the cash left before the press: 18.20, then 11.60, then none", async () => {
        const s = await h.seed([plain(18.2)]);
        const left = async (n: number) => (await h.quoteInline(s, [["A", n]])).cashLeft;
        expect([await left(3), await left(4)]).toEqual([undefined, 18.2]);
        await h.back(s, [["A", 1]], "CASH");
        const ret = await h.capture(s, [["A", 4]]);
        await h.creditInline(s, ret.id, 13.2); // refused unless it is the figure the save checks
        expect([await left(1), await h.cashOut(s)]).toEqual([0, 18.2]);
      });

      it("the quote over two sales: 12.00 and 5.00 of cash, 17.00", async () => {
        const s = await h.seed([plain(12)]);
        await h.seed([plain(5)], s);
        expect(await h.quoteInline(s, [["A", 16]])).toMatchObject({ total: 80, cashLeft: 17 });
      });

      it("another refund took cash meanwhile: nothing is saved, and the new figure works", async () => {
        const { s, id } = await pending(12);
        await h.back(s, [["A", 1]], "CASH"); // 5.00
        await expect(h.creditInline(s, id, 12)).rejects.toMatchObject({
          response: { code: "REFUND_EXCEEDS_CASH_PAID", cashLeft: 7 },
        });
        expect(await h.windowOf(s, id)).toMatchObject({ status: "RECEIVED", creditNoteId: null });
        expect(await h.creditInline(s, id, 7)).toMatchObject({ cashPaid: 7 });
      });

      it("the pay-out fails: all of it is store credit, and the answer says no cash", async () => {
        const { s, id } = await pending(12);
        (recordRefundInTx as jest.Mock).mockRejectedValueOnce(new Error("day closed"));
        expect(await h.creditInline(s, id, 12)).toMatchObject({ cashPaid: 0 });
        expect(Number((await memoOf(id)).amountUsed)).toBe(0);
      });

      it("a walk-in: no store credit, so no split; card gives all", async () => {
        const { s, id } = await pending(12);
        await h.prisma.customer.update({ where: { id: s.customerId }, data: { isWalkIn: true } });
        await expect(h.creditInline(s, id, 12)).rejects.toBeDefined();
        await h.refundInline(s, id, "CARD", 30);
        expect(await h.given(id)).toBe(30);
      });
    });

    it.each(["CASH", "CARD", "CHECK"] as const)(
      "a page loaded before the release (%s, no amountShown): shows 21.98 and saves 21.98, as before",
      async (tender) => {
        const s = await h.seed([{ ...one, paid: 999 }]);
        await h.back(s, five[0], tender);
        const id = await h.received(s, five[1]);
        expect(await h.windowOf(s, id)).toMatchObject({ refundEstimate: 21.98, refundable: 25.98 });
        await h.refund(s, id, { method: "EXTERNAL_REFUND", tender });
        expect(await h.given(id)).toBe(21.98);
      },
    );

    it("two returns open at once: each saves its own goods, one refund each", async () => {
      const s = await h.seed([{ ...one, paid: 999 }]);
      const [first, second] = [await h.received(s, five[0]), await h.received(s, five[1])];
      const { dto } = await h.press(s, second, "CASH");
      await h.refund(s, first, (await h.press(s, first, "CASH")).dto);
      await h.refund(s, second, dto);
      expect([await h.given(first), await h.given(second)]).toEqual([17.32, 25.98]);
      await expect(h.refund(s, second, dto)).rejects.toMatchObject({ status: 400 });
    });

    describe("a credit memo on the order", () => {
      it.each([undefined, "CASH", "CARD"] as const)(
        "given for this sale while the window shows 5.20 (%s): 0.20 is saved",
        async (tender) => {
          const s = await h.seed([tender ? fivePaid : one]);
          await inParts(s, five.slice(0, 4), tender);
          const id = await h.received(s, five[4]);
          const { shown, dto } = await h.press(s, id, tender);
          expect(shown).toBe(5.2);
          await h.memo(s, 0, 5);
          await h.refund(s, id, dto);
          expect(await h.given(id)).toBe(0.2);
        },
      );

      it.each([
        ["one invoice, store credit", [A], undefined],
        ["one invoice, cash", [A], "CASH"],
        ["one invoice, card", [A], "CARD"],
      ] as const)("the customer's older one takes nothing off: %s", async (_n, goods, tender) => {
        const bill = goods.map((l) => ({ lines: [l], paid: tender ? 999 : 0 }));
        const all = goods.map((l) => [l.p, l.qty] as [string, number]);
        const s = await h.seed(bill);
        await h.olderMemo(s, 20);
        expect(await inParts(s, [all], tender)).toEqual([s.billed]); // 50.00, no discount
        const t = await h.seed(bill);
        await h.olderMemo(t, 20);
        expect(await inParts(t, [[["A", 4]], [["A", 6]]], tender)).toEqual([20, 30]);
      });
    });

    describe("never above what the goods are billed at now", () => {
      const bill = [{ lines: [A], discount: 10 }];

      it.each([true, false])(
        "4 A refunded before billing at 20.00, on the order's list: %s; then 6 A",
        async (ticked) => {
          const s = await h.seed(bill);
          const where = { id: { in: s.invIds } };
          await h.prisma.invoice.updateMany({ where, data: { orderId: null } });
          const first = await h.back(s, [["A", 4]]);
          await h.prisma.invoice.updateMany({ where, data: { orderId: s.orderId } });
          const row = await h.prisma.return.findUniqueOrThrow({ where: { id: first.id } });
          const base = { tenantId: s.tenantId, creditNoteId: row.creditNoteId! };
          const link = { ...base, orderId: s.orderId };
          if (ticked) await h.prisma.orderCreditNote.create({ data: link as any });
          const next = await h.back(s, [["A", 6]]);
          expect([first.amount, next.amount]).toEqual([20, 20]); // ticked it was 24.00
        },
      );

      it.each([
        [[6], [20]], // was 24.00
        [
          [3, 3],
          [12, 8],
        ],
      ])(
        "10.00 off is put on the draft after 4 A gave 20.00: %j A give %j",
        async (qtys, figures) => {
          const s = await h.seed([{ lines: [A] }]);
          expect((await h.back(s, [["A", 4]])).amount).toBe(20);
          const data = { discount: 10, total: 40 };
          await h.prisma.invoice.update({ where: { id: s.invIds[0] }, data });
          expect(
            await inParts(
              s,
              qtys.map((n) => [["A", n]] as Step),
            ),
          ).toEqual(figures);
        },
      );
    });

    describe("the discount changes after 4 of 10 A came back", () => {
      const TEN = { p: "A", qty: 10, price: 5 };
      type Seed = Awaited<ReturnType<typeof h.seed>>;
      const bill = (discount: number, taxRate: number) => {
        const tax = r2((50 - discount) * taxRate);
        return { discount, taxAmount: tax, total: r2(50 - discount + tax) };
      };
      const giveBack = async (s: Seed, n: number, door: string, tender?: Tender) => {
        if (door === "Create Return") return (await h.back(s, [["A", n]], tender)).amount;
        const { total, cashLeft } = await h.quoteInline(s, [["A", n]]);
        const ret = await h.capture(s, [["A", n]]);
        expect(inlineReturnAmount(ret)).toBe(total);
        if (!tender) await h.creditInline(s, ret.id);
        else if (tender === "CASH" && cashLeft) await h.creditInline(s, ret.id, cashLeft);
        else await h.refundInline(s, ret.id, tender, total);
        return h.given(ret.id);
      };
      const cases = (["Create Return", "Record return"] as const).flatMap((door) =>
        (["CARD", "CASH", undefined] as const).flatMap((tender) =>
          [0, 0.0825].map((taxRate) => ({ door, tender, taxRate })),
        ),
      );
      const start = (discount: number, taxRate: number) =>
        h.seed([{ lines: [TEN], discount, taxRate, paid: 999, card: 99 }]);
      const change = (s: Seed, data: ReturnType<typeof bill>) =>
        h.prisma.invoice.update({ where: { id: s.invIds[0] }, data });

      it.each(cases)("5.00 to 10.00: $door, $tender, tax $taxRate", async (c) => {
        const s = await start(5, c.taxRate);
        const first = await giveBack(s, 4, c.door, c.tender);
        const now = bill(10, c.taxRate);
        await change(s, now);
        const last = await giveBack(s, 6, c.door, c.tender);
        expect(r2(first + last)).toBe(now.total);
        if (!c.taxRate) expect([first, last]).toEqual([18, 22]);
      });

      // the last goods also give the 2.00 the first return was short at today's discount: 45.00 billed, 45.00 back
      it.each(cases)("10.00 to 5.00: $door, $tender, tax $taxRate", async (c) => {
        const s = await start(10, c.taxRate);
        const first = await giveBack(s, 4, c.door, c.tender);
        const now = bill(5, c.taxRate);
        await change(s, now);
        const last = await giveBack(s, 6, c.door, c.tender);
        expect([first, last]).toEqual(c.taxRate ? [17.32, 31.39] : [16, 29]);
        expect(r2(first + last)).toBe(now.total);
      });

      it("raised, then the rest in two returns: 18.00, 12.00 and 10.00", async () => {
        for (const door of ["Create Return", "Record return"]) {
          const s = await start(5, 0);
          const got = [await giveBack(s, 4, door, "CARD")];
          await change(s, bill(10, 0));
          got.push(await giveBack(s, 3, door, "CARD"), await giveBack(s, 3, door, "CARD"));
          expect(got).toEqual([18, 12, 10]);
        }
      });

      it("another product still out: the refund counts at the 18.00 it gave, so 6 A give 22.00", async () => {
        const s = await h.seed([{ lines: [TEN, B], discount: 7, card: 999 }]); // 70.00, 10% off
        expect(await giveBack(s, 4, "Create Return", "CARD")).toBe(18);
        await change(s, { discount: 14, taxAmount: 0, total: 56 });
        expect(await giveBack(s, 6, "Create Return", "CARD")).toBe(22);
      });

      it("a price lowered by hand stays lowered", async () => {
        const s = await start(5, 0);
        const low = { creditUnitPrice: 1, overrideReason: "worn" };
        const ret = await h.capture(s, [["A", 4]], low);
        await h.refundInline(s, ret.id, "CARD", 4);
        await change(s, bill(0, 0));
        expect(await giveBack(s, 6, "Create Return", "CARD")).toBe(30);
      });
    });

    it("cash and store credit in one press: the memo names A, so B can still go down later", async () => {
      const s = await h.seed([{ lines: [A, B], discount: 7, paid: 10, card: 53 }]);
      const { id, amount, cash } = await h.back(s, [["A", 4]], "CASH");
      expect([amount, cash]).toEqual([18, 10]);
      const row = await h.prisma.return.findUniqueOrThrow({ where: { id } });
      const where = { creditNoteId: row.creditNoteId! };
      const items = await h.prisma.creditNoteItem.findMany({ where });
      const line = (await h.bill(s, 0)).items.find((i) => i.productId === s.products.A)!;
      expect(items.map((i) => [i.invoiceItemId, Number(i.qty)])).toEqual([[line.id, 4]]);
    });

    it.each(["Create Return", "Record return"])(
      "one product twice in one return, %s: 40.00",
      async (door) => {
        const s = await h.seed([{ lines: [A], discount: 10, card: 999 }]);
        const twice: Step = [
          ["A", 4],
          ["A", 6],
        ];
        if (door === "Create Return")
          return expect((await h.back(s, twice, "CARD")).amount).toBe(40);
        const { total } = await h.quoteInline(s, twice);
        const ret = await h.capture(s, twice);
        await h.refundInline(s, ret.id, "CARD", total);
        expect(await h.given(ret.id)).toBe(40);
      },
    );

    // with a fee on the bill, part of the 0.03 falls on the fee, so the goods come to 23.98
    it.each([
      [0, 11.97],
      [7, 11.98],
    ])(
      "0.03 off 24.00 of goods, fee %i.00: 12.00, and the rest by Record return is %d",
      async (fee, rest) => {
        const bill = [
          { lines: [A, B, C].map((l) => ({ ...l, qty: 2 })), discount: 0.03, fee, card: 999 },
        ];
        const s = await h.seed(bill);
        const each: Step = [
          ["A", 1],
          ["B", 1],
          ["C", 1],
        ];
        expect((await h.back(s, each)).amount).toBe(12);
        expect((await h.quoteInline(s, each)).total).toBe(rest);
        await h.creditInline(s, (await h.capture(s, each)).id);
        const all: Step = [
          ["A", 2],
          ["B", 2],
          ["C", 2],
        ];
        expect((await h.back(await h.seed(bill), all)).amount).toBe(r2(12 + rest));
      },
    );

    it("a refund stored without its split is counted at list price, as it was made", async () => {
      const s = await h.seed([{ ...one, card: 999 }]);
      const { id } = await h.back(s, five[0], "CARD");
      await h.prisma.return.update({ where: { id }, data: { creditSubtotal: null } });
      expect((await h.back(s, five[1], "CARD")).amount).toBe(21.98);
    });

    it("one invoice, a refund whose memo has no lines", async () => {
      const s = await h.seed([one]);
      const { id } = await h.back(s, five[0]);
      const row = await h.prisma.return.findUniqueOrThrow({ where: { id } });
      await h.prisma.creditNoteItem.deleteMany({ where: { creditNoteId: row.creditNoteId! } });
      expect((await h.back(s, five[1])).amount).toBe(25.98);
    });

    it("a memo typed on the line after 4 A came back is judged as before: 30.00 fits", async () => {
      const s = await h.seed([{ lines: [A, B], discount: 10 }, { lines: [C] }]);
      await h.back(s, five[0]);
      await expect(h.memo(s, 0, 30.01, "A")).rejects.toMatchObject({
        response: { code: "CREDIT_NOTE_OVER_HEADROOM" },
      });
      await h.memo(s, 0, 30, "A");
    });

    it("all back, then one more: nothing more is given", async () => {
      const s = await h.seed([one]);
      await inParts(s, five);
      await expect(h.back(s, [["A", 1]])).rejects.toMatchObject({ status: 400 });
    });
  },
);
