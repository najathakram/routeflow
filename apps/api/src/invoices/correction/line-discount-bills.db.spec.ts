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
import { lineShare } from "@routeflow/pricing";
import { attachToBill } from "../remaining-to-bill";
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
        ...(r.promoFreeUnits ? { promoFreeUnits: r.promoFreeUnits } : {}),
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

  /** Which order a bill was made in, sent or not, and what the order's other lines do: none of it moves a typed discount. */
  describe.each([true, false])("beside other bills (invoice edits move stock: %s)", (led) => {
    const OTHER: Line = { qty: 1, price: 7, less: 0 };
    const FREE: Line = { qty: 6, price: 10, less: 6, line: { promoFreeUnits: 1 } };
    const send = async (w: Bills, index: number) => {
      const { id } = (await w.list())[index];
      await w.p.invoice.update({ where: { id }, data: { status: "SENT" } });
    };
    /** Bills made before the columns: neither the order line nor its bills say what they gave. */
    const forget = async (w: Bills) => {
      const { where } = w;
      await w.p.orderItem.updateMany({ where, data: { lineDiscount: null } });
      const none = { discount: 0, lineDiscount: null };
      await w.p.invoiceItem.updateMany({ where: { tenantId: w.tenantId }, data: none });
    };
    /** Delivery undone, there `more`, another line's price changed on the order, delivered again. */
    const elsewhere = async (
      w: Bills,
      more = async () => undefined as unknown,
      refused = false,
    ) => {
      const { where } = w;
      await w.p.order.updateMany({ where, data: { status: "CONFIRMED" } });
      await more();
      const save = w.edit({ B: { unitPrice: 8 } });
      // where invoice edits move stock such an order is changed on its invoices: refused, as on master
      if (led || refused) await expect(save).rejects.toMatchObject({ status: 409 });
      else await save;
      await w.p.order.updateMany({ where, data: { status: "DELIVERED" } });
    };
    /** The amounts now, and after a second plain save of every draft. */
    const twice = async (w: Bills) => {
      const first = await w.amounts();
      for (const [i, { status }] of (await w.list()).entries())
        if (status === "DRAFT") await w.page(i);
      expect(await w.amounts()).toBe(first);
      return first;
    };

    it.each([
      ["6 at 10.00, 1 free, less 6.00", FREE, [5, 1], undefined, "44.00 + 0.00", "44.00"],
      ["the same with 10 percent tax", FREE, [5, 1], "10", "44.00 + 0.00", "48.40"],
      [
        "12 at 10.00, 2 free, less 10.00",
        { qty: 12, price: 10, less: 10, line: { promoFreeUnits: 2 } },
        [11, 1],
        undefined,
        "90.00 + 0.00",
        "90.00",
      ],
      [
        "6 boxes of 4 at 20.00, 1 free, less 30.00",
        {
          ...{ qty: 24, price: 20, less: 30, product: { unitsPerBox: 4 } },
          line: { boxes: 6, pieces: 0, unitsPerBox: 4, promoFreeUnits: 1 },
        },
        [20, 4],
        undefined,
        "70.00 + 0.00",
        "70.00",
      ],
    ] as Array<[string, Line, number[], string | undefined, string, string]>)(
      "%s, billed in two parts",
      async (_name, line, bills, taxRate, amounts, total) => {
        const w = await billed(
          { lines: [line], taxRate },
          bills.map((n) => [n]),
          led,
        );
        expect(await twice(w)).toBe(amounts);
        expect(await w.total()).toBe(total);
        expect(money((await w.order()).total)).toBe(total);
      },
      T,
    );

    it(
      "6 at 10.00, 1 free, less 6.00, bills of 5 and 1: the 5 voided and billed again, as before W-3647 (W-3856: 44.00)",
      async () => {
        const w = await billed({ lines: [FREE] }, [[5], [1]], led);
        await w.voidAt(0);
        await w.bill(5);
        expect(await twice(w)).toBe("0.00 + 35.20");
      },
      T,
    );

    it(
      "the same, the new bill of 5 sent, then the line at 11.00 with its free unit kept (W-3856: 0.00 + 44.00)",
      async () => {
        const w = await billed({ lines: [FREE] }, [[5], [1]], led);
        await w.voidAt(0);
        await w.bill(5);
        await send(w, 1);
        await w.p.orderItem.updateMany({ where: w.where, data: { unitPrice: 11, subtotal: 49 } });
        const { id } = await w.order();
        await w.run(() => all.h.invoicesService.followPartialPrices(id));
        expect(await twice(w)).toBe("9.80 + 35.20");
      },
      T,
    );

    it(
      "the same with 11.00 typed on the order: a typed price ends the free unit (W-3856: 11.00 + 49.00)",
      async () => {
        const w = await billed({ lines: [FREE] }, [[5], [1]], led);
        await w.voidAt(0);
        await w.bill(5);
        await w.p.order.updateMany({ where: w.where, data: { status: "CONFIRMED" } });
        const save = w.price.order(11);
        // where invoice edits move stock such an order is changed on its invoices: refused, as on master
        if (led) await expect(save).rejects.toMatchObject({ status: 409 });
        else await save;
        await w.p.order.updateMany({ where: w.where, data: { status: "DELIVERED" } });
        expect(await twice(w)).toBe(led ? "0.00 + 35.20" : "11.00 + 55.00");
        expect(await w.line()).toBe(led ? "35.20" : "66.00");
      },
      T,
    );

    const boxes = (units: number, less: number): Line => ({
      ...{ qty: units * 4, price: 20, less, product: { unitsPerBox: 4 } },
      line: { boxes: units, pieces: 0, unitsPerBox: 4, promoFreeUnits: 1 },
    });
    it(
      "3 boxes of 4 at 20.00, 1 free, less 6.00, bills of 4, 7 and 1 pieces: the 7 voided and billed again (W-3856: 17.00 last)",
      async () => {
        const w = await billed({ lines: [boxes(3, 6)] }, [[4], [7], [1]], led);
        await w.voidAt(1);
        await w.bill(7);
        expect(await w.amounts()).toBe("17.00 + 0.00 + 12.75");
        expect(await w.line()).toBe("34.00");
      },
      T,
    );

    /** What the Split window shows for so many of A: the read's `billLeft`, by the rule the bill is made with. */
    const shown = async (w: Bills, billQty: number) => {
      const order = await w.order();
      await attachToBill(w.p, [order], "TENANT_ADMIN", all.h.orders.featureConfig);
      const li = order.lineItems[0];
      const line = { qty: Number(li.qty), freeUnits: Number(li.promoFreeUnits ?? 0), freeSize: 1 };
      return money(lineShare(line, billQty, li.billLeft).subtotal);
    };
    it(
      "the Split window shows what the bill gets, after 3.00 typed on the first bill of 6 and after a void",
      async () => {
        const typed = await billed(ONE, [[6]], led);
        await typed.page(0, { discount: 3 });
        const left = [await shown(typed, 4)];
        await typed.bill(4);
        const free = await billed({ lines: [FREE] }, [[5], [1]], led);
        await free.voidAt(0);
        left.push(await shown(free, 5));
        await free.bill(5);
        const made = [typed, free].map(async (w) => (await w.amounts()).split(" + ")[1]);
        // where the invoice leads, a discount typed on a line's only draft moves what isn't billed yet with it: 2.00 left
        const right = [led ? "78.00" : "76.00", "35.20"]; // W-3856: 44.00
        expect([left, await Promise.all(made)]).toEqual([right, right]);
      },
      T,
    );

    /** W-3819: the order's own discount goes by what is paid for, so the bills come to the order in any split. */
    describe("a free unit beside the order's own discount", () => {
      const TEN: Line = { qty: 11, price: 20, less: 10, line: { promoFreeUnits: 1 } };
      const totals = async (w: Bills) => (await w.list()).map((i) => money(i.total));
      const add = (all: string[]) => money(all.reduce((n, t) => n + Number(t), 0));
      const world = (line: Line, off: number, taxRate?: string) => ({
        lines: [line],
        off,
        taxRate,
      });
      const splits = [
        [[6], [5]],
        [[5], [6]],
        [[10], [1]],
        [[1], [10]],
        [[4], [4], [3]],
      ];
      it.each([undefined, "10"])(
        "10 at 20.00 and 1 free, less 10.00, 190.00 off, tax %s: every bill is 0.00",
        async (taxRate) => {
          for (const bills of splits) {
            const w = await billed(world(TEN, 190, taxRate), bills, led);
            await twice(w);
            expect([bills, await totals(w)]).toEqual([bills, bills.map(() => "0.00")]);
          }
        },
        3 * T,
      );
      it.each([
        [undefined, "34.00", "27.20"],
        ["10", "37.40", "29.92"],
      ])(
        "5 at 10.00 and 1 free, less 6.00, 10.00 off, tax %s: the bills come to %s, the first again: %s (W-3856: the same)",
        async (taxRate, total, again) => {
          for (const bills of [
            [[5], [1]],
            [[1], [5]],
            [[2], [2], [2]],
            [[3], [1], [2]],
          ]) {
            const w = await billed(world(FREE, 10, taxRate), bills, led);
            await twice(w);
            expect([bills, add(await totals(w))]).toEqual([bills, total]);
            if (bills[0][0] === 5) expect(await totals(w)).toEqual([total, "0.00"]);
            await w.voidAt(0); // now the later ones, the free unit too, were billed first
            await w.bill(...bills[0]);
            await twice(w);
            expect([bills, "again", add(await totals(w))]).toEqual([bills, "again", again]);
          }
        },
        3 * T,
      );
      it(
        "a first bill made before this rule: the last one brings the sum to the order, unless only the free unit is left",
        async () => {
          const seen: any[] = [];
          // what master gave a first bill of 1 and one of 5
          for (const [first, rest, discount] of [
            [1, 5, 1.94],
            [5, 1, 8.33],
          ]) {
            const w = await billed(world(FREE, 10), [[first]], led);
            const [{ id, subtotal }] = await w.list();
            const total = Number(subtotal) - discount;
            await w.p.invoice.update({ where: { id }, data: { discount, total } });
            await w.bill(rest);
            seen.push(await totals(w));
          }
          expect(seen).toEqual([
            ["6.86", "27.14"],
            ["35.67", "0.00"],
          ]);
        },
        T,
      );
    });

    /** Made and typed before the columns: each bill's amount lacks its own discount, the line's all of them. */
    describe("old part bills with a discount typed on each, one voided and billed again", () => {
      it.each([
        ["3 + 7 at 7.35, 10 percent", 7.35, [3, 7], [2.21, 5.15], "19.84 + 46.30"],
        ["6 + 4 at 19.99, 10 percent", 19.99, [6, 4], [11.99, 8], "107.95 + 71.96"],
        [
          "3 + 3 + 4 at 7.35, 10 percent",
          7.35,
          [3, 3, 4],
          [2.21, 2.21, 2.94],
          "19.84 + 19.84 + 26.46",
        ],
        ["5 + 5 at 20.00, 10.00 and 4.00 (W-3856: 96.00)", 20, [5, 5], [10, 4], "90.00 + 93.00"],
      ] as Array<[string, number, number[], number[], string]>)(
        "%s",
        async (_name, price, bills, typed, want) => {
          const opt = { lines: [{ qty: 10, price, less: 0 }], unrecorded: true };
          const w = await billed(
            opt,
            bills.map((n) => [n]),
            led,
          );
          let subtotal = 0;
          for (const [i, { id, items }] of (await w.list()).entries()) {
            const amount = Number((Number(items[0].subtotal) - typed[i]).toFixed(2));
            const row = { discount: typed[i], lineDiscount: null, subtotal: amount };
            await w.p.invoiceItem.update({ where: { id: items[0].id }, data: row });
            const totals = { subtotal: amount, total: amount };
            await w.p.invoice.update({ where: { id }, data: totals });
            subtotal = Number((subtotal + amount).toFixed(2));
          }
          await w.p.orderItem.updateMany({ where: w.where, data: { subtotal } });
          await w.p.order.updateMany({ where: w.where, data: { subtotal, total: subtotal } });
          const last = bills.length - 1;
          await w.voidAt(last);
          const window = await shown(w, bills[last]);
          await w.bill(bills[last]);
          expect(await twice(w)).toBe(want);
          expect(window).toBe(want.split(" + ")[last]);
        },
        T,
      );
    });

    it.each([
      ["20.00", 20, "0.00 + 162.00"],
      ["30.00", 30, "0.00 + 153.00"],
    ])(
      "an old line of 10 at 20.00 and 1 free, less %s nobody recorded, billed 10 + 1, the 10 voided and billed again: as live",
      async (_name, less, want) => {
        const line = { qty: 11, price: 20, less, line: { promoFreeUnits: 1 } };
        const w = await billed({ lines: [line] }, [[10], [1]], led);
        await forget(w);
        await w.voidAt(0);
        const window = await shown(w, 10);
        await w.bill(10);
        expect(await twice(w)).toBe(want);
        expect(window).toBe(want.split(" + ")[1]);
      },
      T,
    );

    const oldBills = async (less: number, typed: number) => {
      const w = await billed({ lines: [{ ...A, less }, OTHER] }, [[5, 1], [5]], led);
      await forget(w);
      await w.page(0, { discount: typed });
      return w;
    };
    it.each([
      ["less 100.00, 50.00", 100, 50, "50.00 + 50.00"],
      ["less 10.00, 5.00", 10, 5, "95.00 + 95.00"],
      ["H (W-3856: saved): less 10.00, 2.00", 10, 2, "98.00 + 95.00"],
    ])(
      "an old line %s typed on its first bill, the second sent, another line's price changed on the order",
      async (_name, less, typed, want) => {
        const w = await oldBills(less, typed);
        await send(w, 1);
        // two bills at other amounts than the order's: its save is refused, as before W-3647
        await elsewhere(w, undefined, typed === 2);
        expect(await twice(w)).toBe(want);
        const other = (await w.list())[0].items.find((r: any) => w.nameOf(r) === "B");
        expect(money(other.subtotal)).toBe(led || typed === 2 ? "7.00" : "8.00");
      },
      T,
    );

    it(
      "an old line less 10.00, 5.00 typed on its first bill, the second voided and billed again: 95.00",
      async () => {
        const w = await oldBills(10, 5);
        await w.voidAt(1);
        await w.bill(5);
        expect(await twice(w)).toBe("95.00 + 95.00");
      },
      T,
    );

    it(
      "bills of 5, the first sent, the draft at 18.00, another line's price changed on the order: 85.00 stays",
      async () => {
        const w = await billed({ lines: [A, OTHER] }, [[5], [5, 1]], led);
        await send(w, 0);
        await elsewhere(w, () => w.adjust(18, { index: 1 }));
        expect(await twice(w)).toBe("95.00 + 85.00");
      },
      T,
    );

    // point 3 of the first list: 200.00 off the line, the second bill at 18.00 with 0.00 typed
    it(
      "less 200.00, bills of 5: 0.00 typed on the second, then its price to 18.00, another line's price changed on the order: 0.00 + 90.00",
      async () => {
        const w = await billed({ lines: [{ ...A, less: 200 }, OTHER] }, [[5, 1], [5]], led);
        await w.page(1, { discount: 0 });
        await elsewhere(w, () => w.adjust(18, { index: 1 }));
        expect(await twice(w)).toBe("0.00 + 90.00");
      },
      T,
    );

    it.each([
      [
        "less 10.00, the second to 18.00 less 8.00",
        10,
        { unitPrice: 18, discount: 8 },
        "95.00 + 82.00",
      ],
      [
        "less 30.00, the second to 19.00 less 8.00",
        30,
        { unitPrice: 19, discount: 8 },
        "85.00 + 87.00",
      ],
      ["less 10.00, the second to 19.00", 10, { unitPrice: 19 }, "95.00 + 90.00"],
    ])(
      "bills of 5, %s, voided and billed again: as it was",
      async (_name, less, change, want) => {
        const w = await billed({ lines: [{ ...A, less }] }, [[5], [5]], led);
        await w.page(1, change);
        expect(await w.amounts()).toBe(want);
        await w.voidAt(1);
        await w.bill(5);
        expect(await twice(w)).toBe(want);
      },
      T,
    );

    it(
      "bills of 6 and 4, the 4 to 18.00 less 0.00, later cut to 1, the last 3 billed: 54.00",
      async () => {
        const w = await billed(ONE, [[6], [4]], led);
        await w.page(1, { unitPrice: 18, discount: 0 });
        await w.page(1, { qty: 1 });
        await w.bill(3);
        expect(await twice(w)).toBe("114.00 + 18.00 + 54.00");
      },
      T,
    );

    /** Each bill's amount, what it took of its discount and that in full; its total. */
    const took = async (w: Bills) =>
      (await w.list())
        .map((i) => {
          const r = i.items.find((it: any) => w.nameOf(it) === "A");
          return [r.subtotal, r.discount, r.lineDiscount, i.total].map(money).join("/");
        })
        .join(" + ");

    it(
      "195.00 off the order, a bill of 10 voided, the order to 19.60, billed again: 1.00 of the 10.00 is taken, and all once the 195.00 is 20.00",
      async () => {
        const w = await billed({ lines: [A], off: 195 }, [[10]], led);
        await w.voidAt(0);
        await w.p.order.updateMany({ where: w.where, data: { status: "CONFIRMED" } });
        await w.price.order(19.6);
        await w.p.order.updateMany({ where: w.where, data: { status: "DELIVERED" } });
        await w.bill(10);
        expect(await took(w)).toBe("195.00/1.00/10.00/0.00");
        await w.page(0);
        expect(await took(w)).toBe("195.00/1.00/10.00/0.00");
        const [inv] = await w.list();
        const expectedOrderRevisionNumber = await latestEditRevisionNumber(w.p, inv.orderId);
        const dto = { expectedUpdatedAt: inv.updatedAt.toISOString(), discount: 20 };
        await w.run(() =>
          all.h.invoicesService.update(
            inv.id,
            { ...dto, expectedOrderRevisionNumber },
            w.users.TENANT_ADMIN,
          ),
        );
        expect(await took(w)).toBe("186.00/10.00/10.00/166.00");
      },
      T,
    );

    it(
      "195.00 off the order, bills of 5, the second to 19.00 gives way, voided and billed again: the bills still come to the order",
      async () => {
        const w = await billed({ lines: [A, OTHER], off: 195 }, [[5, 1], [5]], led);
        await w.page(1, { unitPrice: 19 });
        const was = await w.amounts();
        await w.voidAt(1);
        await w.bill(5);
        expect(await twice(w)).toBe(was);
        const sum = (await w.list()).reduce((n, i) => n + Number(i.total), 0);
        expect([was, money(sum), money((await w.order()).total)]).toEqual([
          "95.00 + 94.04",
          "1.04",
          "1.04",
        ]);
      },
      T,
    );

    it.each([
      [190, "0.00"],
      [185, "0.00"],
    ])(
      "beside %s off the order, a bill of 6 to 19.00: the order never comes to less than 0.00",
      async (off, want) => {
        const w = await billed({ lines: [A], off }, [[6]], led);
        const seen: string[] = [];
        for (const save of [
          () => w.page(0, { unitPrice: 19 }),
          () => w.page(0),
          () => w.bill(4),
          () => w.page(1),
        ]) {
          await save();
          seen.push(money((await w.order()).total));
        }
        // switch off, a part bill's price stays on the bill
        expect(seen).toEqual(
          led ? Array(4).fill(want) : seen.map((n) => (off === 190 ? "0.00" : n)),
        );
      },
      T,
    );
  });

  /** Old lines nobody recorded a discount of: never further from right than live. */
  describe("an old line whose discount nobody recorded", () => {
    const old = async (opt: Opt, bills: number[][]) => {
      const w = await billed(opt, bills);
      await w.p.orderItem.updateMany({ where: w.where, data: { lineDiscount: null } });
      const none = { discount: 0, lineDiscount: null };
      await w.p.invoiceItem.updateMany({ where: { tenantId: w.tenantId }, data: none });
      return w;
    };
    it(
      "10 at 20.00 and 1 free, less 30.00, billed 10 + 1, 20.00 typed on the order, the 10 voided and billed again: 180.00 as live",
      async () => {
        const line = { ...A, qty: 11, less: 30, line: { promoFreeUnits: 1 } };
        const w = await old({ lines: [line] }, [[10], [1]]);
        const status = (to: "CONFIRMED" | "DELIVERED") =>
          w.p.order.updateMany({ where: w.where, data: { status: to } });
        await status("CONFIRMED");
        await w.price.order(20);
        await status("DELIVERED");
        await w.voidAt(0);
        await w.bill(10);
        const sum = async () =>
          money((await w.list()).reduce((n, i) => n + Number(i.items[0].subtotal), 0));
        expect(await sum()).toBe("180.00");
        for (const i of [0, 1]) await w.page(i);
        expect(await sum()).toBe("180.00");
      },
      T,
    );
    it.each([18, 19])(
      "10 at 20.00 less 30.00, 170.00 off the order, tax 0.00 at a 10 percent business, voided and billed again, %s.00 on the invoice: no tax, as live",
      async (unitPrice) => {
        const lines = [{ ...A, less: 30 }];
        const w = await old({ lines, off: 170, taxRate: "10" }, [[10]]);
        await w.voidAt(0);
        await w.bill(10);
        expect(await w.total()).toBe("0.00");
        await w.page(0, { unitPrice });
        const left = money(unitPrice * 10 - 170);
        expect(await w.total()).toBe(left);
        await w.page(0);
        expect(await w.total()).toBe(left);
      },
      T,
    );
  });

  /** An order line lowered under what is billed: the first draft keeps its own quantity at the line's
   * price, the next takes what the line has left (the save puts a sent one back to draft). The same after plain saves. */
  it.each([
    ["the 4 sent, no discount", 0, true, "120.00 + 40.00 of 160.00"],
    ["the 4 sent, less 10.00 (W-3856: 114.00 + 36.00)", 10, true, "120.00 + 40.00 of 160.00"],
    ["both drafts, no discount", 0, false, "120.00 + 40.00 of 160.00"],
  ])(
    "10 at 20.00 billed 6 + 4, %s, the order to 8",
    async (_name, less, sent, want) => {
      const w = await billed({ lines: [{ ...A, less }] }, [[6], [4]]);
      await w.p.order.updateMany({ where: w.where, data: { status: "CONFIRMED" } });
      if (sent) {
        const { id } = (await w.list())[1];
        await w.p.invoice.update({ where: { id }, data: { status: "SENT" } });
      }
      const seen: string[] = [];
      for (const save of [() => w.edit({ A: { qty: 8 } }), () => w.page(0), () => w.page(0)]) {
        await save();
        await w.p.order.updateMany({ where: w.where, data: { status: "DELIVERED" } }); // a draft's page opens then
        seen.push(`${await w.amounts()} of ${await w.line()}`);
      }
      expect(seen).toEqual([want, want, want]);
    },
    T,
  );

  it(
    "10 percent tax, 190.00 off an order of 190.00, a bill of 6 to 21.00, then the other 4: 11.00 on both",
    async () => {
      const w = await billed({ lines: [A], off: 190, taxRate: "10" }, [[6]], true);
      await w.page(0, { unitPrice: 21 });
      await w.bill(4);
      for (const again of [false, true]) {
        if (again) for (const i of [0, 1]) await w.page(i);
        const bills = (await w.list()).reduce((n, i) => n + Number(i.total), 0);
        expect([money(bills), money((await w.order()).total)]).toEqual(["11.00", "11.00"]);
      }
    },
    T,
  );
});
