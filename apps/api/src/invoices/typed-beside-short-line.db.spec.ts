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

import { randomUUID } from "crypto";
import type { OrderItem } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { OFFICE_MARKED_NOTE } from "../orders/office-evidence-completion";
import { latestEditRevisionNumber } from "../orders/order-revisions";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "./correction/testing/invoice-led-db-harness";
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

  // W-3086, amendment 3: the drafts share the order's tax, and an edit on one of them leaves the others as they are
  describe.each([true, false])(
    "two invoices, nothing short, taxed at 8.25 % (switch on: %s)",
    (on) => {
      const taxed: Sale = { lines: WHOLE, split: SPLIT, tax: 0.0825, on };
      const other = (s: Sold) =>
        h.prisma.invoice.findUniqueOrThrow({
          where: { id: s.invoices[1] },
          include: { payments: true },
        });

      it("R-4815: eight prices typed in turn all save, and B's draft keeps its own tax", async () => {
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
          seen.push([line, unitPrice, Number((await other(s)).total), answer]);
        }
        expect(seen).toEqual(steps.map((step) => [...step, "saved"]));
      }, 90_000);

      it("the known cent: A off on its own draft leaves the other at 28.14 for 28.15, until the order's next save", async () => {
        const s = await sell(taxed);
        const { updatedAt } = await other(s);
        expect(await type(s, { 0: null })).toBe("saved");
        expect(await figures(s)).toMatchObject({ order: 28.15, billed: 28.14 });
        expect((await other(s)).updatedAt).toEqual(updatedAt);
        expect(await note(s)).toBe("saved");
        expect(await figures(s)).toMatchObject({ order: 28.15, billed: 28.15 });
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
            expect((await figures(s)).order).toBe(28.15);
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
});
