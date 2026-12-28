/**
 * W-3234, real Postgres, a REAL OrdersService over a REAL InvoicesService: what is typed on an invoice beside a line that was
 * billed short on purpose stays when the order is saved again. With the invoice-led switch off, every figure is what it was
 * before W-2667, W-2846 and W-2938.
 *
 * The sale: A 10 x 5.00, B 5 x 4.00 billed 3, C 2 x 3.00. Order 76.00, billed 68.00.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w3234-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { Logger } from "@nestjs/common";
import { randomUUID } from "crypto";
import type { OrderItem } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { OFFICE_MARKED_NOTE } from "../orders/office-evidence-completion";
import { attachInvoicesNeedReview } from "../orders/order-invoices-review";
import { latestEditRevisionNumber } from "../orders/order-revisions";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "./correction/testing/invoice-led-db-harness";
import { PickupCompleteService } from "../orders/counter-sale/pickup-complete.service";
import { settleOrderInvoice } from "../orders/order-status-invoicing";
import { UpdateFromOrderService } from "./update-from-order";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

/** `billed` of `qty`, all of it delivered. `levy` is the whole line's, per piece. */
interface Line {
  qty: number;
  billed: number;
  price: number;
  pack?: number;
  levy?: number;
}
interface Sale {
  on?: boolean;
  lines?: Line[];
  /** Which counts each draft bills: one draft of every billed count by default. */
  split?: number[][];
  pending?: boolean; // not delivered
  by?: "driver" | "nobody"; // who recorded the delivered counts; the office by default
  sent?: number; // the nth invoice went out
  discount?: number;
  fee?: number;
  paid?: number;
  tax?: number;
}
const A: Line = { qty: 10, billed: 10, price: 5 };
const B: Line = { qty: 5, billed: 3, price: 4 };
const C: Line = { qty: 2, billed: 2, price: 3 };
const TWO = [
  [10, 0, 0],
  [0, 3, 2],
];
const BOXED: Line[] = [
  { qty: 48, billed: 48, price: 30, pack: 12 },
  { qty: 24, billed: 14, price: 10, pack: 12 },
  C,
];
const LEVIED: Line[] = [{ ...A, levy: 2 }, { ...B, levy: 1 }, C];
const WHOLE: Line[] = [A, { ...B, billed: 5 }, C];
/** Its two drafts: A, then B and C. */
const SPLIT = [
  [10, 0, 0],
  [0, 5, 2],
];

type Row = Record<string, any>;
/** What each row of the invoice becomes, by its order line's place; `null` takes it off. */
type Typed = { 0?: Row | null; 1?: Row | null; 2?: Row | null; addD?: boolean };

describeDb("W-3234: what is typed beside a line billed short stays, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let fromOrder: UpdateFromOrderService;
  const tenants: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    fromOrder = new UpdateFromOrderService(h.prisma, h.invoicesService);
    h.orders.fromOrder = fromOrder;
  }, 120_000);
  afterAll(async () => {
    await deleteTestTenants(h.prisma, tenants);
    await h?.prisma.$disconnect();
  }, 120_000);

  const money = (l: Line) => (l.price * l.qty) / (l.pack ?? 1);
  const boxes = (qty: number, pack?: number) =>
    pack ? { boxes: Math.floor(qty / pack), pieces: qty % pack, unitsPerBox: pack } : {};

  async function sell(o: Sale = {}) {
    const { prisma } = h;
    seq += 1;
    const slug = assertTestTenant(`qa-w3234-${RUN}-${seq}`, "typed-beside-short-line.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    tenants.push(tenantId);
    if (o.on !== false) h.switchOn.add(tenantId);
    const user = (role: "TENANT_ADMIN" | "CUSTOMER" | "DRIVER") =>
      prisma.user.create({
        data: {
          email: `${role}-${slug}@example.invalid`,
          username: `${role}-${slug}`,
          role,
          tenantId,
        },
      });
    const admin = await user("TENANT_ADMIN");
    const customer = await prisma.customer.create({
      data: {
        userId: (await user("CUSTOMER")).id,
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
      },
    });
    const lines = o.lines ?? [A, B, C];
    const subtotal = lines.reduce((n, l) => n + money(l), 0);
    const levies = lines.reduce((n, l) => n + (l.levy ?? 0) * l.qty, 0);
    const tax = Math.round(subtotal * (o.tax ?? 0) * 100) / 100;
    h.orders.systemConfig = {
      get: async () => (o.tax ? String(o.tax * 100) : null),
      getAll: async () => ({}),
    };
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: o.pending ? "CONFIRMED" : "DELIVERED",
        subtotal,
        tax,
        shippingFee: o.fee ?? 0,
        discountAmount: o.discount ?? 0,
        total: subtotal + tax + levies + (o.fee ?? 0) - (o.discount ?? 0),
        tenantId,
      },
    });
    const driver =
      o.by === "driver" &&
      (await prisma.driver.create({ data: { tenantId, userId: (await user("DRIVER")).id } }));
    const rows: OrderItem[] = [];
    for (const [position, l] of lines.entries()) {
      const category = l.levy
        ? await prisma.trackedCategory.create({
            data: {
              tenantId,
              name: `cat-${position}-${slug}`,
              taxType: "EXCISE_PER_UNIT",
              rate: l.levy,
            },
          })
        : null;
      const product = await prisma.product.create({
        data: {
          name: `Item ${position} ${slug}`,
          unit: "ea",
          pricePerUnit: l.price,
          ...(l.pack ? { unitsPerBox: l.pack } : {}),
          currentStock: 500,
          trackedCategoryId: category?.id ?? null,
          tenantId,
        },
      });
      const row = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: product.id,
          status: o.pending ? "PENDING" : "DELIVERED",
          position,
          qty: l.qty,
          ...boxes(l.qty, l.pack),
          trackedCategoryId: category?.id ?? null,
          categoryTaxAmount: (l.levy ?? 0) * l.qty,
          ...(l.levy ? { categoryTaxType: "EXCISE_PER_UNIT", categoryTaxRate: l.levy } : {}),
          deliveredQty: o.pending || o.by === "nobody" ? 0 : l.qty,
          unitPrice: l.price,
          subtotal: money(l),
        },
      });
      if (!o.pending && o.by !== "nobody")
        await prisma.deliveryMutation.create({
          data: {
            tenantId,
            orderId: order.id,
            orderItemId: row.id,
            productId: product.id,
            type: "DELIVERED",
            quantityDelivered: l.qty,
            ...(driver ? { driverId: driver.id } : { note: OFFICE_MARKED_NOTE }),
          },
        });
      rows.push(row);
    }
    const sold = rows.map((r) => ({ productId: r.productId!, qty: Number(r.qty) }));
    await h.bookSale(tenantId, order.id, sold);
    const invoices: string[] = [];
    for (const bill of o.split ?? [lines.map((l) => l.billed)]) {
      const items = rows
        .map((r, i) => ({ orderItemId: r.id, qty: bill[i] }))
        .filter((it) => it.qty > 0);
      const made: any = await h.tenantCtx.run(tenantId, () =>
        h.invoicesService.createPartialFromOrder(order.id, { items } as any),
      );
      invoices.push((made.invoice ?? made).id);
    }
    if (o.sent !== undefined)
      await prisma.invoice.update({
        where: { id: invoices[o.sent] },
        data: { status: "SENT", sentAt: new Date() },
      });
    if (o.paid)
      await prisma.invoicePayment.create({
        data: { tenantId, invoiceId: invoices[0], amount: o.paid, method: "CASH", status: "PAID" },
      });
    const actor = {
      sub: admin.id,
      username: admin.username,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    return { tenantId, slug, orderId: order.id, rows, invoices, actor, d: "" };
  }
  type Sold = Awaited<ReturnType<typeof sell>>;

  /** "saved", or the refusal's status and code. */
  const said = (work: Promise<unknown>): Promise<string> =>
    work.then(
      () => "saved",
      (e: any) => {
        if (typeof e?.getStatus !== "function") throw e;
        return `${e.getStatus()} ${e.getResponse()?.code}`;
      },
    );

  /** The invoice's own editor: every row as stored, then what was typed. The invoice is the last one that holds a typed row. */
  const type = async (s: Sold, typed: Typed): Promise<string> => {
    const live = await h.prisma.invoice.findMany({
      where: { id: { in: s.invoices } },
      include: { items: { orderBy: { position: "asc" } } },
    });
    const at = (r: Row) => s.rows.findIndex((x) => x.id === r.orderItemId);
    const inOrder = s.invoices.map((id) => live.find((i) => i.id === id)!);
    const holds = inOrder.filter((i) => i.items.some((r) => at(r) in typed));
    const inv = holds.at(-1) ?? inOrder[0];
    const items: Row[] = inv.items.flatMap((r) => {
      const change = (typed as Record<number, Row | null>)[at(r)];
      if (change === null) return [];
      return [
        {
          id: r.id,
          orderItemId: r.orderItemId,
          productId: r.productId,
          description: r.description,
          qty: Number(r.qty),
          unitPrice: Number(r.unitPrice),
          ...(r.boxes != null ? { boxes: r.boxes, pieces: r.pieces } : {}),
          ...(r.unitsPerBox ? { unitsPerBox: r.unitsPerBox } : {}),
          ...(Number(r.taxRate) ? { taxRate: Number(r.taxRate) } : {}),
          ...change,
        },
      ];
    });
    if (typed.addD) {
      const { tenantId, slug } = s;
      const data = {
        name: `Item D ${slug}`,
        unit: "ea",
        pricePerUnit: 9,
        currentStock: 500,
        tenantId,
      };
      s.d = (await h.prisma.product.create({ data })).id;
      items.push({ productId: s.d, description: data.name, qty: 1, unitPrice: 9 });
    }
    return said(
      h.tenantCtx.run(s.tenantId, async () =>
        h.invoicesService.update(
          inv.id,
          {
            items,
            expectedUpdatedAt: inv.updatedAt.toISOString(),
            expectedOrderRevisionNumber: await latestEditRevisionNumber(h.prisma as any, s.orderId),
          } as any,
          s.actor as any,
        ),
      ),
    );
  };
  const save = (s: Sold, dto: Row) =>
    said(
      h.tenantCtx.run(s.tenantId, () =>
        h.orders.updateOrderItems(
          s.orderId,
          { replaceAll: false, items: [], ackSentRevert: true, ...dto },
          s.actor,
        ),
      ),
    );
  let notes = 0;
  const note = (s: Sold) => save(s, { orderNotes: `call first ${(notes += 1)}` });
  const cTo4 = (s: Sold, more: Row = {}) =>
    save(s, { items: [{ id: s.rows[2].id, qty: 4, correctDelivered: true }], ...more });
  const aAt7 = (s: Sold) =>
    save(s, { items: [{ id: s.rows[0].id, unitPrice: 7, overrideReason: "deal" }] });
  const send = (s: Sold) =>
    said(h.tenantCtx.run(s.tenantId, () => h.invoicesService.send(s.invoices[0], {} as any)));
  const updateFromOrder = (s: Sold) =>
    said(
      h.tenantCtx.run(s.tenantId, async () => {
        const [id] = s.invoices;
        const { rows } = await fromOrder.preview(id);
        const choices = Object.fromEntries(
          rows
            .filter((r) => r.allowed.length)
            .map((r) => [r.key, r.kind === "UNPAIRED" ? "KEEP_AS_EXTRA" : "USE_ORDER"]),
        ) as any;
        const p = await fromOrder.preview(id, choices);
        const expected = {
          expectedUpdatedAt: p.updatedAt,
          expectedNewTotal: p.newInvoiceTotal!,
          expectedOrderTotal: p.orderTotalAfter!,
        };
        await fromOrder.apply(id, { choices, ...expected }, s.actor.sub);
      }),
    );

  /** Every live invoice ("total [rows]"), the order and its lines, and what stock moved for A, B, C (and D). */
  async function state(s: Sold) {
    const invoices = await h.prisma.invoice.findMany({
      where: { id: { in: s.invoices }, status: { not: "VOID" } },
      include: { items: { orderBy: { position: "asc" } } },
    });
    const order = await h.prisma.order.findUniqueOrThrow({
      where: { id: s.orderId },
      include: { lineItems: { where: { status: { not: "CANCELLED" } } } },
    });
    const moved = await h.prisma.stockMovement.groupBy({
      by: ["productId"],
      where: { tenantId: s.tenantId },
      _sum: { quantity: true },
    });
    const goods = [...s.rows.map((r) => r.productId!), ...(s.d ? [s.d] : [])];
    const name = (productId: string | null) => "ABCD"[goods.indexOf(productId!)];
    const byName = (x: string, y: string) => x.localeCompare(y);
    const sorted = s.invoices.flatMap((id) => invoices.filter((i) => i.id === id));
    return {
      billed: Math.round(sorted.reduce((n, i) => n + Number(i.total), 0) * 100) / 100,
      invoices: sorted.map(
        (i) =>
          `${Number(i.total)}: ${i.items
            .map((r) => `${name(r.productId)} ${Number(r.qty)}@${Number(r.unitPrice)}`)
            .sort(byName)
            .join(", ")}`,
      ),
      order: `${Number(order.total)}: ${order.lineItems
        .map(
          (l) =>
            `${name(l.productId)} ${Number(l.invoicedQty)} of ${Number(l.qty)}@${Number(l.unitPrice)}`,
        )
        .sort(byName)
        .join(", ")}`,
      stock: goods.map((g) => Number(moved.find((m) => m.productId === g)?._sum.quantity ?? 0)),
    };
  }

  describe("switch off: every figure as before these fixes", () => {
    const REVIEW = "409 ORDER_INVOICES_NEED_REVIEW";
    const AFTER = "400 INVOICE_SENDS_AFTER_DELIVERY";
    const two: Sale = { on: false, split: TWO };
    const pending: Sale = { on: false, pending: true };
    const sameAgain = (s: Sold) => type(s, {});
    const raise: Typed = { 0: { qty: 12 } };
    const add: Typed = { addD: true };
    const raised = ["60: A 12@5", "18: B 3@4, C 2@3"];
    const added = ["59: A 10@5, D 1@9", "18: B 3@4, C 2@3"];
    const order = "76: A 10 of 10@5, B 3 of 5@4, C 2 of 2@3";
    const whole = "76: A 10 of 10@5, B 5 of 5@4, C 2 of 2@3";

    type Step = (s: Sold, rev: number) => Promise<string>;
    const oldPage: Step = (s, rev) => cTo4(s, { expectedRevisionNumber: rev });
    it.each<[string, Sale, Typed, Step[], string[], string[], string]>([
      ["A raised, two notes", two, raise, [note, note], [REVIEW, REVIEW], raised, order],
      ["A raised, C to 4", two, raise, [(s) => cTo4(s), note], [REVIEW, REVIEW], raised, order],
      ["A raised, C to 4, old page", two, raise, [oldPage, note], [REVIEW, REVIEW], raised, order],
      ["A raised, A at 7.00", two, raise, [aAt7, note], [REVIEW, REVIEW], raised, order],
      ["A raised, sent, a note", two, raise, [send, note], [REVIEW, REVIEW], raised, order],
      ["A raised, saved again", two, raise, [sameAgain, note], ["saved", REVIEW], raised, order],
      ["D added, two notes", two, add, [note, note], [REVIEW, REVIEW], added, order],
      ["D added, C to 4", two, add, [(s) => cTo4(s), note], [REVIEW, REVIEW], added, order],
      ["D added, C to 4, old page", two, add, [oldPage, note], [REVIEW, REVIEW], added, order],
      ["D added, A at 7.00", two, add, [aAt7, note], [REVIEW, REVIEW], added, order],
      ["D added, sent, a note", two, add, [send, note], [REVIEW, REVIEW], added, order],
      ["D added, saved again", two, add, [sameAgain, note], ["saved", REVIEW], added, order],
      [
        "C at 4.00 and D added beside the short line",
        two,
        { 2: { unitPrice: 4 }, addD: true },
        [note, note],
        [REVIEW, REVIEW],
        ["50: A 10@5", "29: B 3@4, C 2@4, D 1@9"],
        order,
      ],
    ])(
      "two drafts: %s",
      async (_n, sale, typed, steps, answers, invoices, orderAfter) => {
        const s = await sell(sale);
        await save(s, { orderNotes: "first" }); // a revision, for the page opened before the edit
        const rev = await latestEditRevisionNumber(h.prisma as any, s.orderId);
        expect(await type(s, typed)).toBe("saved");
        const got: string[] = [];
        for (const step of steps) got.push(await step(s, rev as number));
        expect(got).toEqual(answers);
        expect(await state(s)).toMatchObject({
          invoices,
          order: orderAfter,
          stock: typed.addD ? [-10, -5, -2, 0] : [-10, -5, -2],
        });
      },
      90_000,
    );

    it.each<[string, Typed]>([
      ["A raised", raise],
      ["A at 6.00", { 0: { unitPrice: 6 } }],
      ["B at 5.00", { 1: { unitPrice: 5 } }],
      ["D added", add],
      ["C taken off", { 2: null }],
    ])(
      "not delivered, %s: the invoice refuses it, and a note bills the whole order",
      async (_n, typed) => {
        const s = await sell(pending);
        expect(await type(s, typed)).toBe(AFTER);
        expect([await note(s), await note(s)]).toEqual(["saved", "saved"]);
        expect(await state(s)).toMatchObject({
          invoices: ["76: A 10@5, B 5@4, C 2@3"],
          order: whole,
        });
      },
      90_000,
    );
  });

  // W-2667, amended 2026-12-27: before delivery, only open drafts and nothing billed short: they follow the order up and down
  describe("two drafts made by hand, not delivered, the order changed", () => {
    type Change = (s: Sold) => Promise<string>;
    const lines =
      (...changes: Array<[number, Row]>): Change =>
      (s) =>
        save(s, { items: changes.map(([i, change]) => ({ id: s.rows[i].id, ...change })) });
    const aTo = (qty: number) => lines([0, { qty }]);
    const off = (i: number) => lines([i, { action: "CANCEL" }]);
    const again =
      (i: number): Change =>
      (s) => {
        const { productId, qty, unitPrice } = s.rows[i];
        return save(s, { items: [{ productId, qty: Number(qty), unitPrice: Number(unitPrice) }] });
      };
    const hand: Sale = { lines: WHOLE, split: SPLIT, pending: true };
    /** Each draft's total, the order's, how many live invoices there are, and the lines not billed whole. */
    const seen = async (s: Sold) => {
      const live = await h.prisma.invoice.findMany({
        where: { orderId: s.orderId, status: { not: "VOID" } },
      });
      const order = await h.prisma.order.findUniqueOrThrow({
        where: { id: s.orderId },
        include: { lineItems: { where: { status: { not: "CANCELLED" } } } },
      });
      return {
        drafts: s.invoices.map((id) => Number(live.find((i) => i.id === id)?.total)),
        order: Number(order.total),
        live: live.length,
        short: order.lineItems.filter((l) => Number(l.invoicedQty) !== Number(l.qty)).length,
      };
    };

    describe.each([true, false])("switch on: %s", (on) => {
      it.each<[string, Array<[Change, number[]]>]>([
        [
          "A 8, then 10",
          [
            [aTo(8), [40, 26]],
            [aTo(10), [50, 26]],
          ],
        ],
        [
          "A 12, then 10",
          [
            [aTo(12), [60, 26]],
            [aTo(10), [50, 26]],
          ],
        ],
        [
          "C off, then on again",
          [
            [off(2), [50, 20]],
            [again(2), [56, 20]],
          ],
        ],
        [
          "A off, then on again",
          [
            [off(0), [0, 26]],
            [again(0), [0, 76]],
          ],
        ],
        ["B 7", [[lines([1, { qty: 7 }]), [50, 34]]]],
        ["A 12 and B 4 in one save", [[lines([0, { qty: 12 }], [1, { qty: 4 }]), [60, 22]]]],
      ])(
        "%s: the drafts bill the order, and a note keeps it",
        async (_n, steps) => {
          const s = await sell({ ...hand, on });
          for (const [step, drafts] of steps) {
            const right = { drafts, order: drafts[0] + drafts[1], live: 2, short: 0 };
            for (const save of [step, note]) {
              expect(await save(s)).toBe("saved");
              expect(await seen(s)).toEqual(right);
            }
          }
        },
        90_000,
      );

      it("A 12, then delivered: two invoices of 86.00, and a later note saves", async () => {
        const s = await sell({ ...hand, on });
        expect(await aTo(12)(s)).toBe("saved");
        await h.prisma.order.update({
          where: { id: s.orderId },
          data: { status: "OUT_FOR_DELIVERY" },
        });
        const deliver = h.tenantCtx.run(s.tenantId, () =>
          h.orders.changeStatus(s.orderId, { status: "DELIVERED" } as any, s.actor),
        );
        expect(await said(deliver)).toBe("saved");
        const right = { drafts: [60, 26], order: 86, live: 2, short: 0 };
        expect(await seen(s)).toEqual(right);
        expect(await note(s)).toBe("saved");
        expect(await seen(s)).toEqual(right);
      }, 90_000);

      it("A billed 8 of 10 on purpose, C to 4: A stays at 8", async () => {
        const lines8 = [{ ...A, billed: 8 }, WHOLE[1], C];
        const split = [
          [8, 0, 0],
          [0, 5, 2],
        ];
        const s = await sell({ lines: lines8, split, pending: true, on });
        expect(await lines([2, { qty: 4 }])(s)).toBe("saved");
        // switch on, only the line billed short is held (W-2846); switch off, nothing follows, as before
        const right = on ? { drafts: [40, 32], short: 1 } : { drafts: [40, 26], short: 2 };
        expect(await seen(s)).toEqual({ ...right, order: 82, live: 2 });
      }, 90_000);

      it("a sent invoice: not one row changes until the person confirms; then both are drafts and follow", async () => {
        const s = await sell({ ...hand, on, sent: 1 });
        const rows = async () => ({
          order: await h.prisma.order.findUnique({
            where: { id: s.orderId },
            include: { lineItems: { orderBy: { id: "asc" } } },
          }),
          invoices: await h.prisma.invoice.findMany({
            where: { orderId: s.orderId },
            orderBy: { id: "asc" },
            include: { items: { orderBy: { id: "asc" } } },
          }),
        });
        const before = await rows();
        const items = [{ id: s.rows[0].id, qty: 12 }];
        expect(await save(s, { items, ackSentRevert: false })).toMatch(/^409 /);
        expect(await rows()).toEqual(before);
        expect(await save(s, { items })).toBe("saved");
        expect((await rows()).invoices.map((i) => i.status)).toEqual(["DRAFT", "DRAFT"]);
        expect(await seen(s)).toEqual({ drafts: [60, 26], order: 86, live: 2, short: 0 });
      }, 90_000);
    });
  });

  // W-2667, amended twice 2026-12-27: with something billed short and the switch off, every save answers as on master
  describe("two drafts made by hand, B billed 3 of 5, the order changed", () => {
    const EMPTIES = "409 ORDER_EDIT_EMPTIES_ONE_INVOICE";
    const off = async (s: Sold, place = 0, action = "CANCEL") => {
      const { productId } = s.rows[place];
      const line = await h.prisma.orderItem.findFirstOrThrow({
        where: { orderId: s.orderId, productId, status: { not: "CANCELLED" } },
      });
      return save(s, { items: [{ id: line.id, action, deliveredTo: 0 }] });
    };
    /** The whole list, as staff send it from the list editor: the order lines are made anew. */
    const list = (s: Sold, ...places: number[]) =>
      save(s, {
        replaceAll: true,
        items: places.map((i) => {
          const { productId, qty, unitPrice } = s.rows[i];
          return { productId, qty: Number(qty), unitPrice: Number(unitPrice) };
        }),
      });
    const everyRow = async ({ orderId }: Sold) => ({
      order: await h.prisma.order.findUnique({
        where: { id: orderId },
        include: { lineItems: { orderBy: { id: "asc" } } },
      }),
      invoices: await h.prisma.invoice.findMany({
        where: { orderId },
        orderBy: { id: "asc" },
        include: { items: { orderBy: { id: "asc" } } },
      }),
    });
    const drafts = async (s: Sold) =>
      (await state(s)).invoices.map((i: string) => Number(i.split(":")[0]));
    const pending: Sale = { split: TWO, pending: true, on: false };

    it.each<[string, Sale, string]>([
      ["delivered, nothing recorded", { split: TWO, by: "nobody", on: false }, "CANCEL"],
      ["not delivered", pending, "CANCEL"],
      ["not delivered, deleted", pending, "DELETE"],
    ])(
      "switch off, %s: A off is refused, and the goods leave stock once",
      async (_n, sale, how) => {
        const s = await sell(sale);
        expect(await off(s, 0, how)).toBe(EMPTIES);
        expect(await note(s)).toBe("saved");
        expect(await updateFromOrder(s)).toBe("saved");
        expect(await drafts(s)).toEqual([58, 18]);
        expect(await figures(s)).toEqual({ billed: 76, order: 76, stock: [-10, -5, -2] });
      },
      90_000,
    );

    it("switch off, the same list sent again, then A off: saved, the drafts stay", async () => {
      const s = await sell(pending);
      expect(await list(s, 0, 1, 2)).toBe("saved");
      expect(await off(s)).toBe("saved");
      expect(await drafts(s)).toEqual([50, 18]);
      expect(await figures(s)).toEqual({ billed: 68, order: 26, stock: [0, -5, -2] });
    }, 90_000);

    it("switch off, a list without A: refused, and not one row changes", async () => {
      const s = await sell(pending);
      const before = await everyRow(s);
      expect(await list(s, 1, 2)).toBe(EMPTIES);
      expect(await everyRow(s)).toEqual(before);
    }, 90_000);

    it("switch off, all billed: a line taken off isn't short, so A off after C off saves", async () => {
      const s = await sell({ lines: WHOLE, split: SPLIT, pending: true, on: false });
      expect([await off(s, 2), await off(s)]).toEqual(["saved", "saved"]);
      expect(await drafts(s)).toEqual([0, 20]);
      expect(await figures(s)).toEqual({ billed: 20, order: 20, stock: [0, -5, 0] });
    }, 90_000);

    it("switch off, B off leaves nothing billed short: the next save brings its draft in step", async () => {
      const s = await sell(pending);
      expect([await off(s, 1), await note(s)]).toEqual(["saved", "saved"]);
      expect(await drafts(s)).toEqual([50, 6]);
      expect(await figures(s)).toEqual({ billed: 56, order: 56, stock: [-10, 0, -2] });
    }, 90_000);

    /** A request to take A off, approved at the stop. */
    const requestAOff = async (s: Sold, role: "DRIVER" | "TENANT_ADMIN") => {
      const { prisma } = h;
      const { tenantId, orderId } = s;
      const driver = await onRun(s);
      const orderItemId = s.rows[0].id;
      const { id } = await prisma.changeRequest.create({
        data: {
          tenantId,
          orderId,
          orderItemId,
          type: "REMOVE_ITEM",
          payload: { orderItemId },
        },
      });
      const actor = role === "DRIVER" ? driver : s.actor;
      const before = await everyRow(s);
      const answer = await said(
        h.tenantCtx.run(tenantId, () => h.orders.approveChangeRequestAtStop(id, actor as any)),
      );
      return { answer, same: JSON.stringify(await everyRow(s)) === JSON.stringify(before) };
    };

    // R-4814: its drafts don't follow at this door, so 73.61 stayed billed for an order of 28.15
    const A4: Sale = {
      lines: [{ ...A, billed: 4 }, WHOLE[1], C],
      split: [
        [4, 0, 0],
        [0, 5, 2],
      ],
    };
    describe.each([true, false])(
      "a request to take A off, approved at the stop (switch on: %s)",
      (on) => {
        it.each<[string, Sale, number[], "DRIVER" | "TENANT_ADMIN"]>([
          ["B billed 3 of 5, by the driver", { split: TWO }, [54.13, 19.48], "DRIVER"],
          ["B billed 3 of 5, by the office", { split: TWO }, [54.13, 19.48], "TENANT_ADMIN"],
          ["A billed 4 of 10", A4, [21.65, 28.15], "DRIVER"],
        ])(
          "%s: refused, and not one row changes",
          async (_n, sale, bills, role) => {
            const s = await sell({ ...sale, on, pending: true, tax: 0.0825 });
            expect(await drafts(s)).toEqual(bills);
            expect(await requestAOff(s, role)).toEqual({ answer: EMPTIES, same: true });
          },
          90_000,
        );
      },
    );

    it("switch on, A off saves and its draft follows", async () => {
      const s = await sell({ split: TWO, pending: true });
      expect(await off(s)).toBe("saved");
      expect(await drafts(s)).toEqual([0, 18]);
    }, 90_000);
  });

  /** What the invoices bill in all, the order's total, and the lines of A. */
  const figures = async (s: Sold) => {
    const now = await state(s);
    return { billed: now.billed, order: Number(now.order.split(":")[0]), stock: now.stock };
  };

  /** The order goes out on a driver's run; the driver who has it. */
  const onRun = async (s: Sold) => {
    const { prisma } = h;
    const { tenantId, orderId } = s;
    const { customerId } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const route = await prisma.route.create({ data: { tenantId, name: s.slug } });
    const at = { routeId: route.id, stopNumber: 1, customerId };
    const stop = await prisma.routeStop.create({ data: { tenantId, ...at } });
    const data = { email: `d-${s.slug}@example.invalid`, username: `d-${s.slug}`, tenantId };
    const { id: sub } = await prisma.user.create({ data: { ...data, role: "DRIVER" } });
    const driver = await prisma.driver.create({ data: { tenantId, userId: sub } });
    const run = await prisma.routeRun.create({
      data: {
        tenantId,
        routeId: route.id,
        scheduledDate: new Date(),
        status: "IN_PROGRESS",
        driverId: driver.id,
      },
    });
    const { id: routeRunStopId } = await prisma.routeRunStop.create({
      data: { tenantId, routeRunId: run.id, routeStopId: stop.id, stopNumber: 1 },
    });
    await prisma.order.update({
      where: { id: orderId },
      data: { status: "OUT_FOR_DELIVERY", routeRunId: run.id, routeRunStopId },
    });
    return { ...s.actor, sub, role: "DRIVER" as const };
  };

  // W-3086, amendments 3 and 5: the drafts share the order's tax, an edit on one leaves the others as they are, and the
  // order's tax is what its invoices charge
  describe.each([true, false])(
    "two invoices, nothing short, taxed at 8.25 % (switch on: %s)",
    (on) => {
      const taxed: Sale = { lines: WHOLE, split: SPLIT, tax: 0.0825, on };
      const other = (s: Sold) =>
        h.prisma.invoice.findUniqueOrThrow({
          where: { id: s.invoices[1] },
          include: { payments: true },
        });

      it("R-4815: eight prices typed in turn all save, B's draft keeps its own tax, the order is what is billed", async () => {
        const lines: Line[] = [
          { qty: 7, billed: 7, price: 8.3 },
          { qty: 4, billed: 4, price: 1.57 },
        ];
        const split = [
          [7, 0],
          [0, 4],
        ];
        const s = await sell({ lines, split, tax: 0.0825, on });
        const steps: [0 | 1, number, number][] = [
          [0, 6.26, 6.8],
          [0, 1.78, 6.8],
          [1, 7.83, 33.9],
          [0, 13.05, 33.9],
          [0, 14.57, 33.9],
          [1, 20.65, 89.41],
          [1, 1.85, 8.01],
          [1, 15.3, 66.25],
        ];
        const seen: unknown[] = [];
        for (const [line, unitPrice] of steps) {
          const answer = await type(s, { [line]: { unitPrice, taxRate: 0.0825 } });
          const now = await figures(s);
          seen.push([line, unitPrice, Number((await other(s)).total), answer]);
          expect(now.order).toBe(now.billed);
        }
        expect(seen).toEqual(steps.map((step) => [...step, "saved"]));
      }, 90_000);

      it("A off on its own draft: the other draft isn't touched, and the order is what it charges", async () => {
        const s = await sell(taxed);
        const { updatedAt } = await other(s);
        expect(await type(s, { 0: null })).toBe("saved");
        expect(await figures(s)).toMatchObject({ order: 28.14, billed: 28.14 });
        expect((await other(s)).updatedAt).toEqual(updatedAt);
        expect(await note(s)).toBe("saved");
        expect(await figures(s)).toMatchObject({ order: 28.15, billed: 28.15 });
      }, 90_000);

      it.each([
        [false, 93.1], // an open draft may move by a cent at the note, and the order with it
        [true, 93.09],
      ])(
        "A at 6.00: 93.09 billed and ordered; both sent (%s), then a note: %s",
        async (sent, after) => {
          const s = await sell(taxed);
          expect(await type(s, { 0: { unitPrice: 6, taxRate: 0.0825 } })).toBe("saved");
          if (sent)
            await h.prisma.invoice.updateMany({
              where: { orderId: s.orderId },
              data: { status: "SENT", sentAt: new Date() },
            });
          expect(await figures(s)).toMatchObject({ order: 93.09, billed: 93.09 });
          expect(await note(s)).toBe("saved");
          expect(await figures(s)).toMatchObject({ order: after, billed: after });
        },
        90_000,
      );

      const LEVIED_TWO = [{ ...A, levy: 2 }, { ...WHOLE[1], levy: 1 }, C];
      it.each<[string, Sale]>([
        ["a levy a piece", { lines: LEVIED_TWO }],
        ["a shipping fee", { fee: 7.35 }],
        ["a levy and a fee", { lines: LEVIED_TWO, fee: 7.35 }],
      ])(
        "%s: A off, A at 6.00 or C to 4, then a note: the order is what is billed",
        async (_n, more) => {
          for (const typed of [
            { 0: null },
            { 0: { unitPrice: 6 } },
            { 2: { qty: 4 } },
          ] as Typed[]) {
            const s = await sell({ ...taxed, ...more });
            for (const step of [() => type(s, typed), () => note(s)]) {
              expect(await step()).toBe("saved");
              const now = await figures(s);
              expect(now.order).toBe(now.billed);
            }
          }
        },
        90_000,
      );

      it("7.60 off the order, taken off before its tax: the order is what is billed", async () => {
        const s = await sell({ ...taxed, discount: 7.6 });
        const at6 = () => type(s, { 0: { unitPrice: 6 } });
        const steps = [() => note(s), at6, () => note(s), () => type(s, { 1: { unitPrice: 4.5 } })];
        for (const step of steps) {
          expect(await step()).toBe("saved");
          const now = await figures(s);
          expect(now.order).toBe(now.billed);
        }
        const { tax } = await h.prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
        expect(Number(tax)).toBeCloseTo((88.5 - 7.6) * 0.0825, 1);
      }, 90_000);

      it("a tax-exempt customer: no tax before or after, not a cent", async () => {
        const s = await sell({ ...taxed, tax: 0 });
        const config = { get: async () => "8.25", getAll: async () => ({}) };
        h.orders.systemConfig = config;
        await h.prisma.customer.updateMany({
          where: { tenantId: s.tenantId },
          data: { isTaxExempt: true },
        });
        const steps = [() => type(s, { 0: { unitPrice: 6 } }), () => note(s)];
        for (const step of [...steps, () => type(s, { 0: null }), () => note(s)])
          expect(await step()).toBe("saved");
        expect(await figures(s)).toMatchObject({ order: 26, billed: 26 });
        expect(Number((await other(s)).taxAmount)).toBe(0);
      }, 90_000);

      it("two saves at once, one on each draft: the order is what is billed", async () => {
        const s = await sell(taxed);
        const both = [type(s, { 0: { unitPrice: 6 } }), type(s, { 1: { unitPrice: 4.15 } })];
        const answers = await Promise.all(both);
        expect(answers).toEqual(["saved", "saved"]);
        const now = await figures(s);
        expect(now.order).toBe(now.billed);
      }, 90_000);

      it("a real difference is never taken for rounding: 1.00 more tax typed on A stays apart", async () => {
        const s = await sell(taxed);
        expect(await type(s, { 0: { taxRate: 0.1025 } })).toBe("saved");
        expect(await figures(s)).toMatchObject({ order: 82.27, billed: 83.27 });
      }, 90_000);

      it.each(["SENT", "PAID"] as const)(
        "B and C already %s at 28.14, a driver takes A off: the invoice stays as the customer has it",
        async (status) => {
          const s = await sell({ ...taxed, pending: true, sent: 1 });
          const { tenantId, orderId } = s;
          const invoiceId = s.invoices[1];
          if (status === "PAID") {
            const paid = { tenantId, invoiceId, amount: 28.14, method: "CASH", status } as const;
            await h.prisma.invoicePayment.create({ data: paid });
            await h.prisma.invoice.update({ where: { id: invoiceId }, data: { status } });
          }
          const driver = await onRun(s);
          const items = [{ id: s.rows[0].id, action: "CANCEL" }];
          const dto = { replaceAll: false, items, ackSentRevert: true } as any;
          const takeOff = () => h.orders.updateOrderItems(orderId, dto, driver as any);
          for (const step of [() => said(h.tenantCtx.run(tenantId, takeOff)), () => note(s)]) {
            expect(await step()).toBe("saved");
            const now = await other(s);
            const paid = now.payments.reduce((n, x) => n + Number(x.amount), 0);
            expect([now.status, Number(now.total), Number(now.taxAmount), paid]).toEqual([
              status,
              28.14,
              2.14,
              status === "PAID" ? 28.14 : 0,
            ]);
            expect((await figures(s)).order).toBe(28.14);
          }
        },
        90_000,
      );
    },
  );

  describe("switch on", () => {
    const raise: Typed = { 0: { qty: 12 } };
    const priceA: Typed = { 0: { unitPrice: 6 } };
    const priceB: Typed = { 1: { unitPrice: 5 } };
    const boxedRaise: Typed = { 0: { qty: 60, boxes: 5, pieces: 0 } };

    it.each<[string, Sale, Typed, number]>([
      ["T1 A to 12, one draft", {}, raise, 78],
      ["T2 A to 12, two drafts", { split: TWO }, raise, 78],
      ["T3 A at 6.00", {}, priceA, 78],
      ["T4 the short line B at 5.00", {}, priceB, 71],
      ["T5 D added, one draft", {}, { addD: true }, 77],
      ["T6 1.00 off the short line", {}, { 1: { discount: 1 } }, 67],
      ["T6 1.00 off A", {}, { 0: { discount: 1 } }, 67],
      ["T7 A at 6.00, the short line sent", { split: TWO, sent: 1 }, priceA, 78],
      ["T8 boxed, price of A", { lines: BOXED }, { 0: { unitPrice: 31 } }, 141.67],
      ["T8 boxed, price of the short line", { lines: BOXED }, { 1: { unitPrice: 11 } }, 138.83],
      ["T8 boxed, A raised", { lines: BOXED }, boxedRaise, 167.67],
      ["T9 a levy a piece, A at 6.00", { lines: LEVIED }, priceA, 101],
      ["T9 a levy a piece, A to 12", { lines: LEVIED }, raise, 105],
      ["T10 order discount 7.60", { discount: 7.6 }, priceA, 71.2],
      ["T10 fee 7.00", { fee: 7 }, priceA, 85],
      ["T10 20.00 paid", { paid: 20 }, priceA, 78],
      ["guard: A cut to 8", {}, { 0: { qty: 8 } }, 58],
      ["guard: C taken off", {}, { 2: null }, 62],
      ["guard: nothing typed", {}, {}, 68],
      ["guard: wholly billed, A to 12", { lines: WHOLE }, raise, 86],
      ["guard: wholly billed, A at 6.00", { lines: WHOLE }, priceA, 86],
      ["guard: wholly billed, B at 5.00", { lines: WHOLE }, priceB, 81],
      ["guard: wholly billed, D added", { lines: WHOLE }, { addD: true }, 85],
    ])(
      "%s: kept by two notes on the order",
      async (_n, sale, typed, right) => {
        const s = await sell(sale);
        expect(await type(s, typed)).toBe("saved");
        const typedAs = await state(s);
        expect([await note(s), await note(s)]).toEqual(["saved", "saved"]);
        const now = await state(s);
        const left = [...now.order.matchAll(/ of ([\d.]+)@/g)].map((m) => -Number(m[1]));
        expect({ typed: typedAs.billed, after: now.billed, stock: now.stock }).toEqual({
          typed: right,
          after: right,
          stock: left, // what left is what the order says
        });
      },
      90_000,
    );

    it("T11, T12 A at 6.00, then C to 4 on the order bills 84.00, then Update from order bills all of it", async () => {
      const s = await sell({});
      expect(await type(s, priceA)).toBe("saved");
      expect(await cTo4(s)).toBe("saved");
      expect((await figures(s)).billed).toBe(84);
      const all = await sell({});
      expect(await type(all, priceA)).toBe("saved");
      expect(await updateFromOrder(all)).toBe("saved");
      expect(await figures(all)).toMatchObject({ billed: 86, order: 86 });
    }, 90_000);

    it.each<[string, Sale]>([
      ["wholly billed", { lines: WHOLE }],
      ["B billed short", {}],
    ])(
      "S1 A to 12, then Update from order, twice (%s): the order, the invoice and the stock agree",
      async (_n, sale) => {
        const s = await sell(sale);
        expect(await type(s, raise)).toBe("saved");
        const right = { billed: 86, order: 86, stock: [-12, -5, -2] };
        for (let n = 0; n < 2; n++) {
          expect(await updateFromOrder(s)).toBe("saved");
          expect(await figures(s)).toEqual(right);
        }
        expect(await note(s)).toBe("saved");
        expect(await figures(s)).toEqual(right);
      },
      90_000,
    );
  });

  describe("a count raised on the invoice of a delivered order, then put back there", () => {
    const at = (qty: number): Typed => ({ 0: { qty } });
    it.each<[string, Sale, number]>([
      ["switch on, all on one draft", { lines: WHOLE }, 76],
      ["switch on, all on two drafts", { lines: WHOLE, split: SPLIT }, 76],
      ["switch on, B billed short", {}, 68],
      ["switch on, two drafts, B billed short", { split: TWO }, 68],
      ["switch on, a driver, all billed", { by: "driver", lines: WHOLE }, 76],
      ["switch on, a driver, B billed short", { by: "driver" }, 68],
      ["switch on, nothing recorded, all billed", { by: "nobody", lines: WHOLE }, 76],
      ["switch on, nothing recorded, B billed short", { by: "nobody" }, 68],
    ])(
      "%s: 12, 10, 12, 11, 10 all save, and the goods come back",
      async (_n, sale, billed) => {
        const s = await sell(sale);
        const now = async () => figures(s);
        const out = { billed, order: 76, stock: [-10, -5, -2] };
        for (const qty of [12, 10, 12, 11, 10]) {
          expect(await type(s, at(qty))).toBe("saved");
          const more = (qty - 10) * 5;
          expect(await now()).toEqual({
            billed: billed + more,
            order: 76 + more,
            stock: [-qty, -5, -2],
          });
        }
        expect(await note(s)).toBe("saved");
        expect(await now()).toEqual(out);
        if (!sale.split) {
          expect(await updateFromOrder(s)).toBe("saved");
          expect(await now()).toEqual({ ...out, billed: 76 });
        }
      },
      90_000,
    );

    it.each<[string, Sale]>([
      ["the office, one draft", { lines: WHOLE }],
      ["the office, two drafts", { lines: WHOLE, split: SPLIT }],
      ["a driver", { by: "driver", lines: WHOLE }],
      ["nothing recorded", { by: "nobody", lines: WHOLE }],
    ])(
      "switch off, %s: the order and the stock of A as before",
      async (_n, sale) => {
        const s = await sell({ ...sale, on: false });
        const stock: number[] = [];
        for (const qty of [12, 10, 12, 11, 10]) {
          expect(await type(s, at(qty))).toBe("saved");
          const now = await figures(s);
          const total = 76 + (qty - 10) * 5;
          expect([now.billed, now.order]).toEqual([total, total]);
          stock.push(now.stock[0]);
        }
        // the two raised goods don't come back; after a second raise the figure depends on W-3158, so it isn't pinned
        expect(stock.slice(0, 2)).toEqual([-12, -12]);
      },
      90_000,
    );

    it.each<Sale["by"]>([undefined, "driver", "nobody"])(
      "B billed short, 12, then Update from order: the bill and the stock agree, and put back too (recorded by: %s)",
      async (by) => {
        const s = await sell({ by });
        expect(await type(s, at(12))).toBe("saved");
        expect(await updateFromOrder(s)).toBe("saved");
        expect(await figures(s)).toEqual({ billed: 86, order: 86, stock: [-12, -5, -2] });
        expect(await type(s, at(10))).toBe("saved");
        expect(await figures(s)).toEqual({ billed: 76, order: 76, stock: [-10, -5, -2] });
      },
    );

    it("raised on the order page with nothing recorded, B billed short: put back there, twice", async () => {
      const s = await sell({ by: "nobody" });
      for (const qty of [12, 10, 12, 10]) {
        const items = [{ id: s.rows[0].id, qty, correctDelivered: true }];
        expect(await save(s, { items })).toBe("saved");
        const more = (qty - 10) * 5;
        expect(await figures(s)).toEqual({
          billed: 68 + more,
          order: 76 + more,
          stock: [-qty, -5, -2],
        });
      }
    });

    it.each([false, true])("A back to 10 on the order page (switch on: %s): saved", async (on) => {
      const s = await sell({ on, lines: WHOLE });
      expect(await type(s, at(12))).toBe("saved");
      const back = { id: s.rows[0].id, qty: 10, ...(on ? { correctDelivered: true } : {}) }; // as the page sends it
      expect(await save(s, { items: [back] })).toBe("saved");
      expect(await figures(s)).toEqual({ billed: 76, order: 76, stock: [-10, -5, -2] });
    });

    it("below what was delivered the invoice still refuses, and a return keeps its goods counted once", async () => {
      const s = await sell({ lines: WHOLE });
      expect(await type(s, at(12))).toBe("saved");
      expect(await type(s, at(9))).toBe("409 LINE_ALREADY_DELIVERED");
      const order = await h.prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
      const { tenantId, orderId } = s;
      const { customerId } = order;
      await h.prisma.return.create({
        data: { tenantId, orderId, customerId, reason: "EXCESS_ORDER", status: "RECEIVED" },
      });
      expect(await type(s, at(10))).toBe("saved");
      expect(await figures(s)).toEqual({ billed: 76, order: 76, stock: [-12, -5, -2] });
    });
  });

  describe("a delivered line corrected on the order, beside one a person billed short", () => {
    const LOCKED = "409 LINE_ALREADY_DELIVERED";
    const MARK = { correctDelivered: true };
    const toA = (s: Sold, entry: Row) => save(s, { items: [{ id: s.rows[0].id, ...entry }] });
    const CUT = [{ ...A, billed: 7 }, WHOLE[1], C];
    const three = (b: number) => [
      [10, 0, 0],
      [0, b, 0],
      [0, 0, 2],
    ];
    /** What is billed at A 8, 12 and 10. With 7.60 off, what isn't billed keeps the share it had after the note. */
    const chains: Array<[string, Sale, number[]]> = [
      ["B 3 of 5, one invoice", {}, [58, 78, 68]],
      ["B 3 of 5, two invoices", { split: TWO }, [58, 78, 68]],
      ["B 3 of 5, three invoices", { split: three(3) }, [58, 78, 68]],
      ["B 3 of 5, one invoice, 7.60 off", { discount: 7.6 }, [51.2, 70.63, 60.63]],
      ["B 3 of 5, two invoices, 7.60 off", { split: TWO, discount: 7.6 }, [51.2, 70.63, 60.63]],
      ["B 3 of 5, three, 7.60 off", { split: three(3), discount: 7.6 }, [51.2, 70.63, 60.63]],
      ["A 7 of 10, one invoice", { lines: CUT }, [61, 61, 61]],
      ["A cut to 7, two invoices", { lines: WHOLE, split: SPLIT }, [61, 61, 61]],
      ["A cut to 7, three invoices", { lines: WHOLE, split: three(5) }, [61, 61, 61]],
      ["A 7 of 10, one invoice, 7.60 off", { lines: CUT, discount: 7.6 }, [54.9, 54.9, 54.9]],
      [
        "A cut to 7, two, 7.60 off",
        { lines: WHOLE, split: SPLIT, discount: 7.6 },
        [53.4, 53.4, 53.4],
      ],
      [
        "A cut to 7, three, 7.60 off",
        { lines: WHOLE, split: three(5), discount: 7.6 },
        [53.4, 53.4, 53.4],
      ],
    ];
    describe.each(["a draft", "sent", "paid"])("the first invoice is %s", (first) => {
      it.each(chains)(
        "%s: a note, then A to 8, 12 and 10",
        async (_n, sale, billed) => {
          const s = await sell(sale);
          if (sale.lines === WHOLE) expect(await type(s, { 0: { qty: 7 } })).toBe("saved");
          if (first !== "a draft") expect(await send(s)).toBe("saved");
          const { total } = await h.prisma.invoice.findUniqueOrThrow({
            where: { id: s.invoices[0] },
          });
          const cash = { amount: Number(total), method: "CASH" } as any;
          if (first === "paid")
            await h.tenantCtx.run(s.tenantId, () =>
              h.invoicesService.recordPayment(s.invoices[0], cash, { by: TEST_RECORDER }),
            );
          expect(await note(s)).toBe("saved");
          for (const [n, qty] of [8, 12, 10].entries()) {
            expect([qty, await toA(s, { qty, ...MARK })]).toEqual([qty, "saved"]);
            const now = await state(s);
            const [a, b] = sale.lines ? [7, 5] : [qty, 3];
            const total = Math.round((qty * 5 + 26 - (sale.discount ?? 0)) * 100) / 100;
            expect(now).toMatchObject({
              billed: billed[n],
              order: `${total}: A ${a} of ${qty}@5, B ${b} of 5@4, C 2 of 2@3`,
              stock: [-qty, -5, -2],
            });
            const goods = now.invoices.map((i) => i.split(": ")[1]).join(", ");
            expect(goods).toBe(`A ${a}@5, B ${b}@4, C 2@3`);
          }
        },
        90_000,
      );
    });

    it.each<[string, Row, string, number, number]>([
      ["a price typed alone is kept", { unitPrice: 4.5 }, "71: A 10 of 10@4.5", 63, -10],
      ["kept by the customer, 8", { qty: 8, billOnly: true }, "66: A 8 of 8@5", 58, -10],
      ["taken off", { action: "CANCEL", deliveredTo: 0 }, "26: B 3 of 5@4", 18, 0],
    ])("%s, and two notes keep it", async (_n, entry, order, billed, stock) => {
      const s = await sell({});
      expect([await note(s), await toA(s, entry)]).toEqual(["saved", "saved"]);
      expect([await note(s), await note(s)]).toEqual(["saved", "saved"]);
      const now = await state(s);
      expect(now).toMatchObject({ billed, stock: [stock, -5, -2] });
      expect(now.order.startsWith(order)).toBe(true);
    });

    it.each(["DELIVERED", "CONFIRMED"] as const)(
      "%s: a count typed without the correction's mark saves as before",
      async (status) => {
        const s = await sell({});
        await h.prisma.order.update({ where: { id: s.orderId }, data: { status } });
        expect([await note(s), await toA(s, { qty: 12 })]).toEqual(["saved", "saved"]);
        expect(await figures(s)).toEqual({ billed: 78, order: 86, stock: [-12, -5, -2] });
        expect(await toA(s, { qty: 10 })).toBe("saved");
        expect(await figures(s)).toEqual({ billed: 68, order: 76, stock: [-10, -5, -2] });
      },
    );

    it.each([{}, MARK])("a change to the unit it is sold by saves as before (%j)", async (mark) => {
      const s = await sell({ lines: BOXED });
      const { tenantId, rows } = s;
      const unit = { label: "Case", factorToBase: 12, price: 30 };
      await h.prisma.productUnit.create({
        data: { tenantId, productId: rows[0].productId!, ...unit },
      });
      expect(await toA(s, { qty: 5, unitLabel: "Case", ...mark })).toBe("saved");
      expect(await figures(s)).toEqual({ billed: 167.67, order: 176, stock: [-60, -24, -2] });
    });

    it("a new count, marked or not, on the save that also takes a return: as before", async () => {
      const wired = h.orders.inlineReturns;
      h.orders.inlineReturns = {
        assertInlineReturnAllowed: async () => undefined,
        preflightCapture: async () => 1,
        reserveCreditNoteNumber: async () => "CM-1",
        captureAndIssueInTx: async () => ({ minted: null }),
        lockCustomerInTx: async () => undefined,
      };
      try {
        for (const mark of [{}, MARK]) {
          const s = await sell({});
          const items = [{ id: s.rows[0].id, qty: 12, ...mark }];
          expect(await save(s, { items, inlineReturn: { items: [] } })).toBe("saved");
          expect(await figures(s)).toEqual({ billed: 78, order: 86, stock: [-12, -5, -2] });
        }
      } finally {
        h.orders.inlineReturns = wired;
      }
    });

    it.each<[string, Sale, string]>([
      ["a driver delivered it", { by: "driver" }, LOCKED],
      [
        "it was split by hand over two invoices",
        {
          split: [
            [6, 3, 0],
            [4, 0, 2],
          ],
        },
        "409 ORDER_INVOICES_NEED_REVIEW",
      ],
      ["the switch is off", { on: false }, LOCKED],
    ])("still refused: %s", async (_n, sale, answer) => {
      const s = await sell(sale);
      const before = await state(s);
      expect(await toA(s, { qty: 8, ...MARK })).toBe(answer);
      expect(await state(s)).toEqual(before);
    });
  });

  /** Send takes a count a person left short; the order keeps "7 of 10". What nobody chose is still refused. */
  describe("W-2904: an invoice goes out with a count a person left short", () => {
    const REVIEW = "409 ORDER_INVOICES_NEED_REVIEW";
    const FAILED = "409 ORDER_INVOICE_SETTLE_FAILED";
    const WHOLE_TWO: Sale = { lines: WHOLE, split: SPLIT };
    const MOVED = [-10, -5, -2];
    const cut = (s: Sold) => type(s, { 0: { qty: 7 } });
    const fee = (s: Sold) => save(s, { shippingFee: 5 });
    const as = <T>(s: Sold, go: () => Promise<T>) => h.tenantCtx.run(s.tenantId, go);
    const sendNth = (s: Sold, n: number) =>
      said(as(s, () => h.invoicesService.send(s.invoices[n], {} as any)));
    const deliver = (s: Sold) =>
      said(as(s, () => h.orders.changeStatus(s.orderId, { status: "DELIVERED" }, s.actor)));
    const billMore = async (s: Sold, line: number, qty: number) => {
      const items = [{ orderItemId: s.rows[line].id, qty }];
      const made: any = await as(s, () =>
        h.invoicesService.createPartialFromOrder(s.orderId, { items } as any),
      );
      s.invoices.push((made.invoice ?? made).id);
    };
    const flagged = async (s: Sold) => {
      const order: any = { id: s.orderId, tenantId: s.tenantId, status: "DELIVERED" };
      await as(s, () =>
        attachInvoicesNeedReview(h.prisma.forTenant() as any, order, { role: "TENANT_ADMIN" }),
      );
      return !!order.invoicesNeedReview?.flagged;
    };
    /** `go` while these methods of the invoice service fail. */
    const failing = async (
      go: () => Promise<string>,
      how: Record<string, (...a: any[]) => any>,
    ) => {
      const spies = Object.entries(how).map(([name, fn]) =>
        jest.spyOn(h.invoicesService as any, name).mockImplementation(fn),
      );
      try {
        return await go();
      } finally {
        spies.forEach((x) => x.mockRestore());
      }
    };
    const dies = () => Promise.reject(new Error("planted"));

    const cutTo7 = "A 7 of 10@5, B 5 of 5@4, C 2 of 2@3";
    const bc = "26: B 5@4, C 2@3";
    const less: Sale = { ...WHOLE_TWO, discount: 7.6 };
    const shortB = "76: A 10 of 10@5, B 3 of 5@4, C 2 of 2@3";
    const one = ["68: A 10@5, B 3@4, C 2@3"];
    const both = ["50: A 10@5", "18: B 3@4, C 2@3"];
    const driver: Sale = { by: "driver" };
    type Step = (s: Sold) => Promise<string>;
    it.each<[string, Sale, Step[], number, string[], string]>([
      ["A cut to 7", WHOLE_TWO, [cut], 0, ["35: A 7@5", bc], `76: ${cutTo7}`],
      ["A cut to 7, a note", WHOLE_TWO, [cut, note], 0, ["35: A 7@5", bc], `76: ${cutTo7}`],
      ["A cut to 7, a fee", WHOLE_TWO, [cut, fee], 0, ["40: A 7@5", bc], `81: ${cutTo7}`],
      [
        "A cut to 7, 7.60 off, a note",
        less,
        [cut, note],
        0,
        ["30: A 7@5", "23.4: B 5@4, C 2@3"],
        `68.4: ${cutTo7}`,
      ],
      ["B 3 of 5, one draft, office", {}, [note], 0, one, shortB],
      ["B 3 of 5, one draft, driver", driver, [note], 0, one, shortB],
      ["B 3 of 5, the first of two, office", { split: TWO }, [note], 0, both, shortB],
      ["B 3 of 5, the second of two, office", { split: TWO }, [note], 1, both, shortB],
      ["B 3 of 5, the first of two, driver", { ...driver, split: TWO }, [note], 0, both, shortB],
      ["B 3 of 5, the second of two, driver", { ...driver, split: TWO }, [note], 1, both, shortB],
    ])("%s: sent as typed, the order keeps its flag", async (_, sale, steps, n, bills, order) => {
      const s = await sell(sale);
      for (const step of steps) expect(await step(s)).toBe("saved");
      expect(await sendNth(s, n)).toBe("saved");
      const now = await state(s);
      expect([now.invoices, now.order, now.stock]).toEqual([bills, order, MOVED]);
      const sent = await h.prisma.invoice.findMany({
        where: { orderId: s.orderId, status: "SENT" },
        select: { id: true },
      });
      expect(sent).toEqual([{ id: s.invoices[n] }]);
      expect(await flagged(s)).toBe(true);
    });

    it("sent and paid at 35.00, a note leaves it paid; the 3 missing are billed as 15.00", async () => {
      const s = await sell(WHOLE_TWO);
      expect([await cut(s), await note(s), await send(s)]).toEqual(["saved", "saved", "saved"]);
      const [id] = s.invoices;
      const cash = { amount: 35, method: "CASH" } as any;
      await as(s, () => h.invoicesService.recordPayment(id, cash, { by: TEST_RECORDER }));
      expect(await note(s)).toBe("saved");
      const paid = await h.prisma.invoice.findUniqueOrThrow({
        where: { id },
        include: { payments: true },
      });
      const received = paid.payments.reduce((n, p) => n + Number(p.amount), 0);
      expect([Number(paid.total), received, paid.status]).toEqual([35, 35, "PAID"]);
      await billMore(s, 0, 3);
      const now = await state(s);
      expect([now.invoices, now.stock]).toEqual([["35: A 7@5", bc, "15: A 3@5"], MOVED]);
      expect(await flagged(s)).toBe(false);
    });

    describe("a bill the delivery left short is refused", () => {
      /** Writes on the draft inside the bill's own transaction, then fails: that write rolls back. */
      const halfWay = async (orderId: string, { tx }: any) => {
        await tx.invoice.updateMany({ where: { orderId }, data: { notes: "half written" } });
        throw new Error("planted");
      };
      it.each<[string, number[][] | undefined, number, Record<string, any>, string]>([
        ["rolled back", undefined, 0, { reconcileOrderDraftInvoiceLocked: halfWay }, FAILED],
        ["failed, two drafts", TWO, 1, { createInvoiceFromOrderWithTenant: dies }, FAILED],
        // nothing after the status write runs
        ["never ran", undefined, 0, { findOpenOrderDraft: dies }, "planted"],
        ["never ran, two drafts", TWO, 1, { findOpenOrderDraft: dies }, "planted"],
      ])("%s", async (_, split, n, how, answer) => {
        const s = await sell({ pending: true, split });
        const go = () => failing(() => deliver(s).catch((e) => e.message), how);
        expect(await go()).toBe(answer);
        expect(
          await h.prisma.invoice.count({ where: { orderId: s.orderId, notes: "half written" } }),
        ).toBe(0);
        expect((await state(s)).billed).toBe(68);
        expect(await sendNth(s, n)).toBe(REVIEW);
        // the next save bills what the delivery could not, and it goes out in full
        expect(await note(s)).toBe("saved");
        expect((await state(s)).billed).toBe(76);
        expect(await sendNth(s, n)).toBe("saved");
      });

      it("failed, and failed again on the retry", async () => {
        const s = await sell({ pending: true });
        const how = { reconcileOrderDraftInvoiceLocked: dies };
        expect(await failing(() => deliver(s), how)).toBe(FAILED);
        const again = () =>
          as(s, () => settleOrderInvoice(h.orders, s.orderId, new Logger("w2904"), "delivered"));
        expect(await failing(async () => ((await again()) ? "failed" : "billed"), how)).toBe(
          "failed",
        );
        expect(await send(s)).toBe(REVIEW);
      });

      it.each([
        ["one draft", undefined],
        ["two drafts", TWO],
      ])("failed as the counter handed it over, %s; the retry asks too", async (_, split) => {
        const s = await sell({ pending: true, split });
        await h.prisma.order.update({
          where: { id: s.orderId },
          data: { status: "OUT_FOR_DELIVERY", fulfillPath: "PICKUP" },
        });
        const all = { get: async () => ({ methods: ["ROUTE", "SHIP", "PICKUP"], counter: "off" }) };
        const counter = new PickupCompleteService(
          h.orders,
          h.invoicesService,
          h.prisma,
          all as never,
        );
        const dto = { payment: { method: "ON_ACCOUNT" } } as any;
        const handOver = () => said(as(s, () => counter.complete(s.orderId, dto, s.actor, "k")));
        const how = {
          reconcileOrderDraftInvoiceLocked: dies,
          createInvoiceFromOrderWithTenant: dies,
        };
        expect(await failing(handOver, how)).toBe(REVIEW);
        expect(await handOver()).toBe(REVIEW);
        const drafts = { orderId: s.orderId, status: "DRAFT" as const };
        expect(await h.prisma.invoice.count({ where: drafts })).toBe(s.invoices.length);
      });

      const fails = (s: Sold) =>
        failing(() => deliver(s), { reconcileOrderDraftInvoiceLocked: dies });
      it.each<[string, Step[]]>([
        ["the delivery billed it", [deliver]],
        ["the delivery failed, the next save billed it", [fails, note]],
        ["the delivery failed, Update from order billed it", [fails, updateFromOrder]],
      ])("%s: a person cuts B back to the same 3, it stays and goes out", async (_, steps) => {
        const s = await sell({ pending: true });
        for (const step of steps) expect(await step(s)).toBe(step === fails ? FAILED : "saved");
        expect((await state(s)).billed).toBe(76);
        expect([await type(s, { 1: { qty: 3 } }), await note(s)]).toEqual(["saved", "saved"]);
        expect((await state(s)).invoices).toEqual(one);
        expect(await send(s)).toBe("saved");
        expect((await state(s)).invoices).toEqual(one);
      });

      const restByHand = async (s: Sold) => {
        await billMore(s, 1, 2);
        return "saved";
      };
      const thirdBill = async (s: Sold) => {
        const { id } = await h.prisma.invoice.findFirstOrThrow({
          where: { orderId: s.orderId, id: { notIn: s.invoices } },
        });
        s.invoices.push(id);
        return "saved";
      };
      const secondFromOrder = (s: Sold) => updateFromOrder({ ...s, invoices: [s.invoices[1]] });
      it.each<[string, Step[], number | null]>([
        ["the delivery billed the 2 on a third draft", [deliver, thirdBill], null],
        ["the delivery failed, a person billed the 2", [fails, restByHand], null],
        ["the delivery failed, Update from order billed them", [fails, secondFromOrder], 3],
        ["the delivery failed, the next save billed them", [fails, note], 3],
      ])("two drafts, %s: a person takes the 2 off again, they stay off", async (_, steps, to) => {
        const s = await sell({ pending: true, split: TWO });
        for (const step of steps) expect(await step(s)).toBe(step === fails ? FAILED : "saved");
        expect((await state(s)).billed).toBe(76);
        const off = to === null ? null : { qty: to };
        expect([await type(s, { 1: off }), await note(s)]).toEqual(["saved", "saved"]);
        const empty = to === null ? ["0: "] : [];
        expect((await state(s)).invoices).toEqual([...both, ...empty]);
        expect(await sendNth(s, 1)).toBe("saved");
        const said = await h.prisma.auditLog.findMany({
          where: { entityId: s.orderId, action: "order.invoice-owed" },
        });
        const order = said.map((r) => (r.meta as any).n);
        expect(new Set(order).size).toBe(order.length); // the newest record is the one that counts
      });

      it.each<[string, Step[], string]>([
        ["", [], "76: A 10@5, B 5@4, C 2@3"],
        ["A cut to 7 before, ", [cut], "61: A 7@5, B 5@4, C 2@3"],
      ])("%sthe goods of a deleted draft; the next save bills them", async (_, steps, bill) => {
        const s = await sell(WHOLE_TWO);
        for (const step of steps) expect(await step(s)).toBe("saved");
        await as(s, () => h.invoicesService.deleteInvoice(s.invoices[1], s.actor));
        expect(await send(s)).toBe(REVIEW);
        expect(await note(s)).toBe("saved");
        expect((await state(s)).invoices).toEqual([bill]);
        expect(await send(s)).toBe("saved");
      });

      const pay = async (s: Sold, amount: number) => {
        const cash = { amount, method: "CASH" } as any;
        await as(s, () =>
          h.invoicesService.recordPayment(s.invoices[0], cash, { by: TEST_RECORDER }),
        );
      };
      const removeLast = (s: Sold) =>
        said(as(s, () => h.invoicesService.deleteInvoice(s.invoices.at(-1)!, s.actor)));
      const mixed = [
        [10, 3, 0],
        [0, 0, 2],
      ];
      describe.each([
        ["sent", false],
        ["paid", true],
      ])("the first invoice is %s", (_, paid) => {
        const how = { createInvoiceFromOrderWithTenant: dies };
        const noteAnswer = (s: Sold): Promise<any> =>
          as(s, () =>
            h.orders.updateOrderItems(
              s.orderId,
              { replaceAll: false, items: [], orderNotes: "call first" },
              s.actor,
            ),
          );
        const first = async (s: Sold) => {
          const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoices[0] } });
          return [Number(inv.total), inv.status];
        };
        it.each<[string, Sale, Step, string]>([
          ["the draft deleted", { ...WHOLE_TWO }, removeLast, "saved"],
          ["the bill failed", { pending: true, split: TWO }, fails, FAILED],
          ["the bill failed, no draft", { pending: true, split: [[10, 0, 0]] }, fails, FAILED],
        ])("%s, then a note: it stays at 50.00", async (_, sale, step, answer) => {
          const s = await sell({ ...sale, sent: 0 });
          if (paid) await pay(s, 50);
          expect(await failing(() => step(s), step === fails ? how : {})).toBe(answer);
          expect((await noteAnswer(s)).invoicesRestated ?? []).not.toContainEqual(
            expect.objectContaining({ invoiceId: s.invoices[0] }),
          );
          expect(await first(s)).toEqual([50, paid ? "PAID" : "SENT"]);
        });

        it("B short on it, the bill failed: a note bills the 2 on it, as on master, and says so", async () => {
          const s = await sell({ pending: true, split: mixed, sent: 0 });
          if (paid) await pay(s, 62);
          expect(await failing(() => fails(s), how)).toBe(FAILED);
          expect((await noteAnswer(s)).invoicesRestated).toEqual([
            expect.objectContaining({
              invoiceId: s.invoices[0],
              totalBefore: 62,
              totalAfter: 70,
            }),
          ]);
          expect(await first(s)).toEqual([70, paid ? "PARTIAL" : "SENT"]);
        });
      });

      it("a delivery that failed, and then its other draft deleted: all of it is still owed", async () => {
        const s = await sell({ pending: true, split: TWO });
        expect(await fails(s)).toBe(FAILED);
        await as(s, () => h.invoicesService.deleteInvoice(s.invoices[0], s.actor));
        expect(await sendNth(s, 1)).toBe(REVIEW);
        expect(await note(s)).toBe("saved");
        expect((await state(s)).billed).toBe(76);
      });

      it("the driver ends a stop with an order the office delivered: A cut to 7 stays and goes out", async () => {
        const s = await sell(WHOLE_TWO);
        expect(await cut(s)).toBe("saved");
        await as(s, () =>
          h.prisma.tenantTransaction((tx: any) =>
            h.invoicesService.reconcileDeliveredOrdersInTx(tx, [s.orderId], []),
          ),
        );
        expect([await note(s), await send(s)]).toEqual(["saved", "saved"]);
        expect((await state(s)).invoices).toEqual(["35: A 7@5", bc]);
      });

      it("a counter sale whose billing failed has no invoice to send short; the retry bills it all", async () => {
        const s = await sell({ pending: true });
        const { customerId } = await h.prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
        const items = s.rows.map((r) => ({ productId: r.productId!, qty: Number(r.qty) }));
        const sale = { customerId, items, deliveredNow: true, idempotencyKey: randomUUID() } as any;
        const ring = () => as(s, () => h.orders.createSale(sale, s.actor));
        const failed = () =>
          ring().then(
            () => "sold",
            () => "failed",
          );
        expect(await failing(failed, { createInvoiceFromOrder: dies })).toBe("failed");
        const made = { tenantId: s.tenantId, id: { not: s.orderId } };
        const order = await h.prisma.order.findFirstOrThrow({ where: made });
        const invoices = { where: { orderId: order.id } };
        expect([order.status, await h.prisma.invoice.count(invoices)]).toEqual(["DELIVERED", 0]);
        await ring();
        const [bill] = await h.prisma.invoice.findMany(invoices);
        expect([Number(bill.total), bill.status]).toEqual([76, "SENT"]);
      });

      it("a line a driver's stop left off both drafts; the next save bills it", async () => {
        const split = [
          [10, 0, 0],
          [0, 0, 2],
        ];
        const s = await sell({ pending: true, split });
        await as(s, () =>
          h.prisma.tenantTransaction(async (tx: any) => {
            for (const { id, qty } of s.rows)
              await tx.orderItem.update({
                where: { id },
                data: { deliveredQty: qty, status: "DELIVERED" },
              });
            await tx.order.update({ where: { id: s.orderId }, data: { status: "DELIVERED" } });
            await h.invoicesService.reconcileDeliveredOrdersInTx(tx, [s.orderId]);
          }),
        );
        expect((await state(s)).billed).toBe(56);
        expect(await send(s)).toBe(REVIEW);
        await billMore(s, 1, 5);
        expect(await send(s)).toBe("saved");
      });

      it("the goods of a voided invoice", async () => {
        const s = await sell(WHOLE_TWO);
        await as(s, () => h.invoicesService.voidInvoice(s.invoices[1], s.actor as any));
        expect(await send(s)).toBe(REVIEW);
      });
    });

    it.each([
      [
        "BROKEN_LINK",
        "invoiceItem",
        (id: string) => ({ where: { orderItemId: id } }),
        { orderItemId: null },
      ],
      ["COUNTER_DRIFT", "orderItem", (id: string) => ({ where: { id } }), { invoicedQty: 1 }],
      ["OVER_BILLED", "orderItem", (id: string) => ({ where: { id } }), { qty: 1 }],
    ])("beside a short count, %s is refused", async (_, table, where, data) => {
      const s = await sell();
      await (h.prisma as any)[table].updateMany({ ...where(s.rows[2].id), data });
      expect(await send(s)).toBe(REVIEW);
    });

    it.each<[string, Sale, Step[]]>([
      ["A cut to 7", WHOLE_TWO, [cut]],
      ["A cut to 7, a note", WHOLE_TWO, [cut, note]],
      ["B 3 of 5", {}, []],
    ])("switch off, %s: refused as before", async (_, sale, steps) => {
      const s = await sell({ ...sale, on: false });
      for (const step of steps) expect(await step(s)).toBe("saved");
      expect(await send(s)).toBe(REVIEW);
    });
  });

  describe("W-2783: a price cut and Update from order in one save, the other invoice sent and paid", () => {
    const TEN_EIGHT: Sale = {
      lines: [A, { qty: 10, billed: 8, price: 10 }],
      split: [
        [10, 0],
        [0, 8],
      ],
      sent: 0,
    };
    /** A at 3.00 and the draft updated: what the dry run says, then the save on those figures. */
    const cutAndUpdate = async (
      s: Sold,
      choice: "USE_ORDER" | "KEEP_INVOICE",
      prices: number[] = [3],
    ) => {
      const ask = (more: Row) =>
        h.tenantCtx.run(s.tenantId, () =>
          h.orders.updateOrderItems(
            s.orderId,
            {
              replaceAll: false,
              ackSentRevert: true,
              items: prices.map((unitPrice, i) => ({
                ...{ id: s.rows[i].id, unitPrice, overrideReason: "deal" },
              })),
              invoiceUpdate: {
                invoiceId: s.invoices.at(-1)!,
                choices: Object.fromEntries(
                  s.rows.slice(s.invoices.length - 1).map((r) => [`order:${r.id}`, choice]),
                ),
                ...more,
              },
            },
            s.actor,
          ),
        );
      const { invoicePreview: p, wouldRefuse } = await ask({ dryRun: true }).catch((e: any) =>
        e.result ? e.result : Promise.reject(e),
      );
      let left: string | undefined;
      const saved = await said(
        ask({
          expectedUpdatedAt: p.updatedAt,
          expectedNewTotal: p.newInvoiceTotal,
          expectedOrderTotal: p.orderTotalAfter,
        }).then((order: any) => (left = order.invoiceOutOfStep?.invoiceId)),
      );
      const named = left ? `, ${left === s.invoices[0] ? "INV-1" : "another"} left` : "";
      return [p.newInvoiceTotal, p.orderTotalAfter, wouldRefuse, saved + named];
    };
    /** The sent invoice's total, what is paid on it and its status; the customer's credit; the draft; the order. */
    const books = async (s: Sold) => {
      const [first, draft] = await Promise.all(
        s.invoices.map((id) =>
          h.prisma.invoice.findUniqueOrThrow({ where: { id }, include: { payments: true } }),
        ),
      );
      const credits = await h.prisma.advancePayment.findMany({ where: { tenantId: s.tenantId } });
      const order = await h.prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
      const sum = (rows: { amount: unknown }[]) => rows.reduce((n, r) => n + Number(r.amount), 0);
      return [
        `${Number(first.total)}, ${sum(first.payments)} paid, ${first.status}`,
        `credit ${sum(credits)}`,
        `draft ${Number(draft.total)}`,
        `order ${Number(order.total)}`,
      ];
    };

    const BOTH = ["KEEP_INVOICE", "USE_ORDER"] as const;
    const draftOf = { KEEP_INVOICE: 80, USE_ORDER: 100 };

    it.each(BOTH)(
      "50.00 paid, %s: 30.00 stays paid and 20.00 is credit; again and a note add none",
      async (choice) => {
        const s = await sell({ ...TEN_EIGHT, paid: 50 });
        const draft = draftOf[choice];
        const right = ["30, 30 paid, PAID", "credit 20", `draft ${draft}`, "order 130"];
        const steps = [cutAndUpdate, note, cutAndUpdate];
        const answers: unknown[] = [];
        for (const step of steps) answers.push(await step(s, choice), await books(s));
        const agreed = [draft, 130, null, "saved"];
        expect(answers).toEqual([agreed, right, "saved", right, agreed, right]);
      },
      120_000,
    );

    it.each(BOTH)("20.00 of the 50.00 paid, %s: no credit", async (choice) => {
      const s = await sell({ ...TEN_EIGHT, paid: 20 });
      const draft = draftOf[choice];
      expect(await cutAndUpdate(s, choice)).toEqual([draft, 130, null, "saved"]);
      const right = ["30, 20 paid, PARTIAL", "credit 0", `draft ${draft}`, "order 130"];
      expect(await books(s)).toEqual(right);
    });

    /** Money or a credit memo that can't move: that invoice stays as it is and the save says so. */
    const HOLDS: Record<string, (s: Sold) => Promise<unknown>> = {
      "a check not cleared": (s) =>
        h.prisma.invoicePayment.updateMany({
          where: { tenantId: s.tenantId },
          data: { method: "CHECK", status: "PENDING" },
        }),
      "cash on a driver's run": async ({ tenantId, slug, orderId }) => {
        const login = { email: `d-${slug}@example.invalid`, username: `d-${slug}` };
        const user = await h.prisma.user.create({ data: { ...login, role: "DRIVER", tenantId } });
        const driver = await h.prisma.driver.create({ data: { userId: user.id, tenantId } });
        const route = await h.prisma.route.create({ data: { name: slug, tenantId } });
        const run = await h.prisma.routeRun.create({
          data: {
            tenantId,
            routeId: route.id,
            driverId: driver.id,
            scheduledDate: new Date("2026-12-04"),
            status: "COMPLETED",
          },
        });
        await h.prisma.order.update({ where: { id: orderId }, data: { routeRunId: run.id } });
      },
      "a credit memo on the order": async ({ tenantId, slug, invoices: [id] }) => {
        const inv = await h.prisma.invoice.findUniqueOrThrow({
          where: { id },
          include: { items: true },
        });
        await h.prisma.creditNote.create({
          data: {
            tenantId,
            customerId: inv.customerId,
            invoiceId: id,
            creditNoteNumber: `CN-${slug}`,
            amount: 5,
            status: "ISSUED",
            items: { create: [{ tenantId, invoiceItemId: inv.items[0].id, qty: 1, amount: 5 }] },
          },
        });
      },
    };
    const FREED: Record<string, (s: Sold) => Promise<unknown>> = {
      "a check not cleared": ({ tenantId }) =>
        h.prisma.invoicePayment.updateMany({ where: { tenantId }, data: { status: "PAID" } }),
      "a credit memo on the order": ({ tenantId }) =>
        h.prisma.creditNote.updateMany({ where: { tenantId }, data: { status: "VOID" } }),
    };
    // Red without the cure: refused; on master 20.00 stays hidden, or the typed price is lost.
    it.each(
      Object.keys(HOLDS).flatMap((hold) =>
        BOTH.flatMap((choice) => [0, undefined].map((sent) => [hold, choice, sent] as const)),
      ),
    )(
      "%s, %s, INV-1 sent %s: saved, INV-1 stays 50.00 and is named; it follows once it can",
      async (hold, choice, sent) => {
        const s = await sell({ ...TEN_EIGHT, sent, paid: 50 });
        await HOLDS[hold](s);
        const [first] = await books(s);
        const rest = ["credit 0", `draft ${draftOf[choice]}`, "order 130"];
        expect(await cutAndUpdate(s, choice)).toEqual([
          ...[draftOf[choice], 130, null],
          "saved, INV-1 left",
        ]);
        expect(await books(s)).toEqual([first, ...rest]);
        expect(await note(s)).toBe("saved");
        expect(await books(s)).toEqual([first, ...rest]);
        if (!FREED[hold]) return;
        await FREED[hold](s);
        expect(await note(s)).toBe("saved");
        expect(await books(s)).toEqual([
          `30, 30 paid, ${sent === 0 ? "PAID" : "DRAFT"}`,
          "credit 20",
          `draft ${draftOf[choice]}`,
          "order 130",
        ]);
      },
      120_000,
    );

    const memoOn = async ({ tenantId, slug }: Sold, invoiceId: string, amount: number) => {
      const where = { id: invoiceId };
      const { customerId } = await h.prisma.invoice.findUniqueOrThrow({ where });
      const creditNoteNumber = `CD-${slug}`;
      await h.prisma.creditNote.create({
        data: { tenantId, customerId, invoiceId, creditNoteNumber, amount, status: "ISSUED" },
      });
    };

    it("INV-1 held, a credit memo on the chosen draft, which is kept: a line cut there is refused, as on master", async () => {
      const s = await sell({
        lines: [A, { qty: 10, billed: 8, price: 10 }, C],
        split: [
          [10, 0, 0],
          [0, 8, 2],
        ],
        ...{ sent: 0, paid: 50 },
      });
      await HOLDS["cash on a driver's run"](s);
      await memoOn(s, s.invoices[1], 60);
      const before = await books(s);
      const code = "ORDER_EDIT_BELOW_CREDIT";
      const answer = await cutAndUpdate(s, "KEEP_INVOICE", [3, 20, 1]);
      expect(answer).toEqual([86, 232, code, `409 ${code}`]);
      expect(await books(s)).toEqual(before);
    });

    it("one draft with a credit memo, delivered: A down and B up still save, as on master", async () => {
      const s = await sell({ lines: [A, { qty: 10, billed: 10, price: 10 }] });
      await memoOn(s, s.invoices[0], 5);
      expect(await cutAndUpdate(s, "USE_ORDER", [3, 20])).toEqual([230, 230, null, "saved"]);
    });

    it.each([
      ["KEEP_INVOICE", 80, 130],
      ["USE_ORDER", 100, 150], // the typed price is lost, as on master
    ] as const)("switch off, %s: as before", async (choice, draft, order) => {
      const s = await sell({ ...TEN_EIGHT, on: false, paid: 50 });
      expect(await cutAndUpdate(s, choice)).toEqual([draft, order, null, "saved"]);
      const same = ["50, 50 paid, SENT", "credit 0", `draft ${draft}`, `order ${order}`];
      expect(await books(s)).toEqual(same);
    });
  });
});
