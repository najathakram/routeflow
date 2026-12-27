import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { ReturnsService } from "./returns.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { ReturnUndoService } from "./return-undo";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { MovementType } from "@prisma/client";
import request from "supertest";
import type { INestApplication } from "@nestjs/common";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { ReturnsController } from "./returns.controller";
import { applyStockMovements } from "../inventory/stock-movements";
import { orderStockReference } from "../orders/order-stock";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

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
  const tenantIds: string[] = [];
  let seq = 0;
  let app: INestApplication | undefined;
  /** POST /returns/:id/refund, the body as a page sends it. */
  async function post(s: Seed, id: string, body: object) {
    if (!app) {
      const web = Test.createTestingModule({
        controllers: [ReturnsController],
        providers: [{ provide: ReturnsService, useValue: returns }],
      }).useMocker(() => ({}));
      for (const guard of Reflect.getMetadata("__guards__", ReturnsController))
        web.overrideGuard(guard).useValue({ canActivate: () => true });
      app = (await web.compile()).createNestApplication();
      app.useGlobalPipes(buildGlobalValidationPipe());
      app.use((req: any, _res: any, next: () => void) => {
        const [tenant, user] = String(req.headers["x-seed"]).split("|");
        req.user = { sub: user, role: "OPERATOR", tenantId: tenant };
        return tenantCtx.run(tenant, next as any);
      });
      await listenOnLoopback(app);
    }
    return request(app.getHttpServer())
      .post(`/returns/${id}/refund`)
      .set("x-seed", `${s.tenantId}|${s.userId}`)
      .send(body);
  }

  async function cleanup() {
    await app?.close();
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
  async function seed(invoices: I[]) {
    seq += 1;
    const slug = assertTestTenant(`qa-w3198-${run}-${seq}`, "w3198");
    const tenant = await prisma.tenant.create({ data: { slug, name: slug } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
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
    const products: Record<string, string> = {},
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
  /** `n` pieces of a line were handed over, whatever was billed; `qty` come back through the real receive. */
  async function takenIn(s: Seed, line: string, n: number, qty: number) {
    const { productId } = await prisma.orderItem.update({
      where: { id: s.lines[line] },
      data: { deliveredQty: n, status: "DELIVERED" } as any, // its qty stays at what was billed
    });
    const sold = { productId, type: MovementType.SALE, quantity: -n };
    await inTenant(s, () =>
      prisma.$transaction((tx) =>
        applyStockMovements(tx, s.tenantId, [
          { ...sold, reference: orderStockReference(s.orderId), notes: "CREATE" },
        ]),
      ),
    );
    const id = await received(s, [[line, qty]]);
    await prisma.return.update({ where: { id }, data: { status: "APPROVED" } });
    await inTenant(s, () => returns.receive(id, s.userId, { restock: false }));
    const [item] = await prisma.returnItem.findMany({ where: { returnId: id } });
    return { id, neverBilled: Number(item.neverBilledQty ?? 0) };
  }
  const shownOf = async (s: Seed, id: string) =>
    Number(((await inTenant(s, () => returns.findOne(id))) as any).refundEstimate);
  /** What the return page sends on the first press: the choice, and in cash the amount it shows (with less left, that). */
  async function windowOf(s: Seed, id: string, tender?: Tender) {
    const ret = (await inTenant(s, () => returns.findOne(id, actor(s)))) as any;
    if (!tender) return {};
    const short = tender === "CASH" && ret.cashLeft > 0 && ret.cashLeft < ret.refundEstimate;
    const expectedAmount = Number(short ? ret.cashLeft : ret.refundEstimate);
    return { method: "EXTERNAL_REFUND", tender, expectedAmount };
  }
  const refund = (s: Seed, id: string, dto: object) =>
    inTenant(s, () => returns.processRefund(id, dto as any, actor(s)));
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
    const press = await windowOf(s, id, tender);
    const shown = "expectedAmount" in press ? press.expectedAmount : await shownOf(s, id);
    await refund(s, id, press);
    const row = await prisma.return.findUniqueOrThrow({ where: { id } });
    const amount = Number(row.refundAmount);
    expect(amount).toBe(shown);
    return { id, amount };
  }
  const undo = (s: Seed, id: string) => inTenant(s, () => undoService.undo(id, actor(s)));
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
    takenIn,
    shownOf,
    windowOf,
    olderMemo,
    seenBy,
    refund,
    post,
    memo,
    back,
    undo,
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
    function h2() {
      return { lines: [C], discount: 1.2, taxRate: 0.0825 };
    }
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
    ])("three invoices, %s: 65.82 billed, 65.82 back", async (_, steps, figures) => {
      const got = await inParts(await h.seed(h.byCategory), steps);
      if (figures) expect(got).toEqual(figures);
      expect(sum(got)).toBe(65.82);
    });

    it("an invoice of 6.50 beside another: 2 B then 3 B give 2.60 and 3.90", async () => {
      const s = await h.seed([{ ...h.byCategory[1], discount: 14 }, h.byCategory[2]]);
      expect(await inParts(s, [[["B", 2]], [["B", 3]]])).toEqual([2.6, 3.9]);
    });

    it("no discount: the figures are what they were", async () => {
      const s = await h.seed(h.byCategory.map((i) => ({ ...i, discount: 0 })));
      expect(await inParts(s, five)).toEqual([21.65, 32.48, 8.66, 12.99, 6.5]);
    });

    it("one invoice, store credit: as before, 65.82", async () => {
      expect(sum(await inParts(await h.seed([one]), five))).toBe(65.82);
    });

    it.each(["CASH", "CARD", "CHECK"] as const)(
      "paid, refunded in %s, on one invoice and on three",
      async (tender) => {
        for (const bills of [[one], h.byCategory]) {
          const s = await h.seed(bills.map((i) => ({ ...i, paid: 999 })));
          expect(sum(await inParts(s, five, tender))).toBe(65.82);
        }
      },
    );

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
          h2(),
        ],
      ],
      ["a delivery fee", [{ lines: [A, B], discount: 9, taxRate: 0.0825, fee: 7 }, h2()]],
      ["7% off", [{ lines: [A, B], discount: 4.9, taxRate: 0.0825 }, h2()]],
      ["a discount on one invoice only", [{ lines: [A], discount: 10 }, { lines: [B, C] }]],
      [
        "one line billed on two invoices",
        [
          { lines: [A, { ...B, qty: 2 }], discount: 8 },
          { lines: [{ ...B, qty: 3 }, C], discount: 3 },
        ],
      ],
      ["one of them part paid", [{ lines: [A, B], discount: 9, taxRate: 0.0825, paid: 20 }, h2()]],
    ] as Array<[string, any]>)("%s: the steps add up to the one-step refund", async (_, bills) => {
      const [whole] = await inParts(await h.seed(bills), atOnce);
      expect(sum(await inParts(await h.seed(bills), five))).toBe(whole);
    });

    it("the first step undone and returned again", async () => {
      const s = await h.seed(h.byCategory);
      const first = await h.back(s, five[0]);
      await h.undo(s, first.id);
      expect(await inParts(s, five)).toEqual([17.32, 25.98, 6.93, 10.39, 5.2]);
    });

    it("a refund lowered to 10.00 stays lowered: the later steps don't make it up", async () => {
      const s = await h.seed(h.byCategory);
      const { id } = await h.back(s, five[0]);
      const row = await h.prisma.return.update({ where: { id }, data: { refundAmount: 10 } });
      await h.prisma.creditNote.update({ where: { id: row.creditNoteId! }, data: { amount: 10 } });
      expect(await inParts(s, five.slice(1))).toEqual([25.98, 6.93, 10.39, 5.2]);
    });

    const fivePaid = { ...one, paid: 999 };
    const upToLast = [17.32, 25.98, 6.93, 10.39];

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
      expect(
        await inParts(
          s,
          qtys.map((n) => [["P", n]] as Step),
        ),
      ).toEqual(figures);
    });

    it.each([
      ["one paid invoice, in cash", [fivePaid], 5, "CASH", 0.2],
      ["one paid invoice, by card", [fivePaid], 5, "CARD", 0.2],
      ["one invoice, store credit", [one], 5, undefined, 0.2],
      ["one paid invoice, 5.20", [fivePaid], 5.2, "CASH", 0],
      ["three invoices, store credit", null, 5.2, undefined, 0],
    ] as Array<[string, any, number, Tender | undefined, number]>)(
      "a memo without lines, %s: the last return gives what is left",
      async (_, bills, amount, tender, last) => {
        const s = await h.seed(bills ?? h.byCategory);
        await h.memo(s, 0, amount);
        expect(await inParts(s, five, tender)).toEqual([...upToLast, last]);
      },
    );

    describe("62.00 paid in cash and 3.82 by card, four cash refunds", () => {
      const cash = { method: "EXTERNAL_REFUND", tender: "CASH" };
      const last = async () => {
        const s = await h.seed([{ ...one, paid: 62, card: 3.82 }]);
        expect(await inParts(s, five.slice(0, 4), "CASH")).toEqual(upToLast);
        return { s, id: await h.received(s, five[4]) };
      };
      const changed = { response: { code: "REFUND_AMOUNT_CHANGED", amount: 1.38 } };

      it("the fifth in cash: 1.38 is shown and given; another amount is asked again", async () => {
        const { s, id } = await last();
        expect((await h.windowOf(s, id, "CASH")).expectedAmount).toBe(1.38);
        await expect(h.refund(s, id, { ...cash, expectedAmount: 5.2 })).rejects.toMatchObject(
          changed,
        );
        await h.refund(s, id, { ...cash, expectedAmount: 1.38 });
        const row = await h.prisma.return.findUniqueOrThrow({ where: { id } });
        const split = [row.creditSubtotal, row.creditTax, row.creditCategoryTax].map(Number);
        expect([Number(row.refundAmount), sum(split)]).toEqual([1.38, 1.38]);
      });

      it("the fifth by card: all 5.20", async () => {
        const { s, id } = await last();
        const card = { ...cash, tender: "CARD" };
        await h.refund(s, id, { ...card, expectedAmount: 1.38 }); // only cash is asked again
        const row = await h.prisma.return.findUniqueOrThrow({ where: { id } });
        expect(Number(row.refundAmount)).toBe(5.2);
      });

      it("no amount sent: the cash left is saved, and what was not paid is named", async () => {
        const { s, id } = await last();
        const answer: any = await h.refund(s, id, cash);
        expect([Number(answer.refundAmount), answer.notPaid]).toEqual([1.38, 3.82]);
      });

      it("only staff read the cash that is left", async () => {
        const { s, id } = await last();
        expect(await h.seenBy(s, id, "OPERATOR")).toMatchObject({ cashLeft: 1.38 });
        expect(await h.seenBy(s, id, "CUSTOMER")).not.toHaveProperty("cashLeft");
      });
    });

    describe("a discounted bill paid part in cash: one press", () => {
      const bill = async (paid: number) => h.seed([{ ...one, paid, card: r2(65.82 - paid) }]);

      it.each([
        [42, [17.32, 24.68]], // master 21.98
        [60, [17.32, 25.98, 6.93, 9.77]], // master 8.79
        [10, [10]], // a first cash refund too: master refuses
      ])("%d in cash", async (paid, figures) => {
        expect(await inParts(await bill(paid), five.slice(0, figures.length), "CASH")).toEqual(
          figures,
        );
      });

      it("33.00 in cash, the first refund lowered to 10.00: then 23.00", async () => {
        const s = await bill(33);
        const { id } = await h.back(s, five[0], "CASH");
        await h.prisma.return.update({ where: { id }, data: { refundAmount: 10 } });
        expect((await h.back(s, five[1], "CASH")).amount).toBe(23); // master 21.98
      });

      it("24.00 in cash, 4 A refunded by card: then 24.00 in cash", async () => {
        const s = await bill(24);
        await h.back(s, five[0], "CARD");
        expect((await h.back(s, five[1], "CASH")).amount).toBe(24); // master 21.98
      });

      it("no cash left: refused in cash, all of it by card", async () => {
        const s = await bill(0);
        const refused = { response: { code: "REFUND_EXCEEDS_CASH_PAID", maxCashRefund: 0 } };
        await expect(h.back(s, five[0], "CASH")).rejects.toMatchObject(refused);
        const id = (await h.prisma.return.findFirstOrThrow({ where: { orderId: s.orderId } })).id;
        await h.refund(s, id, await h.windowOf(s, id, "CARD"));
        const row = await h.prisma.return.findUniqueOrThrow({ where: { id } });
        expect(Number(row.refundAmount)).toBe(17.32);
      });
    });

    it("a pickup rung at a till, no tender and no amount sent: saved at the cash left", async () => {
      const s = await h.seed([{ ...one, paid: 42, card: 23.82 }]);
      const till = { fulfillPath: "PICKUP", registerKey: "till-1" } as any;
      await h.prisma.order.update({ where: { id: s.orderId }, data: till });
      await h.back(s, [["A", 4]], "CASH");
      const id = await h.received(s, [["A", 6]]);
      expect(await h.seenBy(s, id, "OPERATOR")).toMatchObject({ noTenderIsCash: true });
      expect(await h.seenBy(s, id, "CUSTOMER")).not.toHaveProperty("noTenderIsCash");
      expect(await h.refund(s, id, { method: "EXTERNAL_REFUND" })).toMatchObject({ notPaid: 1.3 });
      const log = { entityId: id, action: "return.refund-recorded" };
      const { meta } = await h.prisma.auditLog.findFirstOrThrow({ where: log });
      expect(meta).toMatchObject({ amount: 24.68, notPaid: 1.3 });
      const row = await h.prisma.return.findUniqueOrThrow({ where: { id } });
      expect(Number(row.refundAmount)).toBe(24.68);
    });

    it("two returns open at once, no discount: the second saves at the new amount, a cent more or not", async () => {
      const s = await h.seed([
        { lines: [{ p: "A", qty: 7, price: 0.99 }], taxRate: 0.0825, paid: 7.5 },
      ]);
      const [first, second] = [await h.received(s, [["A", 3]]), await h.received(s, [["A", 2]])];
      const press = await h.windowOf(s, second, "CASH");
      await h.refund(s, first, await h.windowOf(s, first, "CASH"));
      await h.refund(s, second, press);
      const row = await h.prisma.return.findUniqueOrThrow({ where: { id: second } });
      expect([press.expectedAmount, Number(row.refundAmount)]).toEqual([2.14, 2.15]);
    });

    describe("W-3157 decides which pieces are billed, then the room and the question work on their credit", () => {
      const ways = [undefined, "CASH", "CARD", "CHECK"] as const;
      const backs = [
        { name: "8 back of 10, 4 billed: 6 never billed", handed: 10, qty: 8, neverBilled: 6 },
        { name: "2 back, all billed", handed: 4, qty: 2, neverBilled: 0 },
      ];
      it.each(backs.flatMap((b) => ways.map((tender) => ({ ...b, tender }))))(
        "$name, $tender: 10.00 shown, a memo of 15.00 in between, 5.00 given",
        async ({ handed, qty, neverBilled, tender }) => {
          const bill = { lines: [{ p: "A", qty: 4, price: 5 }], paid: tender ? 999 : 0 };
          const s = await h.seed([bill]);
          const got = await h.takenIn(s, "A", handed, qty);
          expect(got.neverBilled).toBe(neverBilled);
          expect(await h.shownOf(s, got.id)).toBe(10);
          const press = await h.windowOf(s, got.id, tender);
          await h.memo(s, 0, 15);
          if (tender)
            await expect(h.refund(s, got.id, press)).rejects.toMatchObject({
              response: { code: "REFUND_AMOUNT_CHANGED", amount: 5 },
            });
          const answer: any = await h.refund(s, got.id, await h.windowOf(s, got.id, tender));
          if (tender) expect(answer.notPaid).toBe(5); // of the 10.00 that was billed, not of the pieces that never were
          const row = await h.prisma.return.findUniqueOrThrow({ where: { id: got.id } });
          expect([row.status, Number(row.refundAmount)]).toEqual(["REFUNDED", 5]);
        },
      );
    });

    describe("over HTTP, a page loaded before the release sends no amount: what is left is saved", () => {
      const bills = [
        { lines: [{ p: "A", qty: 10, price: 10 }], discount: 20, paid: 999 },
        { lines: [{ p: "B", qty: 1, price: 6 }], paid: 999 },
      ]; // 80.00 + 6.00 = 86.00
      it.each([
        ["CASH", 3, 3],
        ["CARD", 3, 3],
        ["CASH", 6, 0],
        ["CARD", 6, 0],
      ] as const)("%s: 48, 32, a memo of %d, then %d of the 6.00", async (tender, memo, left) => {
        const s = await h.seed(bills);
        const old = { method: "EXTERNAL_REFUND", tender };
        const amounts: number[] = [];
        for (const step of [[["A", 6]], [["A", 4]]] as Step[]) {
          const { body } = await h.post(s, await h.received(s, step), old);
          amounts.push(Number(body.refundAmount));
        }
        expect(amounts).toEqual([48, 32]);
        const id = await h.received(s, [["B", 1]]);
        await h.memo(s, 1, memo);
        const last = await h.post(s, id, old);
        expect([last.status, last.body.message]).toEqual([201, undefined]);
        expect([Number(last.body.refundAmount), last.body.notPaid]).toEqual([left, 6 - left]);
        const where = { tenantId: s.tenantId, action: "return.refund-recorded", entityId: id };
        const audit = await h.prisma.auditLog.findFirstOrThrow({ where });
        expect(audit.meta).toMatchObject({ amount: left, notPaid: 6 - left });
      });

      it("65.82 by card in five parts, a memo of 2.00 after the first: the last 5.20 gives the 3.20 left", async () => {
        const s = await h.seed([fivePaid]);
        const answers: Array<[number, number, number | undefined]> = [];
        for (const step of five) {
          const old = { method: "EXTERNAL_REFUND", tender: "CARD" };
          const { status, body } = await h.post(s, await h.received(s, step), old);
          answers.push([status, Number(body.refundAmount), body.notPaid]);
          if (answers.length === 1) await h.memo(s, 0, 2);
        }
        expect(answers).toEqual([...upToLast.map((n) => [201, n, undefined]), [201, 3.2, 2]]);
      });
    });

    describe("a credit memo on the order", () => {
      it.each([undefined, "CASH", "CARD"] as const)(
        "given for this sale while the window shows 5.20 (%s): 0.20, for cash and card after it is shown",
        async (tender) => {
          const s = await h.seed([tender ? fivePaid : one]);
          await inParts(s, five.slice(0, 4), tender);
          const id = await h.received(s, five[4]);
          expect(await h.shownOf(s, id)).toBe(5.2);
          const press = await h.windowOf(s, id, tender);
          await h.memo(s, 0, 5);
          const changed = { response: { code: "REFUND_AMOUNT_CHANGED", amount: 0.2 } };
          if (tender) await expect(h.refund(s, id, press)).rejects.toMatchObject(changed);
          await h.refund(s, id, tender ? { ...press, expectedAmount: 0.2 } : press);
          const row = await h.prisma.return.findUniqueOrThrow({ where: { id } });
          expect(Number(row.refundAmount)).toBe(0.2);
        },
      );

      it.each([
        ["one invoice, store credit", [A], undefined],
        ["one invoice, cash", [A], "CASH"],
        ["one invoice, card", [A], "CARD"],
        ["two invoices, store credit", [A, B], undefined],
        ["two invoices, card", [A, B], "CARD"],
      ] as const)("the customer's older one takes nothing off: %s", async (_n, goods, tender) => {
        const bill = goods.map((l) => ({ lines: [l], paid: tender ? 999 : 0 }));
        const all = goods.map((l) => [l.p, l.qty] as [string, number]);
        const s = await h.seed(bill);
        await h.olderMemo(s, 20);
        expect(await inParts(s, [all], tender)).toEqual([s.billed]); // 50.00 and 70.00, no discount
        const t = await h.seed(bill);
        await h.olderMemo(t, 20);
        expect(await inParts(t, [[["A", 4]], [["A", 6]]], tender)).toEqual([20, 30]);
      });
    });

    describe("a credit memo typed on the line takes pieces of it: the last store credit is what is left", () => {
      const ten = (qty: number, discount: number) => ({
        lines: [{ p: "A", qty, price: 10 }],
        discount,
      });
      const bills = [
        ["two invoices", [ten(5, 10), ten(1, 2)]],
        ["one invoice", [ten(6, 12)]],
      ] as const;
      it.each(bills)("%s: 24.00, 8.00, a memo of 6.00, 8.00, 2.00 = 48.00", async (_n, bill) => {
        const s = await h.seed([...bill]);
        expect(await inParts(s, [[["A", 3]], [["A", 1]]])).toEqual([24, 8]);
        await h.memo(s, bill.length - 1, 6, "A");
        expect((await h.back(s, [["A", 1]])).amount).toBe(8);
        const last = await h.back(s, [["A", 1]]);
        expect(last.amount).toBe(2);
        await h.undo(s, last.id);
        expect((await h.back(s, [["A", 1]])).amount).toBe(2);
        await expect(h.memo(s, 0, 1, "A")).rejects.toMatchObject({
          response: { code: "CREDIT_NOTE_OVER_HEADROOM" },
        });
      });

      it("no discount: 30.00, 10.00, a memo of 6.00, 10.00, 4.00 = 60.00", async () => {
        const s = await h.seed([ten(5, 0), ten(1, 0)]);
        expect(await inParts(s, [[["A", 3]], [["A", 1]]])).toEqual([30, 10]);
        await h.memo(s, 1, 6, "A");
        expect(await inParts(s, [[["A", 1]], [["A", 1]]])).toEqual([10, 4]);
      });

      it.each(bills)("%s: cash first, then store credit", async (_n, bill) => {
        const s = await h.seed(bill.map((b) => ({ ...b, paid: 999 })));
        expect(await inParts(s, [[["A", 3]], [["A", 1]]], "CASH")).toEqual([24, 8]);
        await h.memo(s, bill.length - 1, 6, "A");
        expect(await inParts(s, [[["A", 1]], [["A", 1]]])).toEqual([8, 2]);
      });

      it.each(bills)("%s: nothing left closes at 0.00", async (_n, bill) => {
        const s = await h.seed([...bill]);
        expect(await inParts(s, [[["A", 3]], [["A", 1]]])).toEqual([24, 8]);
        await h.memo(s, bill.length - 1, 8, "A");
        expect((await h.back(s, [["A", 1]])).amount).toBe(8);
        expect((await h.back(s, [["A", 1]])).amount).toBe(0);
      });

      it("a memo of 15.00: all 48.00 is given, the last closes at 0.00", async () => {
        const s = await h.seed([ten(5, 10), ten(1, 2)]);
        expect(await inParts(s, [[["A", 3]]])).toEqual([24]);
        await h.memo(s, 0, 15, "A", 1);
        expect(await inParts(s, [[["A", 1]], [["A", 1]], [["A", 1]]])).toEqual([1, 8, 0]);
      });

      it("a memo typed by hand is still held to the line (SA-628)", async () => {
        const s = await h.seed([ten(5, 10), ten(1, 2)]);
        expect(await inParts(s, [[["A", 5]]])).toEqual([40]);
        await expect(h.memo(s, 0, 9, "A")).rejects.toMatchObject({
          response: { code: "CREDIT_NOTE_OVER_HEADROOM" },
        });
      });
    });

    describe("never above what the goods are billed at now", () => {
      const twoBills = [{ lines: [A], discount: 10 }, { lines: [B] }];

      it.each([true, false])(
        "4 A refunded before billing at 20.00, on the order's list: %s; then 6 A",
        async (ticked) => {
          const s = await h.seed(twoBills);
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
          const s = await h.seed([{ lines: [A] }, { lines: [B] }]);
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

      it("the first invoice's A all back, 20% off the second: what was given counts there", async () => {
        const s = await h.seed([{ lines: [A] }, { lines: [A, B] }]);
        expect((await h.back(s, [["A", 12]])).amount).toBe(60);
        const data = { discount: 14, total: 56 };
        await h.prisma.invoice.update({ where: { id: s.invIds[1] }, data });
        expect(await inParts(s, [[["A", 5]], [["A", 3]]])).toEqual([20, 10]); // 90.00 in all
      });
    });

    it("a refund stored without its split is counted at list price, as it was made", async () => {
      const s = await h.seed(h.byCategory);
      const { id } = await h.back(s, five[0]);
      await h.prisma.return.update({ where: { id }, data: { creditSubtotal: null } });
      expect((await h.back(s, five[1])).amount).toBe(21.98);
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
      const s = await h.seed(h.byCategory);
      await inParts(s, five);
      await expect(h.back(s, [["A", 1]])).rejects.toMatchObject({ status: 400 });
    });
  },
);
