/* eslint-disable @typescript-eslint/no-explicit-any -- a DB spec over the real services */
/**
 * W-3627 part 2 on a real Postgres: the discount of a saved order, by PATCH /orders/:id/items as the order page sends it.
 * 60.00 + 40.00 of goods, 8 % tax, discount before tax. Rows 14 to 16 are the other door, the invoice's own page.
 */
let mockPreTaxFrom: Date | null = new Date(0);
jest.mock("@routeflow/pricing", () => ({
  ...jest.requireActual("@routeflow/pricing"),
  get DISCOUNT_PRE_TAX_FROM() {
    return mockPreTaxFrom;
  },
}));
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
import {
  lineDiscountWorlds,
  type Line,
  type Opt,
  type State,
  type World,
} from "../../test/line-discount-worlds";
import { describeDb } from "../common/testing/db-spec";
import { UpdateFromOrderService } from "../invoices/update-from-order";
import { askEditTotal } from "./order-edit-total";
import { latestEditRevisionNumber } from "./order-revisions";

const T = 120_000;
const LINES: Line[] = [
  { qty: 10, price: 6, less: 0 },
  { qty: 5, price: 8, less: 0 },
];
const n = (v: unknown) => Number(v ?? 0);
type Edit = Record<string, unknown>;

describeDb("W-3627: the discount of a saved order, real Postgres", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, T);
  beforeEach(() => {
    mockPreTaxFrom = new Date(0);
  });
  afterAll(async () => all?.close(), T);

  const at = (state: State = "NO_BILL", o: Opt = {}) =>
    all.world(state, { lines: LINES, taxRate: "8", ...o });
  /** The body the order page's dialog sends. */
  const body = async (w: World, discountAmount: number, more: Edit = {}): Promise<any> => ({
    replaceAll: false,
    items: [],
    discountAmount,
    expectedRevisionNumber: await latestEditRevisionNumber(w.p, (await w.order()).id),
    ...more,
  });
  const send = async (w: World, dto: any, who: "TENANT_ADMIN" | "DRIVER" = "TENANT_ADMIN") => {
    const { id } = await w.order();
    return w.run(() => all.h.orders.updateOrderItems(id, dto, w.users[who]));
  };
  /** The dialog's "New total", then the save: the same figure, and the question wrote nothing. */
  const change = async (w: World, to: number) => {
    const was = await seen(w);
    const { id } = await w.order();
    const ask = await body(w, to, { ackSentRevert: true, expectedRevisionNumber: undefined });
    const { total } = await w.run(() =>
      askEditTotal(all.h.orders, id, ask, w.users.TENANT_ADMIN, null),
    );
    expect(await seen(w)).toEqual(was);
    const saved: any = await send(w, await body(w, to));
    expect([n((await w.order()).total), saved.invoiceOutOfStep]).toEqual([total, undefined]);
  };
  const live = (w: World) =>
    w.p.invoice.findMany({
      where: { tenantId: w.tenantId, status: { not: "VOID" } },
      orderBy: { createdAt: "asc" },
    });
  const bill = (i: any) => `${i.status} ${n(i.total)} (${n(i.discount)})`;
  /** The order's figures, its live invoices, its History rows and its stock rows. */
  const seen = async (w: World) => {
    const o = await w.order();
    const own = { tenantId: w.tenantId };
    const rows = await w.p.auditLog.findMany({
      where: { ...own, action: "order.discount_changed" },
      orderBy: { createdAt: "asc" },
    });
    return {
      order: [o.total, o.discountAmount, o.tax].map(n).join(" / "),
      status: o.status,
      invoices: (await live(w)).map(bill),
      history: rows.map((r: any) => `${r.meta.before} to ${r.meta.after}`),
      stock: await w.p.stockMovement.count({ where: own }),
    };
  };
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => "saved",
      (e: any) => `${e.status} ${e.response?.code}: ${e.response?.message}`,
    );
  const refused = async (w: World, dto: any, want: string | RegExp) => {
    const was = await seen(w);
    expect(await refusal(send(w, dto))).toMatch(want);
    expect(await seen(w)).toEqual(was);
  };
  const orderTo = (w: World, data: object) =>
    w.p.order.updateMany({ where: { tenantId: w.tenantId }, data });
  const deliver = async (w: World) => {
    await orderTo(w, { status: "DELIVERED", deliveredAt: new Date() });
    for (const l of (await w.order()).lineItems)
      await w.p.orderItem.update({
        where: { id: l.id },
        data: { status: "DELIVERED", deliveredQty: l.qty },
      });
  };
  const rest = async (w: World) => {
    const { id } = await w.order();
    return w.run(() => all.h.invoicesService.createInvoiceFromOrder(id));
  };
  /** "Update from order" on the oldest live invoice, the order's figures on every row. */
  const update = async (w: World) => {
    const { id } = await w.inv();
    const service = new UpdateFromOrderService(all.h.prisma, all.h.invoicesService);
    await w.run(async () => {
      const { rows } = await service.preview(id, {});
      const differs = rows.filter((r) => r.allowed.length);
      const choices = Object.fromEntries(differs.map((r) => [r.key, "USE_ORDER" as const]));
      const p = await service.preview(id, choices);
      const expected = {
        expectedNewTotal: p.newInvoiceTotal!,
        expectedOrderTotal: p.orderTotalAfter!,
      };
      await service.apply(id, { choices, expectedUpdatedAt: p.updatedAt, ...expected }, null);
    });
  };
  /** What the invoice's own read says of it, as the order page asks before it links there. */
  const opens = async (w: World) => {
    const { id } = await w.inv();
    const i: any = await w.run(() => all.h.invoicesService.findOne(id, w.users.TENANT_ADMIN));
    const sent = i.status !== "DRAFT";
    return [i.linesEditableBeforeDelivery, sent ? i.issuedEditOn && i.editAction : i.pendingMirror];
  };
  const invoiceTo = async (w: World, status: string) => {
    const i = await w.inv();
    await w.p.invoice.update({ where: { id: i.id }, data: { status, sentAt: new Date() } as any });
    if (status === "PAID") await w.pay(n(i.total));
  };

  it(
    "rows 1 and 2: 0 to 10.00 and back to 0",
    async () => {
      const w = await at();
      expect((await seen(w)).order).toBe("108 / 0 / 8");
      await change(w, 10);
      expect(await seen(w)).toMatchObject({ order: "97.2 / 10 / 7.2", history: ["0 to 10"] });
      await change(w, 0);
      expect(await seen(w)).toMatchObject({
        order: "108 / 0 / 8",
        history: ["0 to 10", "10 to 0"],
      });
    },
    T,
  );

  it(
    "row 1, discount after tax: the tax stays 8.00",
    async () => {
      mockPreTaxFrom = null;
      const w = await at();
      await change(w, 10);
      expect((await seen(w)).order).toBe("98 / 10 / 8");
    },
    T,
  );

  it(
    "row 3: a confirmed order stays confirmed; stock, lines, notes and shipping stay",
    async () => {
      const w = await at();
      await orderTo(w, { shippingFee: 5, total: 113, notes: "back door" });
      const [was, { stock }] = [await w.order(), await seen(w)];
      await change(w, 10);
      const now = await w.order();
      expect(await seen(w)).toMatchObject({
        order: "102.2 / 10 / 7.2",
        status: "CONFIRMED",
        stock,
      });
      expect([now.notes, n(now.shippingFee), now.lineItems]).toEqual([
        "back door",
        5,
        was.lineItems,
      ]);
    },
    T,
  );

  it.each(["DRAFT", "PENDING", "OUT_FOR_DELIVERY", "DELIVERED"])(
    "%s without an invoice: 97.20, and the status stays",
    async (status) => {
      const w = await at();
      await (status === "DELIVERED" ? deliver(w) : orderTo(w, { status }));
      await change(w, 10);
      expect(await seen(w)).toMatchObject({ order: "97.2 / 10 / 7.2", status, invoices: [] });
    },
    T,
  );

  it(
    "all its invoices void: the order takes it",
    async () => {
      const w = await at();
      await rest(w);
      await w.voidAt(0);
      await change(w, 10);
      expect(await seen(w)).toMatchObject({ order: "97.2 / 10 / 7.2", invoices: [] });
    },
    T,
  );

  const WHOLE = { 0: "DRAFT 108 (0)", 10: "DRAFT 97.2 (10)" };
  const PART = { 0: "DRAFT 64.8 (0)", 10: "DRAFT 58.32 (6)" };
  const REST = { 0: "DRAFT 43.2 (0)", 10: "DRAFT 38.88 (4)" };
  it.each([
    [0, 10],
    [10, 0],
  ] as const)(
    "void, the discount from %d to %d, then unvoid: the invoice takes its share of today's discount",
    async (from, to) => {
      const unvoid = async (w: World) => {
        const { id } = await w.inv();
        await w.voidAt(0);
        await change(w, to);
        await w.run(() =>
          all.h.invoicesService.unvoidInvoice(id, w.users.TENANT_ADMIN, { reason: "test" }),
        );
        return (await seen(w)).invoices;
      };
      const got: string[][] = [];
      const whole = await at("NO_BILL", { off: from });
      await rest(whole);
      got.push(await unvoid(whole));
      await update(whole);
      got.push((await seen(whole)).invoices);
      for (const next of [update, rest]) {
        const part = await at("NO_BILL", { off: from });
        await part.part(10);
        got.push(await unvoid(part));
        await next(part);
        got.push((await seen(part)).invoices);
      }
      const now = [PART[to]];
      expect(got).toEqual([[WHOLE[to]], [WHOLE[to]], now, [WHOLE[to]], now, [PART[to], REST[to]]]);
    },
    T,
  );

  it(
    "the stored discount sent again changes nothing: no History row, no order edit",
    async () => {
      const w = await at("NO_BILL", { off: 10 });
      const { id } = await w.order();
      const [was, edit] = [await w.order(), await latestEditRevisionNumber(w.p, id)];
      await send(w, await body(w, 10));
      expect(await w.order()).toEqual(was);
      expect([await latestEditRevisionNumber(w.p, id), (await seen(w)).history]).toEqual([
        edit,
        [],
      ]);
    },
    T,
  );

  it(
    "staff who may not change a line's price or discount here may not change the order's",
    async () => {
      const w = await at();
      const admin = w.users.TENANT_ADMIN;
      const data = { tenantId: w.tenantId, role: "OPERATOR", username: `op-${w.tenantId}` };
      const own = {
        email: `op-${w.tenantId}@example.invalid`,
        deniedPermissionGroups: ["PRICING"],
      };
      const { id: sub } = await w.p.user.create({ data: { ...data, ...own } as any });
      const operator = { ...admin, sub, role: "OPERATOR" as const };
      const dto = await body(w, 10);
      const { id } = await w.order();
      const save = () => all.h.orders.updateOrderItems(id, dto, operator);
      expect(await refusal(w.run(save))).toMatch(/^403 /);
      expect(await seen(w)).toMatchObject({ order: "108 / 0 / 8", history: [] });
      await w.p.user.update({ where: { id: sub }, data: { deniedPermissionGroups: [] } });
      await w.run(save);
      expect((await seen(w)).order).toBe("97.2 / 10 / 7.2");
    },
    T,
  );

  it(
    "row 4: more than the goods is refused",
    async () => {
      const w = await at();
      const said = /^400 MONEY_INVARIANT: discount \(120\) cannot exceed subtotal \(100\)\.$/;
      await refused(w, await body(w, 120), said);
    },
    T,
  );

  it(
    "row 5: a line keeps its own discount, gives way to the order's, and has it back",
    async () => {
      const one = await at("NO_BILL", { lines: [{ qty: 10, price: 10, less: 5 }] });
      await change(one, 10);
      expect((await seen(one)).order).toBe("91.8 / 10 / 6.8");
      expect(n((await one.order()).lineItems[0].lineDiscount)).toBe(5);

      const two = await at("NO_BILL", { lines: [{ qty: 1, price: 12, less: 5 }] });
      await orderTo(two, { notes: "back door" });
      await change(two, 10);
      expect(await seen(two)).toMatchObject({ order: "0 / 10 / 0", status: "CONFIRMED" });
      await change(two, 0);
      expect(await seen(two)).toMatchObject({ order: "7.56 / 0 / 0.56", status: "CONFIRMED" });
      expect((await two.order()).notes).toBe("back door");
      expect(n((await two.order()).lineItems[0].lineDiscount)).toBe(5);
      await refused(two, await body(two, 12.01), /cannot exceed subtotal \(12\)/);
    },
    T,
  );

  it(
    "row 6: the same save twice: 409, and 97.20 stands",
    async () => {
      const w = await at();
      const dto = await body(w, 10);
      await send(w, { ...dto });
      await refused(w, { ...dto }, /^409 ORDER_REVISION_STALE/);
      expect((await seen(w)).order).toBe("97.2 / 10 / 7.2");
    },
    T,
  );

  it(
    "row 7: two people at once: one is saved, the other gets 409",
    async () => {
      const w = await at();
      const dtos = [await body(w, 10), await body(w, 12)];
      const said = await Promise.all(dtos.map((d) => refusal(send(w, d))));
      expect(said.map((s) => s.slice(0, 5)).sort()).toEqual(["409 O", "saved"]);
      expect((await seen(w)).history).toHaveLength(1);
    },
    T,
  );

  it(
    "row 8: delivered and billed afterwards: one invoice, 97.20 with 10.00 off",
    async () => {
      const w = await at();
      await change(w, 10);
      await deliver(w);
      await rest(w);
      expect(await seen(w)).toMatchObject({
        order: "97.2 / 10 / 7.2",
        invoices: ["DRAFT 97.2 (10)"],
      });
    },
    T,
  );

  // Rows 9 to 11 wait for block C (the next invoice's share); until then a part-billed order is refused, nothing written.
  it.each(["DRAFT", "SENT", "PAID"])(
    "billed in part (%s): refused, INV-1 and the next invoice as before",
    async (status) => {
      const w = await at("NO_BILL", { off: 10 });
      await w.part(10);
      await invoiceTo(w, status);
      const was = await w.inv();
      const said = `409 ORDER_DISCOUNT_REFUSED: This order is billed on ${was.invoiceNumber}, so its discount can't change here.`;
      await refused(w, await body(w, 15), said);
      expect(await w.inv()).toEqual(was);
      await rest(w);
      expect((await seen(w)).invoices).toEqual([`${status} 58.32 (6)`, "DRAFT 38.88 (4)"]);
    },
    T,
  );

  it.each(["DRAFT", "SENT", "PAID"])(
    "row 12: an invoice (%s) bills the whole order: 409 that names it",
    async (status) => {
      const w = await at();
      const opened = await body(w, 10); // the dialog was open before the invoice was made
      await rest(w);
      await invoiceTo(w, status);
      const was = await w.inv();
      const said = `409 ORDER_DISCOUNT_REFUSED: This order is billed on ${was.invoiceNumber}, so its discount can't change here.`;
      await refused(w, opened, said);
      expect(await w.inv()).toEqual(was);
    },
    T,
  );

  it(
    "row 13: a driver's discount is ignored, a customer's save with one is refused as before",
    async () => {
      const w = await at();
      await w.onRun();
      await send(w, await body(w, 10), "DRIVER");
      const o = await w.order();
      const items = o.lineItems.map((l: any) => ({
        orderItemId: l.id,
        productId: l.productId,
        qty: n(l.qty),
      }));
      const dto = { items, namesLines: true, discountAmount: 10 };
      const buyer = { buyerLineIds: true };
      const save = () => all.h.orders.updateOrderItems(o.id, dto, w.users.CUSTOMER, buyer);
      expect(await refusal(w.run(save))).toMatch(/^400 BUYER_EDIT_INPUT_NOT_ALLOWED/);
      expect(await seen(w)).toMatchObject({ order: "108 / 0 / 8", history: [] });
    },
    T,
  );

  it.each<[string, Edit]>([
    ["shipping", { shippingFee: 5 }],
    ["notes", { orderNotes: "back door" }],
    ["credits", { appliedCreditNotes: [] }],
  ])(
    "a discount sent together with %s: refused, nothing written",
    async (_what, more) => {
      const w = await at();
      await refused(
        w,
        await body(w, 10, more),
        /^400 ORDER_DISCOUNT_REFUSED: Save the discount on/,
      );
    },
    T,
  );

  const credit = async (w: World) => {
    const rows = await w.p.advancePayment.findMany({ where: { tenantId: w.tenantId } });
    return roundMoney(rows.reduce((s: number, r: any) => s + n(r.amount), 0));
  };
  it(
    "row 14: 10.00 typed on the paid invoice: 97.20 and 10.80 credit; part paid 50.00: 47.20 left",
    async () => {
      const w = await at("SENT", { paid: [108] });
      await w.p.invoice.update({ where: { id: (await w.inv()).id }, data: { status: "PAID" } });
      await w.save({}, { discount: 10 });
      const want = { order: "97.2 / 10 / 7.2" };
      expect(await seen(w)).toMatchObject({ ...want, invoices: ["PAID 97.2 (10)"] });
      expect(await credit(w)).toBe(10.8);

      const part = await at("SENT", { paid: [50] });
      await part.save({}, { discount: 10 });
      const { total, paid } = await part.show();
      expect(await seen(part)).toMatchObject(want);
      expect([roundMoney(total - paid), await credit(part)]).toEqual([47.2, 0]);
    },
    T,
  );

  it(
    "row 15: two invoices of one group, 6.00 typed on the first",
    async () => {
      const w = await at("SENT");
      await w.split(0.08);
      expect((await live(w)).map((i: any) => n(i.total))).toEqual([64.8, 43.2]);
      await w.save({}, { discount: 6 });
      expect((await live(w)).map((i: any) => n(i.total))).toEqual([58.32, 43.2]);
      expect((await seen(w)).order).toBe("101.52 / 6 / 7.52");
    },
    T,
  );

  it(
    "the draft of an order not delivered yet: its page opens it, 10.00 typed on it: both 97.20",
    async () => {
      const w = await at("UNDELIVERED");
      expect(await opens(w)).toEqual([true, true]);
      await w.save({}, { discount: 10 });
      expect(await seen(w)).toMatchObject({
        order: "97.2 / 10 / 7.2",
        invoices: ["DRAFT 97.2 (10)"],
      });
    },
    T,
  );

  it(
    "the sent invoice of an order not delivered yet, 10.00 typed on it: both 97.20",
    async () => {
      const w = await at("UNDELIVERED");
      await invoiceTo(w, "SENT");
      expect(await opens(w)).toEqual([undefined, "EDIT"]);
      await w.save({}, { discount: 10 });
      const want = { order: "97.2 / 10 / 7.2", invoices: ["SENT 97.2 (10)"] };
      expect(await seen(w)).toMatchObject(want);
    },
    T,
  );

  it(
    "row 16: a delivered order's draft, 10.00 typed on it: both 97.20, but the order's own discount stays 0, so the order page links to no draft",
    async () => {
      const w = await at("SENT");
      await w.p.invoice.update({ where: { id: (await w.inv()).id }, data: { status: "DRAFT" } });
      expect(await opens(w)).toEqual([false, false]);
      await w.save({}, { discount: 10 });
      expect(await seen(w)).toMatchObject({
        order: "97.2 / 0 / 7.2",
        invoices: ["DRAFT 97.2 (10)"],
      });
    },
    T,
  );
});
