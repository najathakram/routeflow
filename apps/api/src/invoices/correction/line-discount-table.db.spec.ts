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

describeDb("W-3647: a line's discount over units and switches", () => {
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

  /** The line's one bill after every step, against what it must be. */
  async function check(
    t: Awaited<ReturnType<typeof table>>,
    { how, less }: { how: How; less: number },
  ) {
    await t.fresh(how === "typed" ? 0 : less);
    const box = how === "typed" ? 1 : roundMoney(less / 4);
    const whole = how === "held" ? less : box;
    const wrong: string[] = [];
    const say = (what: string, got: unknown, want: unknown) => {
      if (JSON.stringify(got) !== JSON.stringify(want))
        wrong.push(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
    };
    await t.w.part(10 * t.size);
    await t.forget(); // an old line is old until a save writes its discount down
    if (how !== "held") {
      await t.save(0, { discount: box });
      say("the box opens at what was typed", await t.save(0), box);
    }
    const before = await t.seen();
    // the server takes no edit on the draft of an order with a unit line, as before this change: its bill only
    if (t.label) await expect(t.save(0)).rejects.toMatchObject({ status: 409 });
    else await t.save(0);
    const after = await t.seen();
    say("a plain save", after, before);
    say(
      "the row adds up",
      after.filter((x) => x.includes("ADD UP")),
      [],
    );
    const [row] = await t.rows();
    const o = await t.w.order();
    say(
      "the bill",
      [cents(+row.subtotal), cents(+row.discount)],
      [cents(200 - whole), cents(whole)],
    );
    say(
      "the order's line and total",
      [cents(+o.lineItems[0].subtotal), cents(+o.total)],
      Array(2).fill(cents(200 - whole)),
    );
    if (!t.label) {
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
        for (const less of how === "typed" ? [0] : LESS) {
          const found = await check(t, { how, less }).catch((e) => [String(e)]);
          if (found.length) wrong[`${how} ${less}`] = found;
        }
      expect(wrong).toEqual({});
    },
    600_000,
  );

  /** Counted units typed on the draft's page, as the page sends them. */
  type Typed = { unitPrice?: number; units?: number; discount?: number; bill?: number };
  type Step = Typed | { order: number };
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
        else {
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
