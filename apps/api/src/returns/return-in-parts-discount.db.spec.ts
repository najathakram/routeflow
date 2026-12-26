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
  const undoService = new ReturnUndoService(
    prisma,
    returns,
    mod.get(CreditNotesService),
    anyMethod as RouteFlowGateway,
  );
  const tenantIds: string[] = [];
  let seq = 0;

  async function cleanup() {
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
          status: inv.paid && inv.paid >= total ? "PAID" : "SENT",
          subtotal: r2(goods + (inv.fee ?? 0)),
          taxAmount: tax,
          discount,
          total,
        } as any,
      });
      invIds.push(row.id);
      if (inv.paid)
        await prisma.invoicePayment.create({
          data: {
            tenantId,
            invoiceId: row.id,
            amount: Math.min(inv.paid, total),
            method: "CASH",
            status: "PAID",
          } as any,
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
    return { tenantId, userId: user.id, orderId: order.id, products, lines, billed, invIds };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;
  const actor = (s: Seed) => ({ sub: s.userId, role: "OPERATOR" }) as any;
  const inTenant = <T>(s: Seed, fn: () => Promise<T>) => tenantCtx.run(s.tenantId, fn);
  /** One return, by line (`A`) or by product with no line named (`~A`): what it gave back, which is what the page showed. */
  async function back(s: Seed, step: Step, tender?: Tender) {
    const items = step.map(([k, qty]) =>
      k.startsWith("~")
        ? { productId: s.products[k.slice(1)], qty }
        : { productId: s.products[k], orderItemId: s.lines[k], qty },
    );
    const { id } = await inTenant(s, () =>
      returns.create({ orderId: s.orderId, reason: "DAMAGED", items } as any, s.userId),
    );
    await prisma.return.update({ where: { id }, data: { status: "RECEIVED" } });
    const shown = Number(((await inTenant(s, () => returns.findOne(id))) as any).refundEstimate);
    const dto = tender ? { method: "EXTERNAL_REFUND", tender } : { method: "CREDIT_NOTE" };
    await inTenant(s, () => returns.processRefund(id, dto as any, actor(s)));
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
  return { prisma, seed, back, undo, byCategory, cleanup };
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

    it("all back, then one more: nothing more is given", async () => {
      const s = await h.seed(h.byCategory);
      await inParts(s, five);
      await expect(h.back(s, [["A", 1]])).rejects.toMatchObject({ status: 400 });
    });
  },
);
