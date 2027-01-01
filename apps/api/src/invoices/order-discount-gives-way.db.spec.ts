jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("x"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { describeDb } from "../common/testing/db-spec";
import {
  lineDiscountWorlds,
  type Opt,
  type State,
  type World,
} from "../../test/line-discount-worlds";

/**
 * W-3453: an order keeps its discount in full, and its total counts it up to what the goods are worth. 10 of A at 15.00,
 * 8 % tax, 100.00 off: 54.00. At 8.00 the goods are worth 80.00 and the sale is 0.00; at 15.00 again it is 54.00.
 * Every step is followed by the order page and the invoice page saved with nothing changed.
 */
const T = 90_000;
const LINE = { qty: 10, price: 15, less: 0 };
const FULL = "54 less 100";

describeDb("an order's discount gives way to its goods (W-3453)", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, T);
  afterAll(async () => all?.close(), T);

  const at = (state: State, o: Opt = {}) => all.world(state, { lines: [LINE], taxRate: "8", ...o });
  const invoices = (w: World) =>
    w.p.invoice.findMany({
      where: { tenantId: w.tenantId, status: { not: "VOID" } },
      orderBy: { createdAt: "asc" },
    });
  /** Total and discount of the order, then of each live invoice. */
  const seen = async (w: World) => {
    const o = await w.order();
    return [
      `${Number(o.total)} less ${Number(o.discountAmount)}`,
      ...(await invoices(w)).map((i: any) => `${Number(i.total)} less ${Number(i.discount)}`),
    ];
  };
  /** The step's figures, and the same after both pages are saved with nothing changed. */
  const holds = async (w: World, want: string[], page = want.length === 2) => {
    expect(await seen(w)).toEqual(want);
    await w.edit({ A: {} });
    expect(await seen(w)).toEqual(want);
    if (!page) return;
    await w.save();
    expect(await seen(w)).toEqual(want);
  };
  const toDraft = async (w: World) => {
    const { id } = await w.inv();
    await w.p.invoice.update({ where: { id }, data: { status: "DRAFT" } });
  };
  const delivered = async (w: World) => {
    const { id } = await w.order();
    await w.p.order.update({ where: { id }, data: { status: "DELIVERED" } });
  };
  /** The invoice saved without its lines, as another program sends it. */
  const headerOnly = async (w: World, header: object, n = 0) => {
    const s = (await invoices(w))[n];
    const dto = { expectedUpdatedAt: s.updatedAt.toISOString(), ...header } as any;
    return w.run(() => all.h.invoicesService.update(s.id, dto, w.users.TENANT_ADMIN));
  };
  const toPrice = (w: World, unitPrice: number, page = "order") =>
    page === "order" ? w.edit({ A: { unitPrice } }) : w.save({ A: { unitPrice } });
  /** What the customer has paid on the invoice, and what is left as account credit. */
  const money = async (w: World) => {
    const own = { where: { tenantId: w.tenantId } };
    const sum = (rows: any[], key: string) => rows.reduce((n, r) => n + Number(r[key]), 0);
    return [
      sum(await w.p.invoicePayment.findMany(own), "amount"),
      sum(await w.p.advancePayment.findMany(own), "balance"),
    ];
  };

  const SWITCHES = [
    ["on", {}],
    ["off", { switchesOff: true }],
  ] as const;

  it.each(SWITCHES)(
    "switches %s: 100.00 typed on the draft of a delivered sale, the price cut on the order and raised again",
    async (_s, o) => {
      const w = await at("SENT", o);
      await toDraft(w);
      await w.save({}, { discount: 100 });
      await holds(w, [FULL, FULL]);
      await toPrice(w, 8);
      await holds(w, ["0 less 100", "0 less 80"]);
      await toPrice(w, 15);
      await holds(w, [FULL, FULL]);
    },
    T,
  );

  it.each(
    SWITCHES.flatMap(([s, o]) => [
      [s, "not billed", "NO_BILL", false, o] as const,
      [s, "undelivered with a draft", "UNDELIVERED", false, o] as const,
      [s, "delivered with a draft", "SENT", true, o] as const,
      [s, "sent", "SENT", false, o] as const,
    ]),
  )(
    "switches %s: the order's own 100.00, %s (%s, draft %s), cut and raised on the order page",
    async (_s, _name, state, draft, o) => {
      const w = await at(state, { off: 100, ...o });
      if (draft) await toDraft(w);
      const bill = (figure: string) => (state === "NO_BILL" ? [] : [figure]);
      await toPrice(w, 8);
      await holds(w, ["0 less 100", ...bill("0 less 80")]);
      await toPrice(w, 15);
      await holds(w, [FULL, ...bill(FULL)]);
    },
    T,
  );

  it.each([54, 20])(
    "sent and %d.00 paid: account credit while the sale is 0.00, and it pays the invoice again",
    async (paid) => {
      const w = await at("SENT", { off: 100 });
      await w.pay(paid);
      await toPrice(w, 8);
      await holds(w, ["0 less 100", "0 less 80"]);
      expect((await money(w))[1]).toBe(paid);
      await toPrice(w, 15);
      await holds(w, [FULL, FULL]);
      expect(await money(w)).toEqual([paid, 0]);
    },
    T,
  );

  it.each([
    ["undelivered with a draft", "UNDELIVERED", false],
    ["delivered with a draft", "SENT", true],
    ["sent", "SENT", false],
  ] as const)(
    "%s (%s, draft %s): only shipping 5.00 typed on the invoice while the sale is 0.00, then the price raised",
    async (_name, state, draft) => {
      const w = await at(state, { off: 100 });
      if (draft) await toDraft(w);
      await toPrice(w, 8);
      await w.save({}, { shippingFee: 5 });
      await holds(w, ["5 less 100", "5 less 80"]);
      await toPrice(w, 15);
      await holds(w, ["59 less 100", "59 less 100"]);
    },
    T,
  );

  it.each([
    ["undelivered with a draft", "UNDELIVERED", 0],
    ["undelivered with a draft", "UNDELIVERED", 10],
    ["sent", "SENT", 0],
    ["sent", "SENT", 10],
  ] as const)(
    "%s (%s): an older invoice has its whole 550.00 off and its order only %d.00; only shipping 5.00 typed: 5.00 on both",
    async (_name, state, off) => {
      const w = await all.world(state, {
        lines: [
          { qty: 10, price: 50, less: 0 },
          { qty: 5, price: 10, less: 0 },
        ],
        taxRate: "8.25",
        off,
      });
      const data = { discount: 550, taxAmount: 0, total: 0 };
      await w.p.invoice.update({ where: { id: (await w.inv()).id }, data });
      await w.save({}, { shippingFee: 5 });
      await holds(w, ["5 less 550", "5 less 550"]);
    },
    T,
  );

  it(
    "50.00 off on 30.00 of goods, only shipping 5.00 typed on the invoice: the order keeps its 50.00, all of it back with the goods",
    async () => {
      const w = await at("SENT", { off: 50 });
      await toPrice(w, 3);
      await w.save({}, { shippingFee: 5 });
      await holds(w, ["5 less 50", "5 less 30"]);
      await toPrice(w, 15);
      await holds(w, ["113 less 50", "113 less 50"]);
    },
    T,
  );

  it(
    "only shipping 5.00 on a save without the lines: the order keeps its 100.00 beside an invoice that shows 80.00",
    async () => {
      const w = await at("SENT", { off: 100 });
      await toDraft(w);
      await toPrice(w, 8);
      await headerOnly(w, { shippingFee: 5 });
      await holds(w, ["5 less 100", "5 less 80"]);
    },
    T,
  );

  it(
    "the same beside an older draft that shows 5.00 of the order's 20.00",
    async () => {
      const w = await at("SENT", { off: 20 });
      await toDraft(w);
      const { id } = await w.inv();
      await w.p.invoice.update({
        where: { id },
        data: { discount: 5, taxAmount: 11.6, total: 156.6 },
      });
      await headerOnly(w, { shippingFee: 5 });
      expect(await seen(w)).toEqual(["161.6 less 20", "161.6 less 5"]);
      await headerOnly(w, { shippingFee: 5 });
      await w.edit({ A: {} });
      expect((await seen(w))[0]).toMatch(/ less 20$/);
    },
    T,
  );

  it.each(["order", "invoice"])(
    "billed only after the cut, then raised on the %s page",
    async (page) => {
      const w = await at("NO_BILL", { off: 100 });
      await toPrice(w, 8);
      await w.part(10);
      if (page === "invoice") await delivered(w);
      await holds(w, ["0 less 100", "0 less 80"]);
      await toPrice(w, 15, page);
      await holds(w, [FULL, FULL]);
    },
    T,
  );

  it(
    "billed in parts: 5 of 10 billed, cut to 6, back to 10, the rest billed, then both cut and raised",
    async () => {
      const w = await at("NO_BILL", { off: 100 });
      await w.part(5);
      await w.edit({ A: { qty: 6 } });
      await holds(w, ["0 less 100", "0 less 75"], false); // its page opens after delivery
      await w.edit({ A: { qty: 10 } });
      await holds(w, [FULL, "0 less 75"], false);
      await w.part(5);
      await holds(w, [FULL, "0 less 75", "54 less 25"]);
      await toPrice(w, 8);
      await holds(w, ["0 less 100", "0 less 40", "0 less 40"]);
      await toPrice(w, 15);
      await holds(w, [FULL, "0 less 75", "54 less 25"]);
    },
    T,
  );

  it(
    "a line with 10.00 off of its own: 43.20 again, and the line has its 10.00 again",
    async () => {
      const w = await at("UNDELIVERED", { lines: [{ ...LINE, less: 10 }], off: 100 });
      await toPrice(w, 8);
      await holds(w, ["0 less 100", "0 less 80"]);
      await toPrice(w, 15);
      await holds(w, ["43.2 less 100", "43.2 less 100"]);
      const [line] = (await w.inv()).items;
      expect([Number(line.discount), Number(line.subtotal)]).toEqual([10, 140]);
    },
    T,
  );

  it(
    "an order from before 2026-12-09, whose discount comes off after tax: the tax stays to pay",
    async () => {
      const w = await at("NO_BILL", { off: 100 });
      const { id } = await w.order();
      const data = { createdAt: new Date("2026-06-01T00:00:00Z"), tax: 12, total: 62 };
      await w.p.order.update({ where: { id }, data });
      await w.part(10);
      await toPrice(w, 8);
      await holds(w, ["6.4 less 100", "6.4 less 80"]);
      await toPrice(w, 15);
      await holds(w, ["62 less 100", "62 less 100"]);
    },
    T,
  );

  it.each([
    ["the page", (w: World, h: object) => w.save({}, h)],
    ["a save without the lines", (w: World, h: object) => headerOnly(w, h)],
  ])(
    "delivered with a draft, 20.00 off typed on %s: the order has it beside a new price, and loses it at 0",
    async (_door, type) => {
      const w = await all.world("SENT", {
        lines: [
          { qty: 10, price: 50, less: 0 },
          { qty: 5, price: 10, less: 0 },
        ],
        taxRate: "8.25",
      });
      await toDraft(w);
      await type(w, { discount: 20 });
      await holds(w, ["573.73 less 20", "573.73 less 20"]);
      await toPrice(w, 48);
      await holds(w, ["552.08 less 20", "552.08 less 20"]);
      await type(w, { discount: 0 });
      await holds(w, ["573.73 less 0", "573.73 less 0"]);
    },
    T,
  );

  it(
    "20.00 and then 10.00 typed on the two drafts of one order: its discount is their sum",
    async () => {
      const w = await all.world("NO_BILL", { lines: [{ qty: 10, price: 50, less: 0 }] });
      await w.part(5);
      await w.part(5);
      await delivered(w);
      const type = (n: number, discount: number) => headerOnly(w, { discount }, n);
      await type(0, 20);
      expect(await seen(w)).toEqual(["480 less 20", "230 less 20", "250 less 0"]);
      await type(1, 10);
      const both = ["470 less 30", "230 less 20", "240 less 10"];
      expect(await seen(w)).toEqual(both);
      // the order page is refused while two invoices bill one line, as before: each invoice is saved again instead
      await type(0, 20);
      await type(1, 10);
      expect(await seen(w)).toEqual(both);
    },
    T,
  );

  it.each(["sent", "draft"])(
    "more off than the goods on a %s invoice's own page, typed or by a lower price, is refused as before",
    async (status) => {
      const w = await at("SENT", { off: 100 });
      if (status === "draft") await toDraft(w);
      await expect(w.save({}, { discount: 150.01 })).rejects.toThrow();
      await expect(toPrice(w, 8, "invoice")).rejects.toThrow();
      await holds(w, [FULL, FULL]);
    },
    T,
  );
});
