/** W-3647, W-3783: what each bill of a line gives of its discount is stored, so no save, on any door, works it out again. */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { describeDb } from "../../common/testing/db-spec";
import { latestEditRevisionNumber } from "../../orders/order-revisions";
import { A, lineDiscountWorlds, type Line, type Opt } from "../../../test/line-discount-worlds";

const T = 60_000;
const money = (n: unknown) => Number(n).toFixed(2);

describeDb("W-3647: a line's discount, bill by bill", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, 120_000);
  afterAll(() => all?.close(), 300_000);

  /** A delivered order, and bills of so many of every line. */
  async function billed(opt: Opt, bills: number[][], led = false) {
    const w = await all.world("NO_BILL", opt);
    const where = { tenantId: w.tenantId };
    if (!led) all.h.switchOn.delete(w.tenantId);
    await w.p.order.updateMany({ where, data: { status: "DELIVERED" } });
    const bill = async (...qty: number[]) => {
      const { id, lineItems } = await w.order();
      const at = (l: any) => qty["ABC".indexOf(w.nameOf(l)!)] ?? 0;
      const items = lineItems.map((l: any) => ({ orderItemId: l.id, qty: at(l) }));
      const dto = { items: items.filter((i: any) => i.qty > 0) };
      await w.run(() => all.h.invoicesService.createPartialFromOrder(id, dto));
    };
    for (const qty of bills) await bill(...qty);
    const list = (): Promise<any[]> =>
      w.p.invoice.findMany({
        where: { ...where, status: { not: "VOID" as const } },
        orderBy: { createdAt: "asc" },
        include: { items: true },
      });
    /** The bill's own page: every line as its box opens, `change` typed on the line of A, `other` on the rest. */
    const page = async (index: number, change = {}, other = {}) => {
      const inv = (await list())[index];
      const items = inv.items.map((r: any) => ({
        ...{ id: r.id, productId: r.productId, description: r.description, notes: r.notes },
        ...{ qty: Number(r.qty), unitPrice: Number(r.unitPrice), taxRate: Number(r.taxRate) },
        ...(r.boxes != null ? { boxes: r.boxes, pieces: r.pieces ?? 0 } : {}),
        discount: Number(r.lineDiscount ?? r.discount),
        ...(w.nameOf(r) === "A" ? change : other),
      }));
      const expectedOrderRevisionNumber = await latestEditRevisionNumber(w.p, inv.orderId);
      const dto = { expectedUpdatedAt: inv.updatedAt.toISOString(), items };
      await w.run(() =>
        all.h.invoicesService.update(
          inv.id,
          { ...dto, expectedOrderRevisionNumber },
          w.users.TENANT_ADMIN,
        ),
      );
    };
    const price = {
      order: (unitPrice: number) => w.edit({ A: { unitPrice } }),
      page: (unitPrice: number) => page(0, { unitPrice }),
      adjust: (unitPrice: number) => w.adjust(unitPrice),
    };
    const amounts = async () =>
      (await list())
        .map((i) => money(i.items.find((r: any) => w.nameOf(r) === "A").subtotal))
        .join(" + ");
    const total = async () => money((await list())[0].total);
    const line = async () =>
      money((await w.order()).lineItems.find((l: any) => w.nameOf(l) === "A").subtotal);
    return { ...w, bill, list, page, price, amounts, total, line, where };
  }
  type Bills = Awaited<ReturnType<typeof billed>>;
  const ONE: Opt = { lines: [A] };
  const PLAIN: Opt = { lines: [{ ...A, less: 0 }] };

  describe("10 x 20.00 less 10.00", () => {
    const CASES: Array<[string, Opt, number[][], (w: Bills) => Promise<unknown>, string, string]> =
      [
        [
          "A bill of 6, its price to 18.00",
          ONE,
          [[6]],
          (w) => w.page(0, { unitPrice: 18 }),
          "102.00",
          "190.00",
        ],
        [
          "B bill of 6, the order's price to 18.00",
          ONE,
          [[6]],
          (w) => w.price.order(18),
          "102.00",
          "170.00",
        ],
        [
          "C bill of 5, its quantity to 3",
          ONE,
          [[5]],
          (w) => w.page(0, { qty: 3 }),
          "55.00",
          "190.00",
        ],
        [
          "E bills of 5 and 5, 0.00 typed on the first",
          ONE,
          [[5], [5]],
          (w) => w.page(0, { discount: 0 }),
          "100.00 + 95.00",
          "195.00",
        ],
        [
          "F bill of 6 to 25.00, then the other 4 are billed",
          ONE,
          [[6]],
          async (w) => {
            await w.page(0, { unitPrice: 25 });
            await w.bill(4);
          },
          "144.00 + 76.00",
          "190.00",
        ],
        [
          "G no discount, 6.00 typed on a bill of 6, then the order is edited elsewhere",
          PLAIN,
          [[6]],
          async (w) => {
            await w.page(0, { discount: 6 });
            await w.edit({ A: { notes: "ring twice" } });
          },
          "114.00",
          "194.00",
        ],
        [
          "I bill of 6 with 6.00 typed, its price to 0.50",
          PLAIN,
          [[6]],
          async (w) => {
            await w.page(0, { discount: 6 });
            await w.page(0, { unitPrice: 0.5 });
          },
          "0.00",
          "194.00",
        ],
        [
          "J an old whole bill that recorded no discount, the order's price to 18.00",
          ONE,
          [[10]],
          async (w) => {
            await w.p.orderItem.updateMany({ where: w.where, data: { lineDiscount: null } });
            const none = { discount: 0, lineDiscount: null };
            await w.p.invoiceItem.updateMany({ where: { tenantId: w.tenantId }, data: none });
            await w.price.order(18);
          },
          "180.00",
          "180.00",
        ],
      ];
    it.each(CASES)(
      "%s",
      async (_name, opt, bills, act, amounts, line) => {
        const w = await billed(opt, bills);
        await act(w);
        expect(await w.amounts()).toBe(amounts);
        expect(await w.line()).toBe(line);
        for (const i of bills.keys()) await w.page(i); // a second plain save of each moves nothing
        expect(await w.amounts()).toBe(amounts);
      },
      T,
    );

    it(
      "D the box of a bill of 6 shows 6.00, and the 4 left show 4.00",
      async () => {
        const w = await billed(ONE, [[6], [4]]);
        const boxes = (await w.list()).map(({ items: [r] }) =>
          Number(r.lineDiscount ?? r.discount),
        );
        expect(boxes).toEqual([6, 4]);
        expect(await w.amounts()).toBe("114.00 + 76.00");
      },
      T,
    );

    it(
      "H bills of 5 and 5, 2.00 typed on the first, the second sent, another line's price changed on the draft",
      async () => {
        const w = await billed({ lines: [A, { qty: 1, price: 7, less: 0 }] }, [[5, 1], [5]]);
        await w.page(0, { discount: 2 });
        const { id } = (await w.list())[1];
        await w.p.invoice.update({ where: { id }, data: { status: "SENT" } });
        await w.page(0, {}, { unitPrice: 8 });
        expect(await w.amounts()).toBe("98.00 + 95.00");
        expect(await w.line()).toBe("193.00");
      },
      T,
    );

    it.each([true, false])(
      "a bill cut to 7 of 10, the order's other bill saved, back to 10: the order line stays 190.00 (invoice edits move stock: %s)",
      async (led) => {
        const two = { lines: [A, { qty: 1, price: 7, less: 0 }] };
        const w = await billed(two, [[10], [0, 1]], led);
        const seen: string[] = [];
        for (const save of [
          () => w.page(0, { qty: 7 }),
          () => w.page(1),
          () => w.page(0, { qty: 10 }),
        ]) {
          await save();
          const row = (await w.list())[0].items[0];
          seen.push(`${money(row.subtotal)} of ${await w.line()}`);
        }
        expect(seen).toEqual(["130.00 of 190.00", "130.00 of 190.00", "190.00 of 190.00"]);
      },
      T,
    );

    it.each([true, false])(
      "bill of 6 voided and billed again: 114.00 (invoice edits move stock: %s)",
      async (led) => {
        const w = await billed(ONE, [[6], [4]], led);
        await w.voidAt(0);
        await w.bill(6);
        expect(await w.amounts()).toBe("76.00 + 114.00");
      },
      T,
    );
  });

  /** Lines beside a discount of the order's own: they give way as far as the goods are worth less than it, and come back. */
  describe("price down and back beside 8.00 off the order", () => {
    const C: Line = { qty: 5, price: 1, less: 0 };
    const tax = { off: 8, taxRate: "10" };
    const DOORS = ["order", "page", "adjust"] as const;
    const all9 = DOORS.flatMap((down) => DOORS.map((up) => ({ down, up })));
    const pairs = DOORS.map((down, i) => ({ down, up: DOORS[(i + 1) % 3] })); // each door once down, once up
    const back = async (opt: Opt, bill: number[], at: number, ways = pairs, exempt = false) => {
      const seen: Record<string, string> = {};
      for (const { down, up } of ways) {
        const w = await billed(opt, []);
        if (exempt) {
          await w.p.customer.updateMany({ where: w.where, data: { isTaxExempt: true } });
          const { id, total, tax: levied } = await w.order();
          const untaxed = { tax: 0, total: Number(total) - Number(levied) };
          await w.p.order.update({ where: { id }, data: untaxed });
        }
        await w.bill(...bill);
        const got = [await w.total()];
        for (const go of [() => w.price[down](at), () => w.price[up](20)])
          got.push(await go().then(w.total, (e: Error) => e.message));
        seen[`${down}, ${up}`] = got.join(" > ");
      }
      return seen;
    };
    const each = (total: string, ways = pairs) =>
      Object.fromEntries(ways.map(({ down, up }) => [`${down}, ${up}`, total]));

    it.each([
      [0.8, false, "200.20 > 0.00 > 200.20"],
      [1.5, false, "200.20 > 0.00 > 200.20"],
      [0.8, true, "182.00 > 0.00 > 182.00"],
    ])(
      "10 x 20.00 less 10.00 and 10 percent tax, %s and back (exempt: %s): %s",
      async (at, exempt, total) => {
        expect(await back({ ...tax, lines: [A] }, [10], at, pairs, exempt)).toEqual(each(total));
      },
      5 * T,
    );
    it(
      "the same beside 5 x 1.00: 205.70, 0.00, 205.70",
      async () => {
        const seen = await back({ ...tax, lines: [A, C] }, [10, 5], 1, all9);
        expect(seen).toEqual(each("205.70 > 0.00 > 205.70", all9));
      },
      5 * T,
    );
    it(
      "the same beside 5 x 1.00 less 2.00: 203.50 again",
      async () => {
        const seen = await back({ ...tax, lines: [A, { ...C, less: 2 }] }, [10, 5], 1);
        expect(seen).toEqual(each("203.50 > 0.00 > 203.50"));
      },
      5 * T,
    );
    it(
      "less 30.00, no tax, 3.00 on the invoice page and back: 162.00, 0.00, 162.00",
      async () => {
        const ways = all9.filter(({ down, up }) => down === "page" && up === "page");
        const seen = await back({ off: 8, lines: [{ ...A, less: 30 }] }, [10], 3, ways);
        expect(seen).toEqual(each("162.00 > 0.00 > 162.00", ways));
      },
      T,
    );
    it(
      "9 boxes and 2 of 4 less 9.50, 10 percent tax: 1.00 on the order page, 20.00 on the invoice page: 198.55",
      async () => {
        const line = { boxes: 9, pieces: 2, unitsPerBox: 4, subtotal: 180.5 };
        const box = { qty: 38, price: 20, less: 9.5, line, product: { unitsPerBox: 4 } };
        const w = await all.world("NO_BILL", { taxRate: "10", lines: [box] });
        const totals = { subtotal: 180.5, tax: 18.05, total: 198.55, status: "DELIVERED" as const };
        const where = { tenantId: w.tenantId };
        await w.p.order.updateMany({ where, data: totals });
        await w.p.orderItem.updateMany({ where, data: { lineDiscount: 9.5 } });
        all.h.switchOn.delete(w.tenantId);
        await w.part(38);
        await w.edit({ A: { unitPrice: 1 } });
        await w.save({ A: { unitPrice: 20 } });
        expect(money((await w.inv()).total)).toBe("198.55");
      },
      T,
    );
  });
});
