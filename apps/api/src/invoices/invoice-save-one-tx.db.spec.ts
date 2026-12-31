/**
 * W-3424, real Postgres: saving an invoice's lines is one save. The bill, its order's lines and the stock land together or
 * not at all. Before it the bill was saved first and the order after it, so a failed second half left bill 12, order and
 * stock 10. Every figure of a save that goes through is as it was.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w3424-<run>-<n>` tenants approved by `assertTestTenant`.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
/** The real stock half; a case may make its next runs fail or wait. */
jest.mock("./backsync-stock-settle", () => {
  const real = jest.requireActual("./backsync-stock-settle");
  return { ...real, settleBackSyncStock: jest.fn(real.settleBackSyncStock) };
});

import { randomUUID } from "crypto";
import { normalizeBoxesPieces } from "@routeflow/pricing";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { BuyerController } from "../buyer/buyer.controller";
import { EmailService } from "../email/email.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { latestEditRevisionNumber } from "../orders/order-revisions";
import { OrdersController } from "../orders/orders.controller";
import { settleBackSyncStock } from "./backsync-stock-settle";
import { buildInvoiceLedHarness } from "./correction/testing/invoice-led-db-harness";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SHELF = 1000;
const TIMES = 12;
const RUN = randomUUID().slice(0, 8);
let seq = 0;

/** `qty` in pieces, `price` per box when the line has a pack (as the page holds them). */
interface Line {
  qty: number;
  price: number;
  pack?: number;
}
const split = (qty: number, pack?: number | null) => {
  if (!pack) return {};
  const { boxes, pieces } = normalizeBoxesPieces({ qty, unitsPerBox: pack });
  return { boxes, pieces };
};
const money = (l: Line) => (l.pack ? (l.qty / l.pack) * l.price : l.qty * l.price);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lockRace = () => Object.assign(new Error("deadlock detected"), { code: "40P01" });

describeDb("W-3424: an invoice's lines, its order and the stock are one save", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const settle = settleBackSyncStock as jest.MockedFunction<typeof settleBackSyncStock>;
  const tenants: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
  }, 120_000);

  beforeEach(() => {
    settle.mockReset();
    settle.mockImplementation(jest.requireActual("./backsync-stock-settle").settleBackSyncStock);
  });

  afterAll(async () => {
    for (const tenantId of tenants) {
      const w = { where: { tenantId } };
      const p: any = h.prisma;
      for (const m of [
        "regulatedSalesLedger",
        "auditLog",
        "systemConfig",
        "stockMovement",
        "invoiceItem",
        "invoice",
        "orderRevision",
        "orderItem",
        "order",
        "customer",
        "product",
        "user",
      ])
        await p[m].deleteMany(w).catch(() => undefined);
      await p.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /** One sale, delivered without a driver, and its one invoice billing every line; every product stood at SHELF before it. */
  async function seed(lines: Line[]) {
    const { prisma } = h;
    seq += 1;
    const slug = assertTestTenant(`qa-w3424-${RUN}-${seq}`, "invoice-save-one-tx.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    tenants.push(tenantId);
    await prisma.systemConfig.create({
      data: { tenantId, key: "invoices.correctIssued", value: "true" },
    });
    const user = async (tag: string, role: any) => {
      const username = `${tag}-${slug}`;
      const data = { email: `${username}@example.invalid`, username, role, tenantId };
      return (await prisma.user.create({ data })).id;
    };
    const userId = await user("c", "CUSTOMER");
    const customer = await prisma.customer.create({
      data: { userId, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const products: string[] = [];
    for (const [n, l] of lines.entries())
      products.push(
        (
          await prisma.product.create({
            data: {
              name: `P${String(n).padStart(3, "0")} ${slug}`,
              unit: "ea",
              pricePerUnit: l.price,
              currentStock: SHELF,
              tenantId,
              ...(l.pack ? { unitsPerBox: l.pack } : {}),
            },
          })
        ).id,
      );
    const sale = await saleOf(tenantId, customer.id, products, lines);
    const admin = await user("a", "TENANT_ADMIN");
    const principal = {
      sub: admin,
      username: `a-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as unknown as JwtPayload;
    return { tenantId, customerId: customer.id, products, principal, ...sale };
  }

  async function saleOf(tenantId: string, customerId: string, products: string[], lines: Line[]) {
    const total = lines.reduce((s, l) => s + money(l), 0);
    const row = (l: Line, n: number) => ({
      tenantId,
      productId: products[n],
      position: n,
      qty: l.qty,
      unitPrice: l.price,
      subtotal: money(l),
      ...(l.pack ? { ...split(l.qty, l.pack), unitsPerBox: l.pack } : {}),
    });
    const order = await h.prisma.order.create({
      data: { customerId, status: "DELIVERED", subtotal: total, total, tenantId },
    });
    const ids: string[] = [];
    for (const [n, l] of lines.entries())
      ids.push(
        (
          await h.prisma.orderItem.create({
            data: { ...row(l, n), orderId: order.id, status: "PENDING", invoicedQty: l.qty }, // a delivered order's lines stay PENDING
          })
        ).id,
      );
    await h.bookSale(
      tenantId,
      order.id,
      lines.map((l, n) => ({ productId: products[n], qty: l.qty })),
    );
    seq += 1;
    const invoice = await h.prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId: order.id,
        invoiceNumber: `INV-W3424-${RUN}-${seq}`,
        status: "DRAFT",
        subtotal: total,
        total,
        items: {
          create: lines.map((l, n) => ({
            ...row(l, n),
            orderItemId: ids[n],
            description: `P${n}`,
          })),
        } as any,
      },
    });
    return { orderId: order.id, invoiceId: invoice.id };
  }
  type Sale = Awaited<ReturnType<typeof seed>>;
  const as = <T>(s: Pick<Sale, "tenantId">, fn: () => Promise<T>) =>
    h.tenantCtx.run(s.tenantId, fn);

  /** What the invoice page sends: every line, the count in pieces, a boxed line's boxes and pieces beside it. */
  async function page(s: Sale, qtys: number[]) {
    const inv = await h.prisma.invoice.findUniqueOrThrow({
      where: { id: s.invoiceId },
      include: { items: { orderBy: { position: "asc" } } },
    });
    return {
      expectedUpdatedAt: inv.updatedAt.toISOString() as string | undefined,
      discount: 0,
      shippingFee: 0,
      notes: "",
      terms: "",
      paymentTermsLabel: "",
      referenceNumber: "",
      subject: "",
      items: inv.items.map((r, n) => {
        const qty = qtys[n] ?? Number(r.qty);
        return {
          id: r.id,
          productId: r.productId ?? undefined,
          description: r.description,
          qty,
          unitPrice: Number(r.unitPrice),
          taxRate: Number(r.taxRate ?? 0),
          ...split(qty, r.unitsPerBox),
        };
      }),
    };
  }
  const send = (s: Sale, dto: any) =>
    as(s, () => h.invoicesService.update(s.invoiceId, dto, s.principal));
  const save = async (s: Sale, ...qtys: number[]) => send(s, await page(s, qtys));

  /** Everything a save moves: the bill, the order, the pieces off the shelf, and how many rows say so. */
  async function state(s: Sale) {
    const { prisma } = h;
    const byPosition = { orderBy: { position: "asc" as const } };
    const inv = await prisma.invoice.findUniqueOrThrow({
      where: { id: s.invoiceId },
      include: { items: byPosition },
    });
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: s.orderId },
      include: { lineItems: { where: { status: { not: "CANCELLED" } }, ...byPosition } },
    });
    const products = await prisma.product.findMany({ where: { id: { in: s.products } } });
    const left = new Map(products.map((p) => [p.id, Number(p.currentStock)]));
    return {
      bill: inv.items.map((i) => Number(i.qty)),
      billed: Number(inv.total),
      order: order.lineItems.map((i) => Number(i.qty)),
      ordered: Number(order.total),
      out: s.products.map((id) => SHELF - left.get(id)!),
      moves: await prisma.stockMovement.count({ where: { tenantId: s.tenantId, notes: "EDIT" } }),
      history:
        (await prisma.auditLog.count({
          where: { tenantId: s.tenantId, action: "invoice.revised" },
        })) + (await prisma.orderRevision.count({ where: { tenantId: s.tenantId } })),
    };
  }
  const failed = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: any) => e?.response ?? e,
    );
  const TEN: Line = { qty: 10, price: 5 };
  const before = {
    bill: [10],
    billed: 50,
    order: [10],
    ordered: 50,
    out: [10],
    moves: 0,
    history: 0,
  };

  describe("the stock half fails", () => {
    it("nothing is saved, neither bill nor stock", async () => {
      const s = await seed([TEN]);
      const dto = await page(s, [12]);
      settle.mockRejectedValueOnce(new Error("the stock half fails"));
      expect(await failed(send(s, dto))).toMatchObject({ message: "the stock half fails" });
      expect(await state(s)).toEqual(before);
      // the same page, still open, saves: nothing had moved under it
      await send(s, dto);
      expect(await state(s)).toMatchObject({ bill: [12], order: [12], out: [12], moves: 1 });
    });

    it("every try loses the race: a retryable 503 that says nothing was saved, and nothing was", async () => {
      const s = await seed([TEN]);
      for (let n = 0; n < 3; n++) settle.mockRejectedValueOnce(lockRace());
      expect(await failed(save(s, 12))).toMatchObject({
        code: "LOCK_UNAVAILABLE",
        message: expect.stringContaining("Nothing was saved"),
      });
      expect(await state(s)).toEqual(before);
    });

    it("one lost race is tried again, and counts once", async () => {
      const s = await seed([TEN]);
      settle.mockRejectedValueOnce(lockRace());
      await save(s, 12);
      expect(await state(s)).toEqual({
        bill: [12],
        billed: 60,
        order: [12],
        ordered: 60,
        out: [12],
        moves: 1,
        history: 1,
      });
      expect((h.module.get(EmailService) as any).sendInvoice).not.toHaveBeenCalled();
    });
  });

  it.each([
    [7, 10],
    [12, 12],
  ])(
    "bill %d and order 10 from an earlier failure, saved again unchanged: the order follows",
    async (qty, out) => {
      const s = await seed([TEN]);
      const money = { subtotal: qty * 5 };
      await h.prisma.invoiceItem.updateMany({
        where: { invoiceId: s.invoiceId },
        data: { qty, ...money },
      });
      await h.prisma.invoice.update({
        where: { id: s.invoiceId },
        data: { ...money, total: qty * 5 },
      });
      for (let n = 0; n < 2; n++) {
        await save(s);
        expect(await state(s)).toMatchObject({
          bill: [qty],
          billed: qty * 5,
          order: [qty],
          ordered: qty * 5,
          out: [out],
        });
      }
    },
  );

  describe("a sent invoice", () => {
    const sent = async (orderId?: null) => {
      const s = await seed([TEN]);
      await h.prisma.invoice.update({
        where: { id: s.invoiceId },
        data: { status: "SENT", ...(orderId === null ? { orderId } : {}) },
      });
      return s;
    };

    it.each([
      [12, 1],
      [10, 0],
    ])(
      "of an order, saved by the admin (W-3773): count %d, %d stock move(s)",
      async (qty, moves) => {
        const s = await sent();
        await save(s, qty);
        const after = { bill: [qty], billed: qty * 5, order: [qty], ordered: qty * 5, moves };
        expect(await state(s)).toMatchObject({ ...after, out: [qty] });
      },
    );

    it("with no order: a lost race is tried again and leaves one history row", async () => {
      const s = await sent(null);
      const commission: any = h.module.get(CommissionEngineService);
      commission.syncInvoiceCommissionSafe.mockRejectedValueOnce(lockRace());
      await save(s, 12);
      expect(await state(s)).toEqual({ ...before, bill: [12], billed: 60, history: 1 });
    });
  });

  describe("another change holds what the save needs for 6 seconds", () => {
    it.each(["Order", "Product"] as const)(
      "%s: the save waits and goes through once",
      async (table) => {
        const s = await seed([TEN]);
        const id = table === "Order" ? s.orderId : s.products[0];
        let held!: () => void;
        const taken = new Promise<void>((r) => (held = r));
        const other = h.prisma.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(`SELECT id FROM "${table}" WHERE id = $1 FOR UPDATE`, id);
            held();
            await wait(6_000);
          },
          { timeout: 15_000 },
        );
        await taken;
        await save(s, 12);
        await other;
        expect(await state(s)).toMatchObject({ bill: [12], order: [12], out: [12], moves: 1 });
      },
      60_000,
    );
  });

  describe("a long or slow save that went through before still does", () => {
    it("250 lines, all changed, then saved again unchanged", async () => {
      const lines = Array.from({ length: 250 }, (_, n): Line =>
        n % 2 ? { qty: 10, price: 5 } : { qty: 27, price: 24, pack: 12 },
      );
      const s = await seed(lines);
      const next = lines.map((l) => l.qty + 1);
      const t = Date.now();
      await save(s, ...next);
      const first = Date.now() - t;
      await save(s);
      process.stderr.write(`W-3424 250 lines: ${first} ms, again ${Date.now() - t - first} ms\n`);
      expect(await state(s)).toMatchObject({ bill: next, order: next, out: next, moves: 250 });
    }, 240_000);

    it("4 s for the bill and 12 s for the order", async () => {
      const s = await seed([TEN]);
      const ledger = h.module.get(RegulatedLedgerService);
      const real = ledger.settleRegulatedLedger.bind(ledger);
      const slow = jest.spyOn(ledger, "settleRegulatedLedger").mockImplementation(async (...a) => {
        await wait(4_000);
        return real(...a);
      });
      settle.mockImplementationOnce(async (...a) => {
        await wait(12_000);
        return jest.requireActual("./backsync-stock-settle").settleBackSyncStock(...a);
      });
      await save(s, 12).finally(() => slow.mockRestore());
      expect(await state(s)).toMatchObject({ bill: [12], order: [12], out: [12], moves: 1 });
    }, 60_000);
  });

  /** The page's own request, each line changed twice and then saved once more as it stands. */
  describe("every figure as before", () => {
    const BOXES: Line = { qty: 24, price: 24, pack: 12 };
    const MIXED: Line = { qty: 27, price: 24, pack: 12 };
    it.each<[string, Line, number, number]>([
      ["single pieces up, up", TEN, 12, 15],
      ["single pieces down, up", TEN, 7, 12],
      ["whole boxes up, up", BOXES, 36, 48],
      ["whole boxes down, up", BOXES, 12, 36],
      ["boxes and pieces up, up", MIXED, 29, 41],
      ["boxes and pieces down, up", MIXED, 14, 29],
      ["boxes to loose pieces, back", MIXED, 5, 27],
    ])("%s", async (_name, line, one, two) => {
      const s = await seed([line, { qty: 5, price: 2 }]);
      let out = line.qty;
      for (const [n, qty] of [one, two, two].entries()) {
        await save(s, qty);
        out = Math.max(out, qty); // delivered goods stay out when only the bill is cut
        const total = money({ ...line, qty }) + 10;
        expect([n, await state(s)]).toEqual([
          n,
          expect.objectContaining({ bill: [qty, 5], order: [qty, 5], out: [out, 5] }),
        ]);
        const now = await state(s);
        expect([now.billed, now.ordered]).toEqual([
          expect.closeTo(total, 2),
          expect.closeTo(total, 2),
        ]);
      }
    });

    it("a line taken off, another added, then saved again", async () => {
      const s = await seed([TEN, { qty: 24, price: 24, pack: 12 }]);
      const dto = await page(s, []);
      dto.items = [
        { ...dto.items[1], qty: 36, ...split(36, 12) },
        { ...dto.items[0], id: undefined as any, qty: 4 },
      ];
      await send(s, dto);
      const after = await state(s);
      await save(s);
      const again = await state(s);
      expect([...again.bill].sort()).toEqual([36, 4]);
      expect([again.billed, again.ordered, again.out]).toEqual([
        after.billed,
        after.ordered,
        after.out,
      ]);
      expect([...after.bill].sort()).toEqual([36, 4]);
      expect([...after.order].sort()).toEqual([36, 4]);
      process.stderr.write(`W-3424 off and added: out ${after.out}\n`);
    });
  });

  describe(`two people at once, ${TIMES} times`, () => {
    const tally = async (name: string, once: () => Promise<Promise<unknown>[]>) => {
      const seen: Record<string, number> = {};
      for (let n = 0; n < TIMES; n++) {
        const both = await Promise.all((await once()).map(failed));
        const key = both
          .map((e) => (e ? (e.code ?? e.message) : "saved"))
          .sort()
          .join(" + ");
        seen[key] = (seen[key] ?? 0) + 1;
      }
      process.stderr.write(`W-3424 at once, ${name}: ${JSON.stringify(seen)}\n`);
      return seen;
    };

    it("the same page open twice: one saves, one is told", async () => {
      const s = await seed([TEN]);
      let top = 10;
      const seen = await tally(`same page`, async () => {
        const [a, b] = [await page(s, [top + 1]), await page(s, [top + 2])];
        top += 2;
        return [send(s, a), send(s, b)];
      });
      expect(Object.values(seen)).toEqual([TIMES]);
      expect(Object.keys(seen)[0]).toMatch(/^INVOICE_\w+ \+ saved$/);
      const now = await state(s);
      expect(now.order).toEqual(now.bill);
      expect(now.out[0]).toBeGreaterThanOrEqual(now.bill[0]);
    }, 120_000);

    it("DRAFT without the page's time stamp (an old app): both save", async () => {
      const s = await seed([TEN]);
      let top = 10;
      const seen = await tally("old app", async () => {
        const [a, b] = [await page(s, [top + 1]), await page(s, [top + 2])];
        a.expectedUpdatedAt = b.expectedUpdatedAt = undefined;
        top += 2;
        return [send(s, a), send(s, b)];
      });
      expect(seen).toEqual({ "saved + saved": TIMES });
      const now = await state(s);
      expect(now.order).toEqual(now.bill);
      expect(now.out).toEqual([top]);
    }, 120_000);

    it("two invoices of two orders with the same products in turned order: both save", async () => {
      const lines: Line[] = Array.from({ length: 8 }, () => TEN);
      const a = await seed(lines);
      const turned = [...a.products].reverse();
      const b = {
        ...a,
        products: turned,
        ...(await saleOf(a.tenantId, a.customerId, turned, lines)),
      };
      let qty = 10;
      const seen = await tally("shared products", async () => {
        qty += 1;
        const next = lines.map(() => qty);
        const [x, y] = [await page(a, next), await page(b, next)];
        return [send(a, x), send(b, y)];
      });
      expect(seen).toEqual({ "saved + saved": TIMES });
      expect((await state(a)).out).toEqual(lines.map(() => 2 * qty));
    }, 240_000);

    describe("an order page opened before the invoice save", () => {
      const opened = async () => {
        const s = await seed([TEN]);
        const line = await h.prisma.orderItem.findFirstOrThrow({ where: { orderId: s.orderId } });
        const number = () => latestEditRevisionNumber(h.prisma as any, s.orderId);
        const edit = (expectedRevisionNumber?: number) => {
          const item = { id: line.id, productId: s.products[0], qty: 15, unitPrice: 5 };
          const dto = { replaceAll: false, items: [item], expectedRevisionNumber } as any;
          return failed(as(s, () => h.orders.updateOrderItems(s.orderId, dto, s.principal)));
        };
        return { s, line, number, edit, first: await number() };
      };
      /** The order page saves while the invoice save is under way: after its bill, before its order. */
      const during = async (s: Sale, qty: number[], edit: () => Promise<any>) => {
        const real = h.invoicesService.recomputeOrderFromInvoices.bind(h.invoicesService);
        let answer!: Promise<any>;
        const spy = jest
          .spyOn(h.invoicesService, "recomputeOrderFromInvoices")
          .mockImplementationOnce(async (...a: any[]) => {
            answer = edit();
            await wait(300);
            return (real as any)(...a);
          });
        await save(s, ...qty).finally(() => spy.mockRestore());
        return answer;
      };
      const all = (n: number) => ({ bill: [n], order: [n], out: [n] });

      it("the sale changed: told, nothing of it saved, and saved after its Reload", async () => {
        const { s, number, edit, first } = await opened();
        expect(await during(s, [12], () => edit(first))).toMatchObject({
          code: "ORDER_REVISION_STALE",
        });
        expect(await state(s)).toMatchObject(all(12));
        expect(await edit(await number())).toBeNull();
        expect(await state(s)).toMatchObject(all(15));
      }, 60_000);

      it("the invoice was saved unchanged: the order page saves, no message", async () => {
        const { s, edit, first } = await opened();
        expect(await during(s, [], () => edit(first))).toBeNull();
        expect(await state(s)).toMatchObject(all(15));
      }, 60_000);

      it("sent after the invoice save has finished: told as well", async () => {
        const { s, edit, first } = await opened();
        await save(s, 12);
        expect(await edit(first)).toMatchObject({ code: "ORDER_REVISION_STALE" });
        expect(await state(s)).toMatchObject(all(12));
      }, 60_000);

      it("a request without the page's number: told, nothing saved, and the same one again is saved", async () => {
        const { s, edit } = await opened();
        expect(await during(s, [12], () => edit())).toMatchObject({
          code: "ORDER_CHANGED_DURING_EDIT",
        });
        expect(await state(s)).toMatchObject(all(12));
        expect(await edit()).toBeNull();
        expect(await state(s)).toMatchObject(all(15));
      }, 60_000);

      it("the answer about pieces handed over above the quantity: no figure moves, and it is saved by the second press", async () => {
        const { s, line } = await opened();
        await h.prisma.orderItem.update({ where: { id: line.id }, data: { deliveredQty: 14 } });
        // the page asks only on an order that is still open; its invoice takes a save while part of it is out
        const open = { status: "PARTIALLY_DELIVERED" as const };
        await h.prisma.order.update({ where: { id: s.orderId }, data: open });
        const item = { id: line.id, customerHas: true, deliveredReason: "asked the shop" };
        const answer = () =>
          failed(
            as(s, () =>
              h.orders.updateOrderItems(s.orderId, { items: [item] } as any, s.principal),
            ),
          );
        const first = await during(s, [12], answer);
        process.stderr.write(`W-3424 the answer, in the race: ${first?.code ?? "saved"}\n`);
        if (first) {
          expect(first.code).toBe("ORDER_CHANGED_DURING_EDIT");
          expect(await answer()).toBeNull();
        }
        expect(await state(s)).toMatchObject({ bill: [12], order: [12] });
      }, 60_000);
    });

    // W-3773: the admin's save of the open order's draft now meets the join: it lands first, or is told to reload.
    it.each(["office", "customer"] as const)(
      "a new order (%s) joins an open order while its invoice is saved: always joined, the invoice save lands whole or is refused",
      async (who) => {
        const staff = new (OrdersController as any)(h.orders, {}, {}, {}, {});
        const deps: any[] = Array.from({ length: 19 }, () => ({}));
        [deps[7], deps[16]] = [h.orders, h.prisma];
        const buyer = new (BuyerController as any)(...deps);
        const orders: number[][] = [];
        const seen = await tally(`joining, ${who}`, async () => {
          const s = await seed([TEN]);
          const { tenantId, customerId } = s;
          await h.prisma.order.update({ where: { id: s.orderId }, data: { status: "PENDING" } });
          const dto = await page(s, [12]);
          const { userId } = await h.prisma.customer.findUniqueOrThrow({
            where: { id: customerId },
          });
          const items = [{ productId: s.products[0], qty: 5 }];
          const ctx = { tenantId, tenantSlug: "x", customerId, userId, role: "CUSTOMER" };
          const join = as(s, () =>
            who === "office"
              ? staff.create({ customerId, items, mergeChoice: "merge" }, { ...s.principal })
              : buyer.createOrder({ items }, ctx),
          );
          const joined = join.then(async (r: unknown) => {
            const count = await h.prisma.order.count({ where: { tenantId } });
            orders.push([count, ...(await state(s)).order]);
            return r;
          });
          return [send(s, dto), joined];
        });
        for (const both of Object.keys(seen))
          expect(both).toMatch(
            /^(INVOICE_STALE|ORDER_REVISION_STALE|ORDER_CHANGED_DURING_EDIT|saved) \+ saved$/,
          );
        const landed = seen["saved + saved"] ?? 0;
        expect(orders.filter(([count, qty]) => count === 1 && qty === 17)).toHaveLength(landed);
        expect(orders.filter(([count, qty]) => count === 1 && qty === 15)).toHaveLength(TIMES - landed); // prettier-ignore
      },
      240_000,
    );

    it("the invoice page and the order page: bill, order and stock agree after every pair", async () => {
      const s = await seed([TEN]);
      let top = 10;
      await tally("invoice and order page", async () => {
        const dto = await page(s, [top + 1]);
        const line = await h.prisma.orderItem.findFirstOrThrow({
          where: { orderId: s.orderId, status: { not: "CANCELLED" } },
        });
        top += 2;
        const item = { id: line.id, productId: s.products[0], qty: top, unitPrice: 5 };
        return [
          send(s, dto),
          as(s, () =>
            h.orders.updateOrderItems(
              s.orderId,
              { replaceAll: false, items: [item] } as any,
              s.principal,
            ),
          ),
        ];
      });
      await save(s);
      const now = await state(s);
      expect(now.order).toEqual(now.bill);
      expect(now.out[0]).toBeGreaterThanOrEqual(now.bill[0]);
    }, 240_000);
  });
});
