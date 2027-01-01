/** W-3647: the bill of a whole line records its discount; a line billed in parts is as before (W-3856). Real Postgres. */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { prorateLineSubtotal } from "@routeflow/pricing";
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

  /** What a save leaves: every bill's amount of A, its order line and the order. */
  const seen = async (w: Bills) =>
    `${await w.amounts()} | line ${await w.line()} | order ${money((await w.order()).total)}`;
  /** The order's own page, open again: its delivery undone for the save. */
  const onOrder = async (w: Bills, change: any) => {
    await w.p.order.updateMany({ where: w.where, data: { status: "CONFIRMED" } });
    await w
      .edit({ A: change })
      .finally(() => w.p.order.updateMany({ where: w.where, data: { status: "DELIVERED" } }));
  };
  const send = async (w: Bills, index: number) => {
    const { id } = (await w.list())[index];
    await w.p.invoice.update({ where: { id }, data: { status: "SENT" } });
  };
  const memo = async (w: Bills) => {
    const [i] = await w.list();
    const own = { tenantId: w.tenantId };
    const items = { create: [{ ...own, invoiceItemId: i.items[0].id, amount: 5, qty: 1 }] };
    const creditNoteNumber = `CN-${w.tenantId.slice(0, 8)}`;
    const data = { ...own, customerId: w.customer.id, invoiceId: i.id, creditNoteNumber };
    await w.p.creditNote.create({ data: { ...data, amount: 5, status: "ISSUED", items } });
  };
  const arrived = async (w: Bills, quantityDelivered: number) => {
    const { id: orderId, lineItems } = await w.order();
    const at = { tenantId: w.tenantId, orderId, orderItemId: lineItems[0].id };
    const data = { ...at, type: "PARTIAL" as const, quantityDelivered };
    await w.p.deliveryMutation.create({ data });
    const how = { basis: "delivered" as const };
    await w.run(() => all.h.invoicesService.reconcileOrderDraftInvoice(orderId, how));
  };

  /**
   * 10 x 20.00 less 10.00. Every figure here is the one this file gives on the code before W-3647, but for the names with
   * "W-3647": there the line's discount was lost.
   */
  describe("from its first part bill, or a void one, a line is as before", () => {
    const PARTS: Array<[string, number[], (w: Bills) => Promise<unknown>, string, string?]> = [
      [
        "bills of 6 and 4",
        [6, 4],
        async () => undefined,
        "114.00 + 76.00 | line 190.00 | order 190.00",
      ],
      [
        "the 6 to 18.00 on its page",
        [6, 4],
        (w) => w.page(0, { unitPrice: 18 }),
        "108.00 + 76.00 | line 184.00 | order 184.00",
      ],
      [
        "the 4 to 18.00 by Adjust prices",
        [6, 4],
        (w) => w.adjust(18, { index: 1 }),
        "114.00 + 72.00 | line 186.00 | order 186.00",
      ],
      [
        "18.00 on the order",
        [6, 4],
        (w) => onOrder(w, { unitPrice: 18 }),
        "108.00 + 72.00 | line 180.00 | order 180.00",
        "refused 409: 114.00 + 76.00 | line 190.00 | order 190.00",
      ],
      [
        "the order's count to 8",
        [6, 4],
        (w) => onOrder(w, { qty: 8 }),
        "120.00 + 40.00 | line 160.00 | order 160.00",
        "refused 409: 114.00 + 76.00 | line 190.00 | order 190.00",
      ],
      [
        "a note on the order",
        [6, 4],
        (w) => onOrder(w, { notes: "ring twice" }),
        "120.00 + 80.00 | line 200.00 | order 200.00",
        "refused 409: 114.00 + 76.00 | line 190.00 | order 190.00",
      ],
      [
        "the 6 cut to 5",
        [6, 4],
        (w) => w.page(0, { qty: 5 }),
        "100.00 + 76.00 | line 190.00 | order 190.00",
      ],
      [
        "the 4 cut to 1 and the last 3 billed",
        [6, 4],
        async (w) => {
          await w.page(1, { qty: 1 });
          await w.bill(3);
        },
        "114.00 + 20.00 + 57.00 | line 190.00 | order 190.00",
      ],
      ["the 6 voided", [6, 4], (w) => w.voidAt(0), "76.00 | line 190.00 | order 190.00"],
      [
        "the 6 voided and billed again",
        [6, 4],
        async (w) => {
          await w.voidAt(0);
          await w.bill(6);
        },
        "76.00 + 114.00 | line 190.00 | order 190.00",
      ],
      [
        "8.00 typed on the 6",
        [6, 4],
        (w) => w.page(0, { discount: 8 }),
        "112.00 + 76.00 | line 188.00 | order 188.00",
      ],
      [
        "8.00 typed on the 6 before the 4 is billed",
        [6],
        async (w) => {
          await w.page(0, { discount: 8 });
          await w.bill(4);
        },
        "112.00 + 76.00 | line 190.00 | order 190.00",
        "112.00 + 74.67 | line 186.67 | order 186.67",
      ],
      [
        "a credit memo on the 6, then 18.00 on the 4's page",
        [6, 4],
        async (w) => {
          await memo(w);
          await w.page(1, { unitPrice: 18 });
        },
        "114.00 + 72.00 | line 186.00 | order 186.00",
      ],
      [
        "a whole bill voided and made again, then 18.00 on the order",
        [10],
        async (w) => {
          await w.voidAt(0);
          await w.bill(10);
          await onOrder(w, { unitPrice: 18 });
        },
        "180.00 | line 180.00 | order 180.00",
      ],
      [
        "a whole bill voided, 6 billed, 5.00 typed on it, the 4",
        [10],
        async (w) => {
          await w.voidAt(0);
          await w.bill(6);
          await w.page(0, { discount: 5 });
          await w.bill(4);
        },
        "115.00 + 76.00 | line 190.00 | order 190.00",
        "115.00 + 76.67 | line 191.67 | order 191.67",
      ],
      [
        "a whole draft, 6 of 10 arrive",
        [10],
        (w) => arrived(w, 6),
        "114.00 | line 190.00 | order 190.00",
      ],
      [
        "the same, then 18.00 on its page",
        [10],
        async (w) => {
          await arrived(w, 6);
          await w.page(0, { unitPrice: 18 });
        },
        "108.00 | line 108.00 | order 108.00",
      ],
      [
        "W-3647: 10 sent, the order to 12: its bill follows, less the 10.00 (240.00 before)",
        [10],
        async (w) => {
          await send(w, 0);
          await onOrder(w, { qty: 12 });
        },
        "230.00 | line 230.00 | order 230.00",
      ],
      [
        "W-3647: 10 sent, its line at 12 and 230.00, the last 2 billed: the line doesn't move (38.33 before)",
        [10],
        async (w) => {
          await send(w, 0);
          await w.p.orderItem.updateMany({ where: w.where, data: { qty: 12, subtotal: 230 } });
          await w.bill(2);
        },
        "190.00 + 40.00 | line 230.00 | order 190.00",
      ],
      [
        "240.00 after a void, 8 billed, cut to 4 at 18.00, the last 6: 6/10 of the line (W-3856: 148.00)",
        [10],
        async (w) => {
          await w.voidAt(0);
          const data = { unitPrice: 25, subtotal: 240 };
          await w.p.orderItem.updateMany({ where: w.where, data });
          await w.bill(8);
          await w.page(0, { unitPrice: 18, qty: 7, discount: 0 });
          await w.page(0, { qty: 4 });
          await w.bill(6);
        },
        "72.00 + 144.00 | line 240.00 | order 190.00",
        "72.00 + 108.00 | line 180.00 | order 180.00",
      ],
      // W-3856 cures both: the order says 220.00 and 186.00
      [
        "5 and 5, one to 25.00 by Adjust prices, voided and billed again",
        [5, 5],
        async (w) => {
          await w.adjust(25, { index: 1 });
          await w.voidAt(1);
          await w.bill(5);
        },
        "95.00 + 110.00 | line 220.00 | order 220.00",
      ],
      [
        "the 4 to 18.00, cut to 1, and the last 3 billed",
        [6, 4],
        async (w) => {
          await w.page(1, { unitPrice: 18 });
          await w.page(1, { qty: 1 });
          await w.bill(3);
        },
        "114.00 + 18.00 + 55.80 | line 186.00 | order 186.00",
      ],
    ];
    it.each(PARTS.flatMap(([name, ...row]) => [true, false].map((led) => ({ name, led, row }))))(
      "$name (invoice edits move stock: $led)",
      async ({ led, row: [bills, act, want, wantLed = want] }) => {
        const w = await billed(
          ONE,
          (bills as number[]).map((n) => [n]),
          led,
        );
        const refused = await (act as any)(w).then(
          () => "",
          (e: any) => `refused ${e.status}: `,
        );
        expect(`${refused}${await seen(w)}`).toBe(led ? wantLed : want);
      },
      T,
    );
  });

  describe.each([true, false])(
    "10 x 20.00 less 30.00, billed whole, voided and billed again (invoice edits move stock: %s)",
    (led) => {
      const less30: Opt = { lines: [{ ...A, less: 30 }] };
      const again = async () => {
        const w = await billed(less30, [[10]], led);
        await w.voidAt(0);
        await w.bill(10);
        return w;
      };
      it.each<[string, (w: Bills) => Promise<unknown>, string]>([
        ["nothing typed: the box shows the 30.00", async () => undefined, "170.00 less 30.00"],
        ["0.00 typed", (w) => w.page(0, { discount: 0 }), "200.00 less 0.00"],
        ["to 2.00 on its page", (w) => w.page(0, { unitPrice: 2 }), "0.00 less 20.00"],
        ["to 2.00 by Adjust prices", (w) => w.adjust(2), "0.00 less 20.00"],
        ["1 piece at 18.00", (w) => w.page(0, { qty: 1, unitPrice: 18 }), "0.00 less 18.00"],
      ])(
        "%s",
        async (_name, act, want) => {
          const w = await again();
          await act(w);
          const [row] = (await w.list())[0].items;
          expect(`${money(row.subtotal)} less ${money(row.discount)}`).toBe(want);
        },
        T,
      );
    },
  );

  /** Every bill from before the column, and a whole line billed again after a void, records no discount in full. */
  describe("10 x 20.00 less 10.00 on a bill that records none: 0.50, saved again, and back to 20.00", () => {
    const STARTS: Record<string, (w: Bills) => Promise<unknown>> = {
      "an old bill": async (w) => {
        const data = { lineDiscount: null };
        await w.p.orderItem.updateMany({ where: w.where, data });
        await w.p.invoiceItem.updateMany({ where: w.where, data });
      },
      "billed, voided and billed again": async (w) => {
        await w.voidAt(0);
        await w.bill(10);
      },
      "an old bill, voided and billed again": async (w) => {
        await STARTS["an old bill"](w);
        await w.voidAt(0);
        await w.bill(10);
      },
    };
    const ways = Object.keys(STARTS).flatMap((start) =>
      (["page", "adjust"] as const).flatMap((down) =>
        (["page", "adjust"] as const).flatMap((up) =>
          [true, false].map((led) => ({ start, down, up, led })),
        ),
      ),
    );
    it.each(ways)(
      "$start, down by $down, up by $up: 190.00, and the box shows 10.00 all along (invoice edits move stock: $led)",
      async ({ start, down, up, led }) => {
        const w = await billed(ONE, [[10]], led);
        await STARTS[start](w);
        const got: string[] = [];
        const look = async () => {
          const [row] = (await w.list())[0].items;
          const box = money(row.lineDiscount ?? row.discount);
          got.push(`box ${box}: ${await seen(w)}`);
        };
        await look();
        for (const save of [() => w.price[down](0.5), () => w.page(0), () => w.price[up](20)])
          await save().then(look);
        const whole = "box 10.00: 190.00 | line 190.00 | order 190.00";
        const none = "box 10.00: 0.00 | line 0.00 | order 0.00";
        expect(got).toEqual([whole, none, none, whole]);
      },
      T,
    );

    it.each([true, false])(
      "an old bill, voided while it is at 0.50 and billed again: still 10.00 in the box (invoice edits move stock: %s)",
      async (led) => {
        const w = await billed(ONE, [[10]], led);
        await STARTS["an old bill"](w);
        await w.page(0, { unitPrice: 0.5 });
        await w.voidAt(0);
        await w.bill(10);
        expect(await seen(w)).toBe("0.00 | line 0.00 | order 0.00");
        await w.page(0, { unitPrice: 20 });
        expect(await seen(w)).toBe("190.00 | line 190.00 | order 190.00");
      },
      T,
    );

    it(
      "an old bill, down and back on the order; then 4.00 typed at 0.50: 196.00",
      async () => {
        const w = await billed(ONE, [[10]]);
        await STARTS["an old bill"](w);
        await onOrder(w, { unitPrice: 0.5 });
        await onOrder(w, { unitPrice: 20 });
        expect(await seen(w)).toBe("190.00 | line 190.00 | order 190.00");
        await w.page(0, { unitPrice: 0.5 });
        await w.page(0, { discount: 4 });
        await w.page(0, { unitPrice: 20 });
        expect(await seen(w)).toBe("196.00 | line 196.00 | order 196.00");
      },
      T,
    );

    it.each([true, false])(
      "8.00 typed on a part bill, 0.50 and back: 112.00 again (invoice edits move stock: %s)",
      async (led) => {
        const w = await billed(ONE, [[6], [4]], led);
        await w.page(0, { discount: 8 });
        await w.page(0, { unitPrice: 0.5 });
        await w.page(0, { unitPrice: 20 });
        expect(await seen(w)).toBe("112.00 + 76.00 | line 188.00 | order 188.00");
      },
      T,
    );
  });

  describe("10 x 20.00 less 10.00", () => {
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

    it(
      "J an old whole bill that recorded no discount, the order's price to 18.00",
      async () => {
        const w = await billed(ONE, [[10]]);
        await w.p.orderItem.updateMany({ where: w.where, data: { lineDiscount: null } });
        const none = { discount: 0, lineDiscount: null };
        await w.p.invoiceItem.updateMany({ where: { tenantId: w.tenantId }, data: none });
        await w.price.order(18);
        expect(await seen(w)).toBe("180.00 | line 180.00 | order 180.00");
      },
      T,
    );

    it(
      "the Split window shows what the bill gets: beside a part, and for what a line billed whole grew by",
      async () => {
        const shown = async (w: Bills, billQty: number) => {
          const order = await w.order();
          await attachToBill(w.p, [order], "TENANT_ADMIN", all.h.orders.featureConfig);
          const { qty, invoicedQty, subtotal, toShare } = order.lineItems[0];
          const share = Number(toShare ?? subtotal);
          return money(prorateLineSubtotal(share, billQty, +qty, 0, 1, +invoicedQty));
        };
        const part = await billed(ONE, [[6]]);
        const grown = await billed(ONE, [[10]]);
        await send(grown, 0);
        const raised = { qty: 12, subtotal: 230 };
        await grown.p.orderItem.updateMany({ where: grown.where, data: raised });
        const window = [await shown(part, 4), await shown(grown, 2)];
        await part.bill(4);
        await grown.bill(2);
        expect(window).toEqual(["76.00", "40.00"]);
        expect([await part.amounts(), await grown.amounts()]).toEqual([
          "114.00 + 76.00",
          "190.00 + 40.00",
        ]);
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
});
