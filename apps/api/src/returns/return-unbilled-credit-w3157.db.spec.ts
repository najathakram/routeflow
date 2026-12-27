/**
 * W-3157, real Postgres (owner 12-26 "credit nothing"): 40 pieces handed over at pickup, the invoice cut to 6, pieces come
 * back through a truck return. More back than is still billed: the never-billed ones come first, at no credit.
 * Only the gateway is a stand-in; the credit, return, undo and invoice services are the real ones.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w3157-<run>-<n>` tenants approved by `assertTestTenant`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { roundMoney } from "@routeflow/pricing";
import { randomUUID } from "crypto";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { NumberingService } from "../import/numbering.service";
import * as draftGuard from "../invoices/whole-sale-draft-guard";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { recordPackChange } from "../products/pack-history";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { RoutesService } from "../routes/routes.service";
import { ReturnUndoService } from "./return-undo";
import { ReturnsService } from "./returns.service";
import { IdempotencyService } from "../common/idempotency.service";
import {
  counterReturnSplit,
  pageQuery,
  toTodaysSaleRow,
} from "../orders/counter-sale/counter-sale-today";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { InlineReturnsService } from "./inline-returns.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-3157: pieces never billed come back at 0.00, before the paid ones", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const tenants: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of tenants) {
      const w = { where: { tenantId } };
      const p = h.prisma;
      for (const table of [
        p.regulatedSalesLedger,
        p.deliveryMutation,
        p.auditLog,
        p.systemConfig,
        p.stockMovement,
        p.invoicePayment,
        p.creditNoteItem,
        p.creditNote,
        p.returnItem,
        p.return,
        p.invoiceItem,
        p.invoice,
        p.orderRevision,
        p.orderItem,
        p.order,
        p.routeRunStop,
        p.routeRun,
        p.routeStop,
        p.route,
        p.customer,
        p.product,
        p.user,
      ] as any[])
        await table.deleteMany(w).catch(() => undefined);
      await p.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /** 40 (plus `second`) handed over, stamped, on a DELIVERED order with a draft invoice; shelf 100 less what left. */
  async function seed({
    first = 40,
    second = 0,
    taxRate = 0,
    price = 2,
    onRoute = 0,
    pack = 0,
  } = {}) {
    const { prisma } = h;
    const slug = assertTestTenant(
      `qa-w3157-${RUN}-${tenants.length + 1}`,
      "return-unbilled-credit-w3157.db.spec.ts",
    );
    const tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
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
    const customer = await prisma.customer.create({
      data: {
        userId: await user("c", "CUSTOMER"),
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
      },
    });
    const subtotal = (first + second) * price;
    const taxAmount = Math.round(subtotal * taxRate * 100) / 100;
    const money = { subtotal, taxAmount, total: subtotal + taxAmount };
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: onRoute ? "OUT_FOR_DELIVERY" : "DELIVERED",
        tenantId,
        subtotal,
        tax: taxAmount,
        total: subtotal + taxAmount,
      },
    });
    const product = await prisma.product.create({
      data: {
        name: `P ${slug}`,
        unit: "ea",
        pricePerUnit: price,
        currentStock: 100,
        unitsPerBox: pack || null,
        tenantId,
      },
    });
    const qtys = second ? [first, second] : [first];
    const lines: Array<{ id: string }> = [];
    for (const [position, qty] of qtys.entries())
      lines.push(
        await prisma.orderItem.create({
          data: {
            tenantId,
            orderId: order.id,
            productId: product.id,
            position,
            status: onRoute ? "PENDING" : "DELIVERED",
            qty,
            deliveredQty: onRoute ? 0 : qty,
            invoicedQty: qty,
            unitPrice: price,
            subtotal: qty * price,
          },
        }),
      );
    await h.bookSale(
      tenantId,
      order.id,
      qtys.map((qty) => ({ productId: product.id, qty: qty * (pack || 1) })),
    );
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-W3157-${RUN}-${tenants.length}`,
        status: "DRAFT",
        ...money,
        items: {
          create: qtys.map((qty, i) => ({
            tenantId,
            orderItemId: lines[i].id,
            productId: product.id,
            description: "P",
            qty,
            unitPrice: price,
            taxRate,
            subtotal: qty * price,
          })),
        } as any,
      },
      include: { items: { orderBy: { qty: "desc" } } },
    });
    const sub = await user("a", "TENANT_ADMIN");
    const admin = {
      sub,
      username: `a-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    if (onRoute) await completeStop(tenantId, order, lines[0].id, onRoute, admin);
    return { tenantId, order, product, lines, invoice, admin, taxRate, price };
  }

  /** Delivers `qty` of the line by completing the order's route stop, as the driver's screen does. */
  async function completeStop(
    tenantId: string,
    order: { id: string; customerId: string },
    orderItemId: string,
    qty: number,
    admin: JwtPayload,
  ) {
    const { prisma } = h;
    const { customerId } = order;
    const route = await prisma.route.create({ data: { name: "Acme route", tenantId } });
    const stop = await prisma.routeRunStop.create({
      data: {
        tenant: { connect: { id: tenantId } },
        customer: { connect: { id: customerId } },
        stopNumber: 1,
        routeStop: { create: { routeId: route.id, customerId, stopNumber: 1, tenantId } },
        routeRun: {
          create: {
            routeId: route.id,
            status: "IN_PROGRESS",
            scheduledDate: new Date(),
            tenantId,
          },
        },
      } as any,
    });
    await prisma.order.update({
      where: { id: order.id },
      data: { routeRunId: stop.routeRunId, routeRunStopId: stop.id },
    });
    const quiet = new Proxy({}, { get: () => async () => undefined });
    const routes = new (RoutesService as any)(h.prisma, ...Array(3).fill(quiet), h.invoicesService);
    const deliveries = [{ orderItemId, type: "DELIVERED", quantityDelivered: qty }];
    await h.tenantCtx.run(tenantId, () =>
      routes.completeStop(stop.routeRunId, stop.id, { deliveries }, admin),
    );
  }

  /** The measured sale: the first line's bill cut to `billed`, `added` put on the invoice; SENT unless asked to stay a draft. */
  async function sale({ billed = 6, added = 0, send = true, ...rest } = {} as any) {
    const gateway: any = new Proxy({}, { get: () => () => undefined });
    const credits = new CreditNotesService(
      h.prisma,
      gateway,
      h.module.get(RegulatedLedgerService),
      h.module.get(CommissionEngineService),
      h.module.get(NumberingService),
    );
    const returns: any = h.module.get(ReturnsService);
    returns.creditNotes = credits;
    (h.invoicesService as any).creditNotes = credits;
    const undo = new ReturnUndoService(h.prisma, returns, credits, gateway);
    const s = rest.made ? await rest.made : await seed(rest);
    const as = <T>(fn: () => Promise<T>) => h.tenantCtx.run(s.tenantId, fn);
    // a sale from before B1659: its bill could still be cut below what a stop delivered
    const old = jest.spyOn(draftGuard, "assertWholeSaleDraftNotBelowDelivered");
    if (rest.onRoute > billed) old.mockResolvedValue(undefined);
    await rest.before?.(s);
    if (rest.offAndAgain) await rest.offAndAgain(s);
    else
      await as(() =>
        h.invoicesService.update(
          s.invoice.id,
          {
            expectedUpdatedAt: s.invoice.updatedAt.toISOString(),
            items: [
              ...s.invoice.items.map((it: any, i: number) => ({
                id: it.id,
                qty: i === 0 ? billed : Number(it.qty),
              })),
              ...(added ? [{ qty: added }] : []),
            ].map((row) => ({
              ...row,
              productId: s.product.id,
              description: "P",
              unitPrice: s.price,
              taxRate: s.taxRate,
            })),
          } as any,
          s.admin,
        ),
      );
    old.mockRestore();
    if (send && !rest.offAndAgain) await as(() => h.invoicesService.send(s.invoice.id));
    const where = { tenantId: s.tenantId };
    const notes = () => h.prisma.creditNote.findMany({ where });
    const credited = async () => (await notes()).reduce((n, c) => n + Number(c.amount), 0);
    const now = async () => {
      const note = (await notes())[0];
      const inv = await h.prisma.invoice.findFirstOrThrow({ where });
      const ret = await h.prisma.return.findFirst({ where });
      const product = await h.prisma.product.findUniqueOrThrow({ where: { id: s.product.id } });
      return {
        shelf: Number(product.currentStock),
        credit: note ? `${note.status} ${Number(note.amount)}/${Number(note.amountUsed)}` : "none",
        invoice: `${inv.status} ${Number(inv.total)}`,
        return: ret?.status ?? "none",
      };
    };
    /** A truck return of `qty` naming the first line, up to the goods' arrival. */
    const receive = async (qty: number, role = "TENANT_ADMIN", named = true) => {
      const r: any = await as(() =>
        returns.create(
          {
            orderId: s.order.id,
            reason: "EXCESS_ORDER",
            items: [
              {
                productId: s.product.id,
                orderItemId: named ? s.lines[0].id : undefined,
                qty,
                restock: true,
              },
            ],
          },
          s.admin.sub,
          role as any,
        ),
      );
      await as(() => returns.approve(r.id));
      await as(() => returns.receive(r.id, s.admin.sub, { restock: true }));
      return r.id as string;
    };
    const refund = (id: string) => as(() => returns.processRefund(id, undefined, s.admin));
    /** Returns `qty` and says what that return credited and froze as never billed. */
    const back = async (qty: number, role?: string, named?: boolean) => {
      const before = await credited();
      const id = await receive(qty, role, named);
      await refund(id);
      const item = await h.prisma.returnItem.findFirstOrThrow({ where: { returnId: id } });
      return {
        credit: Math.round(((await credited()) - before) * 100) / 100,
        frozen: Number(item.neverBilledQty ?? 0),
      };
    };
    /** The delivery count of each line, in line order. */
    const counted = async (...qtys: number[]) => {
      for (const [i, quantityDelivered] of qtys.entries())
        await h.prisma.deliveryMutation.create({
          data: {
            tenantId: s.tenantId,
            orderId: s.order.id,
            orderItemId: s.lines[i].id,
            productId: s.product.id,
            type: "DELIVERED",
            quantityDelivered,
          },
        });
    };
    const config = new SystemConfigService(
      h.prisma,
      new EncryptionService({ get: () => "" } as any),
    );
    const inline: any = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma: h.prisma,
      gateway: new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : () => undefined) }),
      ledger: h.module.get(RegulatedLedgerService),
      creditNotes: credits,
      numbering: { reserveNext: async () => `W3157-${randomUUID()}` },
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(h.prisma, config),
      idempotency: new IdempotencyService(),
    });
    /** A Record return of `qty`: what it credited. */
    const record = async (qty: number, resolution = "STORE_CREDIT") => {
      const before = await credited();
      await as(() =>
        inline.capture(
          {
            customerId: s.order.customerId,
            orderId: s.order.id,
            items: [{ productId: s.product.id, qty, boxes: 0, pieces: qty }],
            returnKey: `w3157-${randomUUID()}`,
            resolution,
          },
          s.admin,
        ),
      );
      return Math.round(((await credited()) - before) * 100) / 100;
    };
    return { ...s, as, now, receive, refund, back, record, counted, notes, undo, credited, inline };
  }

  /**
   * A second sale by the real doors: delivered on a draft, then the line taken off that draft and added again (`cancels` times),
   * which books one delivery out again each time. Leaves the sale on `s`.
   */
  const offAndAgain =
    ({
      qty = 40,
      price = 2,
      pack = 1,
      again = 40,
      cancels = 1,
      sent = false,
      on = false,
      cleared = false,
    }) =>
    async (s: any) => {
      const as = <T>(fn: () => Promise<T>) => h.tenantCtx.run(s.tenantId, fn);
      const where = { tenantId: s.tenantId };
      if (on) h.switchOn.add(s.tenantId);
      const make = (name: string, pricePerUnit: number, unitsPerBox: number | null) =>
        h.prisma.product.create({
          data: { name, unit: "ea", pricePerUnit, unitsPerBox, currentStock: 500, ...where },
        });
      const product = await make(`Off ${s.tenantId}`, price, pack > 1 ? pack : null);
      const filler = await make(`Filler ${s.tenantId}`, 2, null);
      const item = (n: number) =>
        pack > 1
          ? { productId: product.id, qty: n, boxes: n / pack, pieces: 0 }
          : { productId: product.id, qty: n };
      const items = [item(qty), { productId: filler.id, qty: 5 }];
      const dto: any = { customerId: s.order.customerId, items, deliveredNow: false };
      await as(() => h.orders.createSale(dto, s.admin));
      const order = await h.prisma.order.findFirstOrThrow({
        where: { ...where, id: { not: s.order.id } },
      });
      for (const status of ["CONFIRMED", "OUT_FOR_DELIVERY", "DELIVERED"])
        await as(() => h.orders.changeStatus(order.id, { status } as any, s.admin));
      const invoice = () =>
        h.prisma.invoice.findFirstOrThrow({
          where: { orderId: order.id },
          include: { items: true },
        });
      const put = async (change: (rows: any[]) => any[]) => {
        const inv: any = await invoice();
        const rows = inv.items.map((it: any) => ({
          id: it.id,
          productId: it.productId,
          description: it.description,
          qty: Number(it.qty),
          ...(it.boxes == null ? {} : { boxes: it.boxes, pieces: it.pieces ?? 0 }),
          unitPrice: Number(it.unitPrice),
          taxRate: 0,
        }));
        const next: any = {
          expectedUpdatedAt: inv.updatedAt.toISOString(),
          items: change(rows),
        };
        await as(() => h.invoicesService.update(inv.id, next, s.admin));
      };
      for (let i = 0; i < cancels; i++) {
        await put((rows) => rows.filter((r) => r.productId !== product.id));
        await put((rows) => [
          ...rows,
          { ...item(again), description: "P", unitPrice: price, taxRate: 0 },
        ]);
      }
      if (sent) await as(async () => h.invoicesService.send((await invoice()).id));
      const line = await h.prisma.orderItem.findFirstOrThrow({
        where: { orderId: order.id, productId: product.id, status: { not: "CANCELLED" } },
      });
      if (cleared)
        await h.prisma.product.update({ where: { id: product.id }, data: { unitsPerBox: null } });
      Object.assign(s, { product, order, lines: [line] });
    };

  /** Returns each part, the first through `door` and the rest by Record return (a second truck return is refused, as on master). */
  const inParts = async (make: any, door: string, parts: number[]) => {
    const s = await sale({ offAndAgain: offAndAgain(make) });
    const out: number[] = [];
    for (const n of parts)
      out.push(
        door === "Create Return" && !out.length ? (await s.back(n)).credit : await s.record(n),
      );
    return out;
  };

  it.each([{}, { on: true }])("an unsent bill, 41 of 40 by Record return (%o)", async (make) => {
    expect(await inParts(make, "Record return", [41])).toEqual([80]);
  });

  it.each([
    [40, 2, 1, 30, 40, 60],
    [24, 12, 12, 12, 24, 12],
  ])(
    "%i sold at %i (pack %i), added again as %i: Record return %i, then Create Return the rest is refused at the refund, as on master",
    async (qty, price, pack, again, back, first) => {
      const s = await sale({ offAndAgain: offAndAgain({ qty, price, pack, again, sent: true }) });
      expect(await s.record(back)).toBe(first);
      await expect(s.back(again)).rejects.toThrow("credit more than the invoice line is worth");
    },
  );

  // which pieces were never billed is not certain here, so the first part takes the bill, as before
  it.each([
    [40, 2, 1, 30, [34, 6], [60, 0]],
    [40, 2, 1, 30, [31, 9], [60, 0]],
    [24, 12, 12, 12, [13, 11], [12, 0]],
  ])(
    "%i sold at %i (pack %i), added again as %i: Create Return then Record return pay the whole bill (%j)",
    async (qty, price, pack, again, parts, paid) => {
      const make = { qty, price, pack, again, sent: true };
      expect(await inParts(make, "Create Return", parts)).toEqual(paid);
    },
  );

  describe.each(["Create Return", "Record return"])(
    "a line taken off the draft and added again is one delivery (%s)",
    (door) => {
      // [sold, price, pack, back, the bill, what the first pieces past a part are worth]
      it.each([
        [40, 2, 1, 41, 80, 2],
        [40, 2, 1, 80, 80, 80],
        [4, 5, 1, 5, 20, 5],
        [24, 12, 12, 25, 24, 1],
      ])(
        "%i sold at %i (pack %i), %i back: the bill, %i",
        async (qty, price, pack, back, bill, one) => {
          const make = { qty, again: qty, price, pack, sent: true };
          expect(await inParts(make, door, [back])).toEqual([bill]);
          expect(await inParts(make, door, [qty, back - qty])).toEqual([bill, 0]);
          expect(await inParts(make, door, [back - qty, qty])).toEqual([one, bill - one]);
        },
        120_000,
      );

      it("24 sold at 12 (pack 12), the pack cleared since: the same money", async () => {
        const make = { qty: 24, again: 24, price: 12, pack: 12, sent: true, cleared: true };
        const got: any[] = [];
        for (const parts of [[25], [24, 1], [1, 24]])
          got.push(await inParts(make, door, parts).catch((e) => e.message));
        expect(got).toEqual([[24], [24, 0], [1, 23]]);
      }, 120_000);

      it.each([
        ["switch on", { on: true, sent: true }],
        ["two cancelled lines", { cancels: 2, sent: true }],
      ])("41 of 40, %s", async (_, make) => {
        expect(await inParts(make, door, [41])).toEqual([80]);
      });

      // an unsent bill: Record return saves as above; Create Return is refused here as on master, so it is not asked
      // past everything handed over, and saved with no question on master: still saved, at 0.00
      (door === "Create Return" ? it.each : it.skip.each)([
        [40, 2, 1, 30, 40, 60],
        [24, 12, 12, 12, 24, 12],
      ])(
        "%i sold at %i (pack %i), added again as %i: %i back twice asks nothing",
        async (qty, price, pack, again, back, first) => {
          const make = { qty, price, pack, again, sent: true };
          expect(await inParts(make, door, [back, back])).toEqual([first, 0]);
        },
      );

      it("added again larger or smaller: the first pieces back take the bill, as before", async () => {
        expect(await inParts({ again: 50, sent: true }, door, [51])).toEqual([100]);
        expect(await inParts({ again: 30, sent: true }, door, [31])).toEqual([60]);
      });
    },
  );

  it("a mistyped 0.00 return is undone and recorded again, also after the goods were sold on", async () => {
    const s = await sale();
    const shelf = async () =>
      Number(
        (await h.prisma.product.findUniqueOrThrow({ where: { id: s.product.id } })).currentStock,
      );
    const before = await shelf();
    const id = await s.receive(34);
    await s.refund(id);
    await s.as(() => s.undo.undo(id, s.admin));
    expect([await shelf(), (await s.notes()).length]).toEqual([before, 0]);
    const again = await s.receive(34);
    await s.refund(again);
    expect(await shelf()).toBe(before + 34);
    const item = await h.prisma.returnItem.findFirstOrThrow({ where: { returnId: again } });
    expect(Number(item.neverBilledQty)).toBe(34);
    // sold on: the undo takes the pieces off whatever is there, as the credited path does
    await h.prisma.product.update({ where: { id: s.product.id }, data: { currentStock: 0 } });
    await s.as(() => s.undo.undo(again, s.admin));
    expect(await shelf()).toBe(-34);
  });

  it.each(["CASH", "CARD", "CHECK"])("a 0.00 return closed by %s is undone", async (tender) => {
    const s = await sale();
    const before = await s.now();
    const id = await s.receive(34);
    await s.as(() =>
      h.module
        .get(ReturnsService)
        .processRefund(id, { method: "EXTERNAL_REFUND", tender } as any, s.admin),
    );
    await s.as(() => s.undo.undo(id, s.admin));
    expect(await s.now()).toEqual({ ...before, return: "CANCELLED" });
  });

  it("W-3008 meets W-3157: 6 ordered, billed 4 + 1, 1 never billed: quote = save at every step", async () => {
    const s: any = await sale({ first: 6, billed: 4 });
    const second = await h.prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.order.customerId,
        orderId: s.order.id,
        invoiceNumber: `INV2-W3157-${RUN}`,
        status: "SENT",
        subtotal: 2,
        total: 2,
        items: {
          create: [
            {
              tenantId: s.tenantId,
              orderItemId: s.lines[0].id,
              productId: s.product.id,
              description: "P",
              qty: 1,
              unitPrice: 2,
              subtotal: 2,
            },
          ],
        } as any,
      },
    });
    expect(second.id).toBeTruthy();
    const returns: any = h.module.get(ReturnsService);
    const truck = async (qty: number) => {
      const id = await s.receive(qty);
      const quoted = Number(((await s.as(() => returns.findOne(id))) as any).refundEstimate);
      const before = await s.credited();
      await s.refund(id);
      return [quoted, (await s.credited()) - before];
    };
    expect(await truck(4)).toEqual([8, 8]);
    expect(await truck(1)).toEqual([2, 2]);
    const quote: any = await s.as(() =>
      s.inline.quoteService.quote(
        {
          customerId: s.order.customerId,
          orderId: s.order.id,
          items: [{ productId: s.product.id, qty: 1, boxes: 0, pieces: 1 }],
        },
        s.admin,
      ),
    );
    expect([quote.total, await s.record(1)]).toEqual([0, 0]);
  });

  // R-4741-B3: read the SAVED row, never a hand-made one
  it.each([
    ["a named customer", false, "STORE_CREDIT"],
    ["a walk-in", true, "REFUND"],
  ])("a 0.00 Record return reads as done for %s", async (_, isWalkIn, resolution) => {
    const s = await sale();
    await h.prisma.customer.update({ where: { id: s.order.customerId }, data: { isWalkIn } });
    expect(await s.record(34, resolution)).toBe(0);
    const o = await h.prisma.order.findUniqueOrThrow({
      where: { id: s.order.id },
      select: pageQuery(s.tenantId, { start: new Date(), end: new Date() } as any, 1, 1).select,
    });
    expect(Number(o.returns[0].refundAmount)).toBe(0);
    expect(o.returns[0].refundAmount).not.toBeNull();
    expect(toTodaysSaleRow(o).returned.state).toBe("NO_CREDIT");
    const receipt = counterReturnSplit({
      orderId: o.id,
      invoiceIds: o.invoices.map((i) => i.id),
      payments: o.invoices.flatMap((i) => i.payments),
      returns: o.returns,
      carriedReturns: [],
      creditNotes: new Map(),
    });
    expect(receipt.returnLines.pending).toBe(false);
  });

  it.each([
    ["TENANT_ADMIN", [2, 0], [0, 2]],
    ["DRIVER", [0, 1], [2, 1]],
  ])("one line of 4 billed for 2, two returns (%s)", async (role, first, second) => {
    const s = await sale({ first: 4, billed: 2 });
    const one = await s.back(1, role);
    const two = await s.back(2, role);
    expect([one.credit, one.frozen]).toEqual(first);
    expect([two.credit, two.frozen]).toEqual(second);
  });

  it.each(["DRAFT", "SENT"] as const)(
    "T1: 34 unbilled pieces back, invoice %s: no credit, the invoice still owes 12.00",
    async (kind) => {
      const s = await sale({ send: kind === "SENT" });
      expect(await s.now()).toMatchObject({ shelf: 60, credit: "none", invoice: `${kind} 12` });
      await s.back(34);
      expect(await s.now()).toEqual({
        shelf: 94,
        credit: "none",
        invoice: `${kind} 12`,
        return: "REFUNDED",
      });
      if (kind === "DRAFT") {
        await s.as(() => h.invoicesService.send(s.invoice.id));
        expect(await s.now()).toMatchObject({ credit: "none", invoice: "SENT 12" });
      }
    },
    90_000,
  );

  it.each([
    ["40 back (guard)", [40], [[12, 34]]],
    ["35 back", [35], [[2, 34]]],
    ["6 back, no proof they left unbilled (guard)", [6], [[12, 0]]],
    [
      "20 then 14",
      [20, 14],
      [
        [0, 20],
        [0, 14],
      ],
    ],
    [
      "34 then 6",
      [34, 6],
      [
        [0, 34],
        [12, 0],
      ],
    ],
    [
      "3 then 34",
      [3, 34],
      [
        [6, 0],
        [0, 34],
      ],
    ],
  ])(
    "T2: %s",
    async (_name, returns, want) => {
      const s = await sale();
      const got: number[][] = [];
      for (const qty of returns) {
        const r = await s.back(qty);
        got.push([r.credit, r.frozen]);
      }
      expect(got).toEqual(want);
    },
    90_000,
  );

  it("T3: an old wrong credit is put right by Undo, then the same return again", async () => {
    const s = await sale();
    const id = await s.receive(34);
    // as a row from before this rule: all billed
    await h.prisma.returnItem.updateMany({
      where: { returnId: id },
      data: { neverBilledQty: null },
    });
    await s.refund(id);
    expect(await s.now()).toMatchObject({ shelf: 94, credit: "APPLIED 12/12" });
    await s.as(() => s.undo.undo(id, s.admin));
    expect(await s.now()).toMatchObject({ shelf: 60, credit: "VOID 12/0", invoice: "SENT 12" });
    expect((await s.back(34)).frozen).toBe(34);
    expect(await s.now()).toMatchObject({ shelf: 94, invoice: "SENT 12" });
    expect((await s.notes()).map((n) => n.status)).toEqual(["VOID"]);
  }, 90_000);

  it("T7: two lines of one product (40 billed 6, 10 billed 10), 12 back naming the first: 12.00, as before", async () => {
    const s = await sale({ second: 10 });
    expect(await s.back(12)).toEqual({ credit: 12, frozen: 0 });
  }, 90_000);

  it.each([
    [34, 6],
    [10, 30],
  ])(
    "40 delivered by completing the route stop, billed 6 at 5.00: Create Return %i is 0.00, Record return %i is 30.00",
    async (first, rest) => {
      const s = await sale({ onRoute: 40, price: 5 });
      const rows = await h.prisma.deliveryMutation.findMany({ where: { orderId: s.order.id } });
      expect(rows.map((r) => [r.type, Number(r.quantityDelivered)])).toEqual([["DELIVERED", 40]]);
      expect(await s.back(first)).toEqual({ credit: 0, frozen: first });
      expect(await s.record(rest)).toBe(30);
    },
  );

  it.each([
    [34, 6],
    [10, 30],
  ])(
    "6 of 40 delivered by completing the route stop, billed 6 at 5.00: the driver's %i is 0.00, Record return %i is 30.00",
    async (first, rest) => {
      const s = await sale({ onRoute: 6, price: 5 });
      expect((await s.back(first, "DRIVER")).credit).toBe(0);
      expect(await s.record(rest)).toBe(30);
    },
  );

  it("bill cut to 6, then the product added on the invoice as 1: 34 then 6 back is 30.00, then 0.00", async () => {
    const s = await sale({ added: 1, price: 5, send: false });
    expect((await s.now()).invoice).toBe("DRAFT 35");
    expect((await s.back(34)).credit).toBe(30);
    expect(await s.record(6)).toBe(0);
  });

  it.each([
    ["driver", "create", "record"],
    ["driver", "record", "create"],
    ["create", "driver", "record"],
    ["create", "record", "driver"],
    ["record", "driver", "create"],
    ["record", "create", "driver"],
  ])(
    "all 40 back in three parts by %s, %s and %s: the bill, 30.00",
    async (...doors) => {
      const s = await sale({ onRoute: 40, price: 5 });
      for (const [i, door] of doors.entries()) {
        const qty = [14, 20, 6][i];
        await (door === "record"
          ? s.record(qty)
          : s.back(qty, door === "driver" ? "DRIVER" : undefined));
      }
      expect(await s.credited()).toBe(30);
    },
    60_000,
  );

  it("T8: tax 10%, 35 back: 2.20", async () => {
    const s = await sale({ taxRate: 0.1 });
    expect(await s.back(35)).toEqual({ credit: 2.2, frozen: 34 });
  }, 90_000);

  it.each([4, 0])(
    "R-4740: first line 40 billed 6, second billed 10 and counted %i: 34 back is 0.00 at both doors",
    async (short) => {
      const truck = await sale({ second: 10 });
      await truck.counted(40, short);
      expect(await truck.back(34)).toEqual({ credit: 0, frozen: 34 });
      const office = await sale({ second: 10 });
      await office.counted(40, short);
      expect(await office.record(34)).toBe(0);
    },
    90_000,
  );

  it("a line with no delivery stamp: 34 back is 12.00, as before", async () => {
    const s = await sale();
    // the line cut to 6 with 40 booked out: only the shelf gap says 34 more left
    await h.prisma.orderItem.update({
      where: { id: s.lines[0].id },
      data: { qty: 6, invoicedQty: 6, deliveredQty: 0, status: "PENDING" },
    });
    expect(await s.back(34)).toEqual({ credit: 12, frozen: 0 });
  }, 90_000);

  it("20 back then 3: the 3 are still billed, 6.00", async () => {
    const s = await sale();
    expect(await s.back(20)).toEqual({ credit: 0, frozen: 20 });
    expect(await s.back(3)).toEqual({ credit: 6, frozen: 0 });
  }, 90_000);

  /** R-4740: 6 packs of 24 handed over, the product's pack made 12, then the bill cut to 2 packs at 5.00 and sent. */
  const resized = async ({
    two = false,
    cash = false,
    taxRate = 0,
    to = 12 as number | null,
    stored = undefined as number | null | undefined,
    added = 0,
    split = false,
    unnamed = false,
  }) => {
    const before = async (s: any) => {
      await h.prisma.$transaction((tx) =>
        recordPackChange(tx, { tenantId: s.tenantId, productId: s.product.id, to }),
      );
      await h.prisma.product.update({ where: { id: s.product.id }, data: { unitsPerBox: to } });
    };
    const billed = two || added ? 1 : 2;
    const s = await sale({ first: 6, billed, added, price: 5, pack: 24, taxRate, before });
    const where = { tenantId: s.tenantId };
    // what the bill row stores: 24 when its draft was saved before the change, else none or the new pack
    if (stored !== undefined)
      await h.prisma.invoiceItem.updateMany({ where, data: { unitsPerBox: stored } });
    if (unnamed) await h.prisma.invoiceItem.updateMany({ where, data: { orderItemId: null } });
    if (split) {
      const { id, ...row } = await h.prisma.invoiceItem.findFirstOrThrow({ where });
      const one = { qty: 1, subtotal: 5 };
      await h.prisma.invoiceItem.update({ where: { id }, data: one });
      await h.prisma.invoiceItem.create({ data: { ...row, ...one } as any });
    }
    if (two) {
      const {
        id: _id,
        invoiceId: _of,
        ...row
      } = await h.prisma.invoiceItem.findFirstOrThrow({
        where,
      });
      const total = roundMoney(5 * (1 + taxRate));
      await h.prisma.invoice.create({
        data: {
          ...where,
          customerId: s.order.customerId,
          orderId: s.order.id,
          invoiceNumber: `INV2-${s.tenantId}`,
          status: "SENT",
          subtotal: 5,
          taxAmount: roundMoney(total - 5),
          total,
          items: { create: [row] } as any,
        },
      });
    }
    if (cash)
      for (const inv of await h.prisma.invoice.findMany({ where })) {
        await h.prisma.invoicePayment.create({
          data: {
            ...where,
            invoiceId: inv.id,
            amount: inv.total,
            method: "CASH",
            status: "PAID",
            paidAt: new Date(),
          },
        });
        await h.prisma.invoice.update({ where: { id: inv.id }, data: { status: "PAID" } });
      }
    return s;
  };

  it.each([
    ["no tax", {}, 10],
    ["8% tax", { taxRate: 0.08 }, 10.8],
    ["cash the second time", { cash: true }, 10],
    ["two invoices", { two: true }, 10],
  ])(
    "R-4740, a pack resized before billing (%s): 4 packs back are never billed, then 48 pieces are the bill",
    async (_, make, bill) => {
      for (const role of ["TENANT_ADMIN", "DRIVER"]) {
        const s = await resized(make);
        const first = (await s.back(4, role)).credit;
        const cash = (make as any).cash;
        let second = await s.record(48, cash ? "REFUND" : "STORE_CREDIT");
        // cash makes no memo: the money is on the saved Record return
        if (cash) {
          const where = { tenantId: s.tenantId, kind: "INLINE" as const };
          const { id } = await h.prisma.return.findFirstOrThrow({ where });
          await s.as(() => s.inline.refund(id, { tender: "CASH", expectedAmount: bill }, s.admin));
          second = Number(
            (await h.prisma.return.findUniqueOrThrow({ where: { id } })).refundAmount,
          );
        }
        expect([role, first, second]).toEqual([role, 0, bill]);
      }
    },
    120_000,
  );

  // 4 of the 6 packs were never billed, however many returns bring them. A phone names only the product.
  const DRIVER = (qty: number, named = false) => ["DRIVER", qty, named] as const;
  const OFFICE = (qty: number) => ["TENANT_ADMIN", qty, true] as const;
  // a case: its returns, what they and then Record return of 48 credit, and a dead bill of 6
  it.each([
    ["two by a driver", [DRIVER(2), DRIVER(2)], [0, 0, 10], undefined],
    ["three by a driver", [DRIVER(1), DRIVER(1), DRIVER(2)], [0, 0, 0, 10], undefined],
    ["office 3 then driver 1", [OFFICE(3), DRIVER(1)], [0, 0, 10], undefined],
    ["driver 1 then office 3", [DRIVER(1), OFFICE(3)], [0, 0, 10], undefined],
    // an office return of no more than is billed takes the billed packs, as before: once
    ["office 2 then driver 2", [OFFICE(2), DRIVER(2)], [10, 0, 0], undefined],
    ["driver 2 then office 2", [DRIVER(2), OFFICE(2)], [0, 10, 0], undefined],
    ["named, voided", [DRIVER(2, true), DRIVER(2, true)], [0, 0, 10], "VOID"],
    ["named, 1 then 3, voided", [DRIVER(1, true), DRIVER(3, true)], [0, 0, 10], "VOID"],
    ["named, written off", [DRIVER(2, true), DRIVER(2, true)], [0, 0, 10], "WRITTEN_OFF"],
    ["named, 1 then 3, written off", [DRIVER(1, true), DRIVER(3, true)], [0, 0, 10], "WRITTEN_OFF"],
  ])(
    "R-4741, a resized pack (%s): 4 packs, then 48 pieces, credit the bill once",
    async (_, steps, want, dead) => {
      const s = await resized({});
      if (dead) {
        const where = { tenantId: s.tenantId };
        const {
          id: _id,
          invoiceId: _of,
          ...row
        } = await h.prisma.invoiceItem.findFirstOrThrow({
          where,
        });
        await h.prisma.invoice.create({
          data: {
            ...where,
            customerId: s.order.customerId,
            orderId: s.order.id,
            invoiceNumber: `DEAD-${s.tenantId}`,
            status: dead as any,
            subtotal: 30,
            total: 30,
            items: { create: [{ ...row, qty: 6, subtotal: 30 }] } as any,
          },
        });
      }
      const credits: number[] = [];
      for (const [role, qty, named] of steps) credits.push((await s.back(qty, role, named)).credit);
      expect([...credits, await s.record(48)]).toEqual(want);
    },
    120_000,
  );

  /** Each step's credit, "x" where refused. D: a driver, naming only the product; C: Create Return; R: Record return. */
  const run = async (s: Awaited<ReturnType<typeof resized>>, steps: string) => {
    const got: Array<number | "x"> = [];
    for (const step of steps.split(" ")) {
      const qty = Number(step.slice(1));
      const save =
        step[0] === "R"
          ? () => s.record(qty)
          : async () =>
              (await s.back(qty, step[0] === "D" ? "DRIVER" : undefined, step[0] === "C")).credit;
      got.push(await save().catch(() => "x" as const));
    }
    return got;
  };
  const gone = { to: null, stored: 24 };
  const never = { to: null, stored: null };

  it.each([
    ["T1", gone, "D4 R48", [0, 10]],
    ["T1 2+2", gone, "D2 D2 R48", [0, 0, 10]],
    ["T1 office", gone, "C4 R48", [0, 10]],
    ["T1 two invoices", { ...gone, two: true }, "D4 R48", [0, 10]],
    ["T1 8% tax", { ...gone, taxRate: 0.08 }, "D4 R48", [0, 10.8]],
    ["T2", gone, "D2 R96", [0, 10]],
    ["T3", never, "R96 D2", [10, 0]],
    ["T3 48/4", never, "R48 D4", [10, 0]],
    ["T3 72/3", never, "R72 D3", [10, 0]],
    ["T3 24/5", never, "R24 D5", [10, 0]],
    ["T3 96/1/1", never, "R96 D1 D1", [10, 0, 0]],
    ["T3 two invoices", { ...never, two: true }, "R96 D2", [10, 0]],
    ["T4 row 12, 72/3", { stored: 12 }, "R72 D3", [10, 0]],
    ["T4 row 12, 96/2", { stored: 12 }, "R96 D2", [10, 0]],
    ["T4 row 24, 72/3", { stored: 24 }, "R72 D3", [10, 0]],
    ["T4 row 24, 96/2", { stored: 24 }, "R96 D2", [10, 0]],
    ["T5 a row added", { ...gone, added: 1 }, "D4 R48", [0, 10]],
    ["T6 a split row", { ...gone, split: true }, "R96 D2", [10, 0]],
    ["T7 a row naming no line", { unnamed: true }, "C2 C4", [10, "x"]],
    ["T8 pack kept", { to: 24, stored: 24 }, "D4 R48", ["x", 10]],
  ])(
    "one unit, %s: %j %s",
    async (_, make, steps, want) => {
      expect(await run(await resized(make), steps)).toEqual(want);
    },
    120_000,
  );

  /**
   * W-3157, the edge: a sale from before the date (its lines dated 1999; the jest setup puts the date at 2000) counts as on
   * master. 6 packs of 24 at 24.00, so 1.00 a piece; `drop` leaves no record, as before the release, `change` leaves one.
   */
  const drop = (s: any, to: number | null) =>
    h.prisma.product.update({ where: { id: s.product.id }, data: { unitsPerBox: to } });
  const change = async (s: any, to: number) => {
    await h.prisma.$transaction((tx) =>
      recordPackChange(tx, { tenantId: s.tenantId, productId: s.product.id, to }),
    );
    await drop(s, to);
  };
  const changeToNone = async (s: any) => {
    await h.prisma.$transaction((tx) =>
      recordPackChange(tx, { tenantId: s.tenantId, productId: s.product.id, to: null }),
    );
    await drop(s, null);
  };
  const old = (make: any, pack: (s: any) => Promise<unknown>) =>
    sale({
      first: 6,
      price: 24,
      pack: 24,
      ...make,
      before: async (s: any) => {
        await h.prisma.orderItem.updateMany({
          where: { tenantId: s.tenantId },
          data: { createdAt: new Date("1999-01-01") },
        });
        await pack(s);
      },
    }) as Promise<any>;
  /**
   * The same sale made by the real doors: 6 packs of 24 at 24.00 (or 6 singles at 1.00), and 2 boxes beside them when `mixed`;
   * delivered, then the bill cut to `cut` with `added` put on it as a row, and sent. Lines dated 1999.
   */
  const appSale = async ({ pack = 24, cut = 6, added = 0, mixed = false }) => {
    const base = await seed({ first: 1 });
    const { tenantId, admin } = base;
    const as = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
    const where = { tenantId };
    const price = pack || 1;
    const product = await h.prisma.product.create({
      data: {
        name: `App ${tenantId}`,
        unit: "ea",
        pricePerUnit: price,
        unitsPerBox: pack || null,
        currentStock: 1000,
        ...where,
      },
    });
    const customerId = base.order.customerId;
    const boxes = { productId: product.id, qty: 2 * pack, boxes: 2, pieces: 0 };
    const items = [{ productId: product.id, qty: 6 }, ...(mixed ? [boxes] : [])];
    const before = await h.prisma.order.findMany({ where, select: { id: true } });
    await as(() => h.orders.createSale({ customerId, items, deliveredNow: false } as any, admin));
    const order = await h.prisma.order.findFirstOrThrow({
      where: { ...where, id: { notIn: before.map((o) => o.id) } },
    });
    const mine = { ...where, orderId: order.id };
    await h.prisma.orderItem.updateMany({
      where: mine,
      data: { createdAt: new Date("1999-01-01") },
    });
    for (const status of ["CONFIRMED", "OUT_FOR_DELIVERY", "DELIVERED"])
      await as(() => h.orders.changeStatus(order.id, { status } as any, admin));
    const bill = () => h.prisma.invoice.findFirstOrThrow({ where: mine, include: { items: true } });
    let invoice: any = await bill();
    if (cut !== 6 || added) {
      const rows = invoice.items.map((it: any) => ({
        id: it.id,
        productId: it.productId,
        description: it.description,
        qty: cut,
        unitPrice: Number(it.unitPrice),
        taxRate: 0,
      }));
      if (added) rows.push({ ...rows[0], id: undefined, qty: added });
      const { updatedAt } = invoice;
      await as(() =>
        h.invoicesService.update(
          invoice.id,
          { expectedUpdatedAt: updatedAt.toISOString(), items: rows } as any,
          admin,
        ),
      );
    }
    await as(() => h.invoicesService.send(invoice.id)).catch(async () => {
      await h.prisma.invoice.update({ where: { id: invoice.id }, data: { status: "SENT" } });
    });
    await h.prisma.orderItem.updateMany({
      where: mine,
      data: { createdAt: new Date("1999-01-01") },
    });
    invoice = await bill();
    const lines = await h.prisma.orderItem.findMany({
      where: { ...mine, productId: product.id, boxes: null },
      orderBy: { position: "asc" },
    });
    return { ...base, order, product, lines, invoice, price };
  };
  const fromApp = (make: Parameters<typeof appSale>[0]) =>
    sale({ made: appSale(make), offAndAgain: async () => {} }) as Promise<any>;
  const gonePack = (s: any) => drop(s, null);
  const offAndBack = async (s: any) => {
    await drop(s, null);
    await change(s, 24);
  };
  const added = { cut: 1, added: 1 };

  it.each([
    ["item 3", { billed: 6 }, gonePack, "C4 R72", [4, 72]],
    ["item 3, driver", { billed: 6 }, gonePack, "D4 R72", [0, 72]],
    ["item 3, driver naming the line", { billed: 6 }, gonePack, "N4 R96", [0, 96]],
    ["item 3, office then driver", { billed: 6 }, gonePack, "C4 D1 R72", [4, 0, 72]],
    ["pack off, then back", { billed: 6 }, offAndBack, "R24", [24]],
    ["a row added, 2 of 6, pack off", added, gonePack, "D2 R12 R48", [0, 12, 36]],
    [
      "a row added, 4 of 6, pack off on record",
      { billed: 3, added: 1 },
      changeToNone,
      "D4 R72",
      [0, 72],
    ],
  ])(
    "before the date, %s: as on master",
    async (_, make, pack, steps, want) => {
      const s = "added" in make ? await fromApp(make) : await old(make, async () => {});
      if (!("added" in make))
        await h.prisma.invoiceItem.updateMany({
          where: { tenantId: s.tenantId },
          data: { unitsPerBox: 24 },
        });
      await pack(s);
      const got: Array<number | "x"> = [];
      for (const step of steps.split(" ")) {
        const qty = Number(step.slice(1));
        const save =
          step[0] === "R"
            ? () => s.record(qty)
            : async () =>
                (await s.back(qty, step[0] === "C" ? undefined : "DRIVER", step[0] !== "D")).credit;
        got.push(
          await save().catch((e) => {
            console.log("ERR", step, e.message);
            return "x" as const;
          }),
        );
      }
      expect(got).toEqual(want);
    },
    120_000,
  );

  it.each([2, 4, 6])(
    "before the date, item 4: 6 singles billed 1 plus an added row, later a pack of 12, %i back: 2.00",
    async (qty) => {
      const s = await fromApp({ pack: 0, ...added });
      await change(s, 12);
      expect((await s.back(qty, undefined, false)).credit).toBe(2);
    },
    90_000,
  );

  it("packs on one line and boxes on another, no pack ever changed: as on master", async () => {
    const s = await fromApp({ mixed: true });
    expect(await run(s, "C2 R48")).toEqual(["x", 48]);
  }, 90_000);

  /** 6 packs beside 2 boxes, billed in full, the lines dated after the edge and a day apart, then the pack changed. */
  const beside = async (boxesOlder: boolean, to: number | null) => {
    const s = await fromApp({ mixed: true });
    const where = { tenantId: s.tenantId, productId: s.product.id };
    for (const boxed of [false, true])
      await h.prisma.orderItem.updateMany({
        where: { ...where, boxes: boxed ? { not: null } : null },
        data: { createdAt: new Date(boxed === boxesOlder ? "2001-01-01" : "2001-01-02") },
      });
    await (to ? change(s, to) : changeToNone(s));
    return s;
  };
  const made = [
    [12, true],
    [48, true],
    [12, false],
    [48, false],
  ] as const;

  it.each(made)(
    "packs beside boxes, the pack made %i, boxes older %s: a driver's 4 naming no line is refused as on master",
    async (to, boxesOlder) => {
      const s = await beside(boxesOlder, to);
      const before = (await s.now()).shelf;
      await expect(s.back(4, "DRIVER", false)).rejects.toMatchObject({ status: 409 });
      const where = { tenantId: s.tenantId };
      expect([(await s.now()).shelf, await h.prisma.return.count({ where })]).toEqual([before, 0]);
      // the way out: Record return
      expect([await s.record(96), (await s.now()).shelf]).toEqual([96, before + 96]);
    },
    120_000,
  );

  it.each(made)(
    "the same sale, made %i, boxes older %s: a driver's 4 naming the packs is 96.00",
    async (to, boxesOlder) => {
      const s = await beside(boxesOlder, to);
      const before = (await s.now()).shelf;
      expect((await s.back(4, "DRIVER", true)).credit).toBe(96);
      expect((await s.now()).shelf).toBe(before + 96);
    },
    120_000,
  );

  it.each([
    [true, 4],
    [false, 96],
  ])(
    "packs beside boxes, the pack removed, boxes older %s: a driver's 4 naming no line stays %i.00, as on master",
    async (boxesOlder, credit) => {
      const s = await beside(boxesOlder, null);
      expect((await s.back(4, "DRIVER", false)).credit).toBe(credit);
    },
    120_000,
  );

  it("one unit, T8: 4 packs back are 96 on the shelf", async () => {
    const s = await resized({});
    const before = (await s.now()).shelf;
    await s.back(4, "DRIVER", false);
    expect((await s.now()).shelf).toBe(before + 96);
  }, 90_000);

  it("one unit, T8: a line typed as boxes", async () => {
    const before = async (s: any) => {
      const where = { tenantId: s.tenantId };
      const boxes = { unitsPerBox: 24, pieces: 0 };
      await h.prisma.orderItem.updateMany({
        where,
        data: { ...boxes, boxes: 6, qty: 144, deliveredQty: 144, invoicedQty: 144 },
      });
      await h.prisma.invoiceItem.updateMany({
        where,
        data: { ...boxes, boxes: 2, qty: 48, subtotal: 10 },
      });
      await h.prisma.invoice.updateMany({ where, data: { subtotal: 10, total: 10 } });
      await h.prisma.product.update({ where: { id: s.product.id }, data: { unitsPerBox: 12 } });
    };
    const s = await sale({ first: 6, price: 5, pack: 24, before, offAndAgain: async () => {} });
    await h.prisma.invoice.updateMany({
      where: { tenantId: s.tenantId },
      data: { status: "SENT" },
    });
    // as before: the boxed line is counted in pieces, and the 96 take the bill
    expect(await run(s as any, "D96 R48")).toEqual([10, "x"]);
  }, 90_000);

  it.each([24, null])(
    "below master (b): the bill (row stores %j) written off, the pack removed, the driver's 6 settle at 0.00",
    async (stored) => {
      const s = await resized({ to: null, stored });
      const where = { tenantId: s.tenantId };
      await h.prisma.invoice.updateMany({ where, data: { status: "WRITTEN_OFF" } });
      expect(await run(s, "D6")).toEqual([0]);
      const ret = await h.prisma.return.findFirstOrThrow({ where });
      expect([ret.status, (await s.now()).shelf]).toEqual(["REFUNDED", 100]);
    },
    90_000,
  );

  it.each([24, 12])(
    "below master (c): a row added on the invoice (stores %i), pack 12: 96 pieces credit the bill once",
    async (stored) => {
      expect(await run(await resized({ added: 1, stored }), "R96 R48")).toEqual([10, 0]);
    },
    90_000,
  );

  /** The line lowered to 2 packs by hand; `booked`: the order's sale rows lowered to those 48 pieces too. */
  const lowered = async (make: Parameters<typeof resized>[0], booked = false) => {
    const s = await resized(make);
    const where = { tenantId: s.tenantId };
    await h.prisma.orderItem.updateMany({
      where,
      data: { qty: 2, deliveredQty: 2, invoicedQty: 2 },
    });
    if (booked)
      await h.prisma.stockMovement.updateMany({
        where: { ...where, type: "SALE" },
        data: { quantity: -48 },
      });
    return s;
  };
  const rows = [24, null];

  it.each(
    rows.flatMap((stored) =>
      (
        [
          [{ to: null }, "D4 R48", [0, 10]],
          [{ to: null }, "C4 R48", [10, 0]],
          [{ to: 12 }, "D4 R48", [0, 10]],
        ] as const
      ).map(([make, steps, want]) => [{ ...make, stored }, steps, want] as const),
    ),
  )(
    "one unit, A1 (6 packs out, the line says 2): %j %s",
    async (make, steps, want) => {
      const s = await lowered(make);
      const before = (await s.now()).shelf;
      expect(await run(s, steps)).toEqual(want);
      expect((await s.now()).shelf - before).toBe(144);
    },
    90_000,
  );

  it.each([
    ["D4 D4", [0, "x"]],
    ["D7", ["x"]],
    ["R48 D4", [10, 0]],
    ["R96 D2", [10, 0]],
  ])(
    "one unit, A1 (6 packs out, the line says 2): %s",
    async (steps, want) => {
      expect(await run(await lowered({ to: null, stored: null }), steps)).toEqual(want);
    },
    90_000,
  );

  it.each(rows)(
    "one unit, A2 (only 2 packs out, row stores %j): 4 back stays refused, 2 save",
    async (stored) => {
      const s = await lowered({ to: null, stored }, true);
      for (const role of ["DRIVER", undefined])
        await expect(s.back(4, role, role === undefined)).rejects.toThrow("of 2");
      expect(await run(s, "D2")).toEqual([10]);
    },
    90_000,
  );

  it.each([24, 12])(
    "R-4741: a row added (stores %i), pack 12: goods past the sale still ask",
    async (stored) => {
      const make = { added: 1, stored };
      expect(await run(await resized(make), "R96 R96")).toEqual([10, "x"]);
      expect(await run(await resized(make), "R96 R48")).toEqual([10, 0]);
      expect(await run(await resized(make), "R200")).toEqual([stored === 24 ? 19.17 : 25.56]);
    },
    180_000,
  );

  /** 6 boxes of 24 handed over, 2 billed at 5.00 and sent; the product's pack never changed. */
  const kept = async () => {
    const boxes = { unitsPerBox: 24, pieces: 0 };
    const before = async (s: any) => {
      const where = { tenantId: s.tenantId };
      await h.prisma.orderItem.updateMany({
        where,
        data: { ...boxes, boxes: 6, qty: 144, deliveredQty: 144, invoicedQty: 48 },
      });
      await h.prisma.invoiceItem.updateMany({
        where,
        data: { ...boxes, boxes: 2, qty: 48, subtotal: 10 },
      });
      await h.prisma.invoice.updateMany({ where, data: { subtotal: 10, total: 10 } });
    };
    const s = await sale({ first: 6, price: 5, pack: 24, before, offAndAgain: async () => {} });
    await h.prisma.invoice.updateMany({
      where: { tenantId: s.tenantId },
      data: { status: "SENT" },
    });
    return s;
  };

  // all 6 packs back (D driver, C Create Return, R Record return in pieces): [credit, pieces on the shelf]
  it.each(
    [false, true].flatMap((low) =>
      [24, 12, null].flatMap((to) => ["D", "C", "R"].map((door) => [low, to, door] as const)),
    ),
  )(
    "R-4741 table, line lowered %j, pack %j, %s",
    async (low, to, door) => {
      // 24 = the pack never changed (`resized` records a change even to the same size): a boxed line, every door counts pieces
      const s: any = to === 24 ? await kept() : await resized({ to });
      const two = to === 24 ? { qty: 48, boxes: 2 } : { qty: 2 };
      if (low)
        await h.prisma.orderItem.updateMany({
          where: { tenantId: s.tenantId },
          data: { ...two, deliveredQty: two.qty, invoicedQty: two.qty },
        });
      const before = (await s.now()).shelf;
      const got = await run(s, `${door}${to === 24 || door === "R" ? 144 : 6}`);
      // an unlowered boxed line: Record return prices the 4 unbilled boxes, as on master
      const credit = to === 24 && door === "R" && !low ? 30 : 10;
      expect([got, (await s.now()).shelf - before]).toEqual([[credit], 144]);
    },
    90_000,
  );

  it.each([
    ["D2 D4", [0, 10]],
    ["D4 D2", [0, 10]],
    ["D5 R24", [5, 5]],
  ])(
    "R-4741, A1 on pack 12 (row stores 24): %s",
    async (steps, want) => {
      expect(await run(await lowered({ to: 12, stored: 24 }), steps)).toEqual(want);
    },
    90_000,
  );

  // two lines of 6 packs, both lowered to 2: the 8 packs cut off are shared, not one set each
  it.each([null, 12].flatMap((to) => [6, 10].map((qty) => [to, qty] as const)))(
    "R-4741, two lowered lines, pack %j: %i packs back on each",
    async (to, qty) => {
      const before = async (s: any) => {
        await h.prisma.$transaction((tx) =>
          recordPackChange(tx, { tenantId: s.tenantId, productId: s.product.id, to }),
        );
        await h.prisma.product.update({ where: { id: s.product.id }, data: { unitsPerBox: to } });
      };
      const s: any = await sale({ first: 6, second: 6, billed: 2, price: 5, pack: 24, before });
      const where = { tenantId: s.tenantId };
      await h.prisma.orderItem.updateMany({
        where,
        data: { qty: 2, deliveredQty: 2, invoicedQty: 2 },
      });
      const returns: any = h.module.get(ReturnsService);
      const back = (line: any) =>
        s.as(() =>
          returns.create(
            {
              orderId: s.order.id,
              reason: "EXCESS_ORDER",
              items: [{ productId: s.product.id, orderItemId: line.id, qty, restock: true }],
            },
            s.admin.sub,
            "TENANT_ADMIN",
          ),
        );
      await back(s.lines[0]);
      if (qty === 6) await back(s.lines[1]);
      else await expect(back(s.lines[1])).rejects.toThrow("remaining returnable qty (2)");
    },
    90_000,
  );

  // each pins one condition of `isCertain`: without it these read as certain and credit 0.00
  it("a second line of the product that never left is not certain: 34 back is 12.00", async () => {
    const s = await sale({
      second: 10,
      before: async (s: any) => {
        const where = { orderItemId: s.lines[1].id };
        await h.prisma.invoiceItem.deleteMany({ where });
        s.invoice.items = s.invoice.items.filter((it: any) => it.orderItemId !== s.lines[1].id);
        await h.prisma.orderItem.update({
          where: { id: s.lines[1].id },
          data: { deliveredQty: 0, status: "PENDING" },
        });
        await h.prisma.stockMovement.deleteMany({ where: { reference: `ORDER:${s.order.id}` } });
        await h.bookSale(s.tenantId, s.order.id, [{ productId: s.product.id, qty: 40 }]);
      },
    });
    expect(await s.back(34)).toEqual({ credit: 12, frozen: 0 });
  }, 90_000);

  it("its only bill voided is not certain: nothing is frozen as never billed", async () => {
    const s = await sale();
    await h.prisma.invoice.update({ where: { id: s.invoice.id }, data: { status: "VOID" } });
    await s.receive(34);
    const item = await h.prisma.returnItem.findFirstOrThrow({ where: { tenantId: s.tenantId } });
    expect(Number(item.neverBilledQty ?? 0)).toBe(0);
  }, 90_000);

  it("the one bill row not naming the line is not certain: nothing is frozen as never billed", async () => {
    const s = await sale();
    const where = { tenantId: s.tenantId };
    const { id, invoiceId, ...row } = await h.prisma.invoiceItem.findFirstOrThrow({ where });
    const other = await h.prisma.product.create({
      data: { ...where, name: `O ${s.tenantId}`, unit: "ea", pricePerUnit: 2, currentStock: 0 },
    });
    // the line's row now sells another product, and this product has one row added by hand
    await h.prisma.invoiceItem.update({ where: { id }, data: { productId: other.id } });
    await h.prisma.invoiceItem.create({ data: { ...row, invoiceId, orderItemId: null } as any });
    await s.receive(34);
    const item = await h.prisma.returnItem.findFirstOrThrow({ where });
    expect(Number(item.neverBilledQty ?? 0)).toBe(0);
  }, 90_000);

  it("two receives at once, 34 and 6: 12.00 in all, 34 frozen once", async () => {
    const s = await sale();
    const ids = await Promise.all([34, 6].map((qty) => s.receive(qty)));
    for (const id of ids) await s.refund(id);
    const items = await h.prisma.returnItem.findMany({ where: { tenantId: s.tenantId } });
    expect(items.reduce((n, i) => n + Number(i.neverBilledQty ?? 0), 0)).toBe(34);
    expect((await s.notes()).reduce((n, c) => n + Number(c.amount), 0)).toBe(12);
  }, 90_000);
});
