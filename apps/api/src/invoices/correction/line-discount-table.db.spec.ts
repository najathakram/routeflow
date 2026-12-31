/** W-3647: every unit, discount and split over bills: what a line gives is one figure, and its bills add up to it. */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { computeLineSubtotal, roundMoney } from "@routeflow/pricing";
import { describeDb } from "../../common/testing/db-spec";
import { latestEditRevisionNumber } from "../../orders/order-revisions";
import { A, B, lineDiscountWorlds, type Line } from "../../../test/line-discount-worlds";

/** Ten of each unit at 20.00; `size` pieces are one unit on the line's quantity. */
const packed = { boxes: 10, pieces: 0, unitsPerBox: 12 };
type Unit = { size: number; line?: Record<string, unknown>; pack?: number; unit?: string };
const UNITS: Record<string, Unit> = {
  piece: { size: 1 },
  box: { size: 12, line: packed, pack: 12 },
  Case: { size: 12, line: { ...packed, unitLabel: "Case" }, pack: 12, unit: "Case" },
  "pack of 2": { size: 1, pack: 2 },
  "pack of 5": { size: 1, pack: 5 },
};
const SPLITS = [[10], [1, 9], [9, 1], [6, 4], [3, 3, 4]];
type How = "held" | "typed" | "changed";
const LESS = [0, 1, 110, 200];
const DOORS = [
  { led: false, old: false },
  { led: false, old: true },
  { led: true, old: false },
  { led: true, old: true },
];
const own = (r: any) =>
  computeLineSubtotal({
    qty: Number(r.qty),
    boxes: r.boxes,
    pieces: r.pieces,
    unitsPerBox: r.unitsPerBox,
    unitPrice: Number(r.unitPrice),
  });
const cents = (n: number) => roundMoney(n).toFixed(2);

describeDb("W-3647: a line's discount over units, splits and switches", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, 120_000);
  afterAll(() => all?.close(), 600_000);

  /** One delivered order of ten; `fresh` puts it back to unbilled, holding `less`. */
  async function table(unit: string, { led, old }: { led: boolean; old: boolean }) {
    const { size, line, pack, unit: label } = UNITS[unit];
    const product = pack ? { unitsPerBox: pack } : {};
    const one = { qty: 10 * size, price: 20, less: 0, line, product };
    const w = await all.world("NO_BILL", { lines: [one] });
    const { p, tenantId } = w;
    const where = { tenantId };
    if (!led) all.h.switchOn.delete(tenantId);
    if (label) {
      const money = { label, factorToBase: size, price: "20.00" };
      await p.productUnit.create({ data: { ...where, productId: w.products[0].id, ...money } });
    }
    const start = (await w.order()).lineItems[0];
    const forget = async () => {
      if (old) await p.orderItem.updateMany({ where, data: { lineDiscount: null } });
    };
    const fresh = async (less: number) => {
      await p.invoice.deleteMany({ where });
      const money = { subtotal: 200 - less, lineDiscount: less, qty: start.qty, unitPrice: 20 };
      await p.orderItem.updateMany({ where, data: { ...money, invoicedQty: 0 } });
      const total = { subtotal: 200 - less, total: 200 - less };
      await p.order.updateMany({ where, data: { ...total, status: "DELIVERED" } });
    };
    const bills = () =>
      p.invoice.findMany({ where, orderBy: { createdAt: "asc" }, include: { items: true } });
    const rows = async (): Promise<any[]> => (await bills()).map((b: any) => b.items[0]);
    /** The draft's page: its line as it opens, `change` typed. */
    const save = async (index: number, change = {}) => {
      const bill = (await bills())[index];
      const [r] = bill.items;
      const item = {
        ...{ id: r.id, productId: r.productId, description: r.description },
        qty: Number(r.qty),
        ...(r.boxes != null ? { boxes: r.boxes, pieces: r.pieces } : {}), // a Case too: a draft sends no unit name
        unitPrice: Number(r.unitPrice),
        discount: Number(r.lineDiscount ?? r.discount),
        ...{ taxRate: 0, notes: r.notes, ...change },
      };
      const dto = { expectedUpdatedAt: bill.updatedAt.toISOString(), items: [item] };
      await w.run(() => all.h.invoicesService.update(bill.id, dto, w.users.TENANT_ADMIN));
      return item.discount;
    };
    /** Every bill's quantity, amount and discount, and whether its row adds up. */
    const seen = async () =>
      (await rows()).map((r) => {
        const adds = cents(own(r) - Number(r.discount)) === cents(Number(r.subtotal));
        return `${Number(r.qty) / size}: ${cents(+r.subtotal)} less ${cents(+r.discount)}${adds ? "" : " DOESN'T ADD UP"}`;
      });
    return { w, size, label, old, forget, fresh, rows, save, seen };
  }

  /** The line's bills after every step, against what they must be. */
  async function check(
    t: Awaited<ReturnType<typeof table>>,
    { how, less, split, led }: { how: How; less: number; split: number[]; led: boolean },
  ) {
    await t.fresh(how === "typed" ? 0 : less);
    const [first] = split;
    const share = roundMoney((less * first) / 10);
    // typed on a line that held none, or over the share its box shows; led by the invoice, the rest of the line follows it
    const box = how === "typed" ? Math.max(share, Math.min(less, 1)) : roundMoney(share / 4);
    const rest = how === "typed" ? 0 : less - share;
    const typed = led && first < 10 ? roundMoney((box * 10) / first) : roundMoney(rest + box);
    const whole = how === "held" ? less : typed;
    const wrong: string[] = [];
    const say = (what: string, got: unknown, want: unknown) => {
      if (JSON.stringify(got) !== JSON.stringify(want))
        wrong.push(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
    };
    for (const [i, n] of split.entries()) {
      await t.w.part(n * t.size);
      if (i === 0 || how === "held") await t.forget(); // an old line is old until a save writes its discount down
      if (i === 0 && how !== "held") {
        await t.save(0, { discount: box });
        const before = await t.seen();
        say("the box opens at what was typed", await t.save(0), box);
        say("a second plain save", await t.seen(), before);
      }
    }
    const before = await t.seen();
    // the server takes no edit on the draft of an order with a unit line, as before this change: its bills only
    if (t.label) await expect(t.save(0)).rejects.toMatchObject({ status: 409 });
    else for (const i of split.keys()) await t.save(i);
    const after = await t.seen();
    say("plain saves of every bill", after, before);
    const rows = await t.rows();
    // a later bill of an old line billed in part: the amount and the box (0.00) as on master, no discount recorded (null, never a number)
    const unrecorded = t.old && split.length > 1;
    say(
      "rows add up",
      after.filter((s, i) => s.includes("ADD UP") && !(unrecorded && i > 0)),
      [],
    );
    const sum = (k: string) => cents(rows.reduce((n, r) => n + Number(r[k]), 0));
    const o = await t.w.order();
    const line = o.lineItems[0];
    if (unrecorded) {
      const got = rows.map((r) => cents(+r.subtotal));
      if (how === "held") {
        const amounts = split.map((n) => cents(((200 - less) * n) / 10));
        say("each bill's amount", got, amounts);
      } else {
        const typedOn = [cents(20 * first - box), cents(box)];
        say("the bill typed on", [got[0], cents(+rows[0].lineDiscount)], typedOn);
      }
      const later = rows.slice(1).map((r) => r.lineDiscount);
      say("the later bills' recorded discount", later, Array(later.length).fill(null));
      say("the bills", sum("subtotal"), cents(200 - whole));
    } else say("the bills", [sum("subtotal"), sum("discount")], [cents(200 - whole), cents(whole)]);
    say(
      "the order's line and total",
      [cents(+line.subtotal), cents(+o.total)],
      Array(2).fill(sum("subtotal")),
    );
    if (split.length === 1 && !t.label) {
      const at = async (unitPrice: number) => {
        await t.save(0, { unitPrice });
        await t.forget();
        return [cents(+(await t.rows())[0].subtotal), cents(+(await t.w.order()).total)];
      };
      say("price 19.00", await at(19), Array(2).fill(cents(Math.max(0, 190 - whole))));
      if (whole <= 190) say("and back", await at(20), Array(2).fill(cents(200 - whole)));
    }
    return wrong;
  }

  it.each(Object.keys(UNITS).flatMap((unit) => DOORS.map((d) => ({ unit, ...d }))))(
    "$unit, invoice edits move stock: $led, old line: $old",
    async ({ unit, led, old }) => {
      const t = await table(unit, { led, old });
      const wrong: Record<string, string[]> = {};
      for (const how of (t.label ? ["held"] : ["held", "typed", "changed"]) as How[])
        for (const less of LESS)
          for (const split of less || how === "held" ? SPLITS : []) {
            const found = await check(t, { how, less, split, led }).catch((e) => [String(e)]);
            if (found.length) wrong[`${how} ${less}, bills of ${split}`] = found;
          }
      expect(wrong).toEqual({});
    },
    600_000,
  );

  /** Counted units typed on the draft's page, as the page sends them. */
  type Typed = { unitPrice?: number; units?: number; discount?: number; bill?: number };
  type Step = Typed | { order: number } | { delivered: number };
  /** Bills of these units, then the steps; every bill's amount after each. */
  const SAVES: Array<
    [string, { unit?: string; less?: number; bills: number[] }, Step[], string[]]
  > = [
    [
      "whole bill, 10 x 20.00 less 10.00: quantity 2 and back",
      { bills: [10] },
      [{ units: 2 }, { units: 10 }],
      ["30.00", "190.00"],
    ],
    [
      "whole bill, less 100.00: quantity 2, then 10",
      { less: 100, bills: [10] },
      [{ units: 2 }, { units: 10 }],
      ["0.00", "100.00"],
    ],
    [
      "whole bill, less 30.00: quantity 1, then 10",
      { less: 30, bills: [10] },
      [{ units: 1 }, { units: 10 }],
      ["0.00", "170.00"],
    ],
    [
      "whole bill, less 10.00: 5 at 0.50, then 20.00, then 10",
      { bills: [10] },
      [{ units: 5, unitPrice: 0.5 }, { unitPrice: 20 }, { units: 10 }],
      ["0.00", "90.00", "190.00"],
    ],
    [
      "10 boxes of 12 less 30.00: 1 box, then 10",
      { unit: "box", less: 30, bills: [10] },
      [{ units: 1 }, { units: 10 }],
      ["0.00", "170.00"],
    ],
    [
      "7 of 10 delivered, plain save, 18.00, 20.00",
      { bills: [7] },
      [{ delivered: 7 }, {}, { unitPrice: 18 }, { unitPrice: 20 }],
      ["133.00", "133.00", "119.00", "133.00"],
    ],
    [
      "bill of 6: 0.50 and back",
      { bills: [6] },
      [{ unitPrice: 0.5 }, { unitPrice: 20 }],
      ["0.00", "114.00"],
    ],
    [
      "bill of 6: 0.50, 3.00 typed, 20.00",
      { bills: [6] },
      [{ unitPrice: 0.5 }, { discount: 3 }, { unitPrice: 20 }],
      ["0.00", "0.00", "117.00"],
    ],
    [
      "bill of 5: 0.50, 2.50 typed, 20.00",
      { bills: [5] },
      [{ unitPrice: 0.5 }, { discount: 2.5 }, { unitPrice: 20 }],
      ["0.00", "0.00", "97.50"],
    ],
    [
      "bills of 6 and 4, the second at 0.00, 1.00 typed on the first, 19.00",
      { bills: [6, 4] },
      [{ bill: 1, unitPrice: 0 }, { discount: 1 }, { unitPrice: 19 }],
      ["114.00 + 0.00", "119.00 + 0.00", "113.00 + 0.00"],
    ],
    [
      "bill of 6: 2 at 0.50, then 6 at 20.00",
      { bills: [6] },
      [
        { units: 2, unitPrice: 0.5 },
        { units: 6, unitPrice: 20 },
      ],
      ["0.00", "114.00"],
    ],
    [
      "a discount typed as 0.00 on a whole bill stays gone at 19.50",
      { bills: [10] },
      [{ discount: 0 }, { unitPrice: 19.5 }],
      ["200.00", "195.00"],
    ],
    [
      "whole bill on a draft, the order's price to 18.00",
      { bills: [10] },
      [{ order: 18 }],
      ["170.00"],
    ],
  ];
  it.each(SAVES.flatMap(([name, ...row]) => [true, false].map((led) => ({ name, led, row }))))(
    "$name (invoice edits move stock: $led)",
    async ({ led, row: [{ unit = "piece", less = 10, bills }, steps, want] }) => {
      const t = await table(unit, { led, old: false });
      await t.fresh(less);
      for (const units of bills) await t.w.part(units * t.size);
      const got: string[] = [];
      for (const step of steps) {
        if ("order" in step) await t.w.edit({ A: { unitPrice: step.order } });
        else if ("delivered" in step) {
          const { id: orderId, lineItems } = await t.w.order();
          const at = { tenantId: t.w.tenantId, orderId, orderItemId: lineItems[0].id };
          const data = { ...at, type: "PARTIAL", quantityDelivered: step.delivered };
          await t.w.p.deliveryMutation.create({ data });
        } else {
          const { bill = 0, units, ...typed } = step;
          const split = t.size > 1 ? { boxes: units, pieces: 0 } : {};
          await t.save(bill, { ...typed, ...(units ? { qty: units * t.size, ...split } : {}) });
        }
        got.push((await t.rows()).map((r) => cents(+r.subtotal)).join(" + "));
      }
      expect(got).toEqual(want);
    },
    120_000,
  );

  it.each([true, false])(
    "10 sent, order raised to 12, the last 2 carry none of the 10.00 (invoice edits move stock: %s)",
    async (led) => {
      const t = await table("piece", { led, old: false });
      await t.fresh(10);
      await t.w.part(10);
      const where = { tenantId: t.w.tenantId };
      await t.w.p.invoice.updateMany({ where, data: { status: "SENT" } });
      await t.w.p.orderItem.updateMany({ where, data: { qty: 12, subtotal: 230 } });
      await t.w.p.order.updateMany({ where, data: { subtotal: 230, total: 230 } });
      await t.w.part(2);
      expect((await t.rows()).map((r) => cents(+r.subtotal))).toEqual(["190.00", "40.00"]);
      expect(Number((await t.w.order()).total)).toBe(230);
    },
    120_000,
  );

  it("bill of 6, Adjust prices to 18.00, switch on: the back-sync reads the line's bills", async () => {
    const t = await table("piece", { led: true, old: false });
    await t.fresh(10);
    await t.w.part(6);
    await t.w.adjust(18);
    expect((await t.rows()).map((r) => cents(+r.subtotal))).toEqual(["102.00"]);
    expect(cents(+(await t.w.order()).lineItems[0].subtotal)).toBe("170.00");
  });

  /** One delivered order of ten at 20.00, and the draft's own page. */
  const draft = async (lines: Line[], n: number) => {
    const w = await all.world("NO_BILL", { lines });
    all.h.switchOn.delete(w.tenantId);
    await w.p.order.updateMany({ where: { tenantId: w.tenantId }, data: { status: "DELIVERED" } });
    await w.part(n);
    return w;
  };

  it("an old draft whose order line stayed at the full amount: the box shows the row's 10.00, 19.00 bills 180.00", async () => {
    const w = await draft(
      [
        { ...A, less: 0 },
        { ...B, less: 0 },
      ],
      10,
    );
    const where = { tenantId: w.tenantId };
    await w.p.invoiceItem.updateMany({
      where,
      data: { discount: 10, lineDiscount: null, subtotal: 190 },
    });
    await w.p.invoice.updateMany({ where, data: { subtotal: 190, total: 190 } });
    await w.p.orderItem.updateMany({ where, data: { lineDiscount: null } });
    expect((await w.body()).items[0].discount).toBe(10);
    await w.save({ A: { unitPrice: 19 } });
    expect(await w.bills()).toEqual(["A 10x19 less 10 = 180"]);
  });

  it("5 of 10 delivered: the line keeps its bill's part, 19.00 and back is 95.00", async () => {
    const w = await draft([A], 5);
    const { id: orderId, lineItems } = await w.order();
    const row = { tenantId: w.tenantId, orderId, orderItemId: lineItems[0].id };
    const data = { ...row, type: "PARTIAL", quantityDelivered: 5 };
    await w.p.deliveryMutation.create({ data });
    await w.save({ A: { unitPrice: 19 } });
    expect(await w.bills()).toEqual(["A 5x19 less 5 = 90"]);
    await w.save({ A: { unitPrice: 20 } });
    expect(await w.show()).toMatchObject({ total: 95, order: ["A 5x20 = 95"], orderTotal: 95 });
  });

  it.each([true, false])(
    "a bill cut to 7 of 10 keeps its line's 10.00 when the sale's other bill is saved (invoice edits move stock: %s)",
    async (led) => {
      const w = await draft([A, B], 10);
      if (led) all.h.switchOn.add(w.tenantId);
      const { id, lineItems } = await w.order();
      const b = lineItems.find((l: any) => w.nameOf(l) === "B");
      const item = { orderItemId: b.id, qty: 5 };
      await w.run(() => all.h.invoicesService.createPartialFromOrder(id, { items: [item] }));
      const where = { tenantId: w.tenantId };
      const save = async (index: number, change = {}) => {
        const orderBy = { createdAt: "asc" as const };
        const bill = (await w.p.invoice.findMany({ where, orderBy, include: { items: true } }))[
          index
        ];
        const items = bill.items.map((r: any) => ({
          ...{ id: r.id, productId: r.productId, description: r.description, taxRate: 0 },
          ...{ qty: Number(r.qty), unitPrice: Number(r.unitPrice), notes: r.notes },
          ...{ discount: Number(r.lineDiscount ?? r.discount), ...change },
        }));
        const dto = { expectedUpdatedAt: bill.updatedAt.toISOString(), items };
        await w.run(() => all.h.invoicesService.update(bill.id, dto, w.users.TENANT_ADMIN));
      };
      const held = async () => {
        const line = (await w.order()).lineItems.find((l: any) => w.nameOf(l) === "A");
        return [line.qty, line.subtotal, line.lineDiscount].map(Number);
      };
      await save(0, { qty: 7 });
      const before = await held();
      expect(before[2]).toBe(10);
      await save(1, { notes: "hello" });
      expect(await held()).toEqual(before);
      await save(0, { qty: 10 });
      expect((await w.bills())[0]).toBe("A 10x20 less 10 = 190");
    },
    120_000,
  );

  it("a discount typed on a draft of the whole line makes an open order page out of date", async () => {
    const w = await draft([A], 10);
    const { id } = await w.order();
    const before = await latestEditRevisionNumber(w.p, id);
    await w.save({ A: { discount: 20 } });
    expect(await w.show()).toMatchObject({ total: 180, orderTotal: 180 });
    expect(await latestEditRevisionNumber(w.p, id)).not.toBe(before);
  });
});
