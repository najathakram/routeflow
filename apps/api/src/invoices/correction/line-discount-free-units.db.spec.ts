/** W-3856: a line with free units keeps its discount when its price or count changes on the order. Real Postgres. */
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
import {
  lineDiscountWorlds,
  type Line,
  type Opt,
  type World,
} from "../../../test/line-discount-worlds";

const T = 120_000;
/** 12 boxes, 2 of them free, 35.00 less 10.00: 340.00. */
const FREE: Line = {
  qty: 120,
  price: 35,
  less: 10,
  line: { boxes: 12, pieces: 0, unitsPerBox: 10, promoFreeUnits: 2 },
  product: { unitsPerBox: 10 },
};
/** The same in pieces. */
const PIECES: Line = { qty: 12, price: 35, less: 10, line: { promoFreeUnits: 2 } };
/** The order page's answer on a sale billed in two parts. */
const REVIEW = "409 ORDER_INVOICES_NEED_REVIEW";
type Bill = "no bill" | "draft" | "sent";

describeDb("W-3856: free units and a line's discount", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, T);
  afterAll(async () => all?.close(), T);

  const at = async (bill: Bill, o: Opt = {}) => {
    const w = await all.world(bill === "no bill" ? "NO_BILL" : "UNDELIVERED", {
      lines: [FREE],
      ...o,
    });
    const where = { tenantId: w.tenantId };
    if (bill !== "no bill") await w.record((await w.order()).id);
    if (bill === "sent") {
      await w.p.invoice.updateMany({ where, data: { status: "SENT" } });
      await w.p.order.updateMany({ where, data: { status: "DELIVERED" } });
    }
    return w;
  };
  const n = (v: unknown) => Number(v ?? 0);
  /** Each order line "amount less its recorded discount, free units", the order's total and every live invoice's. */
  const seen = async (w: World) => {
    const o = await w.order();
    const invoices = await w.p.invoice.findMany({
      where: { tenantId: w.tenantId, status: { not: "VOID" } },
      orderBy: { createdAt: "asc" },
    });
    const lines = [...o.lineItems]
      .sort((a: any, b: any) => a.position - b.position)
      .map((l: any) => `${n(l.subtotal)} less ${n(l.lineDiscount)}, ${n(l.promoFreeUnits)} free`);
    return [lines.join("; "), n(o.total), ...invoices.map((i: any) => n(i.total))].join(" | ");
  };
  /** A save on the order page: it sends a boxed line's boxes and pieces. */
  const boxes = (count: number) => ({ qty: count * 10, boxes: count, pieces: 0 });
  const page = async (w: World, change: object, who?: any) => {
    await w.edit({ A: change }, who);
    const now = await seen(w);
    await w.edit({ A: {} }, who);
    expect(await seen(w)).toBe(now); // a second plain save moves nothing
    return now;
  };
  const withBill = (figure: string, total: number, bill: Bill) =>
    [figure, total, ...(bill === "no bill" ? [] : [total])].join(" | ");

  describe.each<Bill>(["no bill", "draft", "sent"])("the order page, %s", (bill) => {
    it.each<[string, Line, object, string, number]>([
      ["price 30.00", FREE, { ...boxes(12), unitPrice: 30 }, "350 less 10, 0 free", 350],
      ["13 boxes", FREE, boxes(13), "375 less 10, 2 free", 375],
      ["a note", FREE, { ...boxes(12), notes: "call" }, "340 less 10, 2 free", 340],
      ["worth less than it", FREE, { ...boxes(12), unitPrice: 0.5 }, "0 less 10, 0 free", 0],
      ["pieces, price 30.00", PIECES, { unitPrice: 30 }, "350 less 10, 0 free", 350],
      ["pieces, 13", PIECES, { qty: 13 }, "375 less 10, 2 free", 375],
    ])(
      "%s",
      async (_what, line, change, figure, total) => {
        const w = await at(bill, { lines: [line] });
        // a delivered line's count is refused here, as on master
        if (bill === "sent" && total === 375)
          await expect(page(w, change)).rejects.toMatchObject({
            response: { code: "LINE_ALREADY_DELIVERED" },
          });
        else expect(await page(w, change)).toBe(withBill(figure, total, bill));
      },
      T,
    );
  });

  it.each<[string, Opt, object, string]>([
    [
      "20.00 off the order, price 30.00",
      { off: 20 },
      { ...boxes(12), unitPrice: 30 },
      "350 less 10, 0 free | 330 | 330",
    ],
    ["20.00 off the order, 13 boxes", { off: 20 }, boxes(13), "375 less 10, 2 free | 355 | 355"],
    [
      "the order's 360.00 leaves the line no room for its discount",
      { off: 340 },
      { ...boxes(12), unitPrice: 29 },
      "340 less 10, 0 free | 0 | 0",
    ],
    [
      "tax of 10 percent",
      { taxRate: "10" },
      { ...boxes(12), unitPrice: 30 },
      "350 less 10, 0 free | 385 | 385",
    ],
  ])(
    "the order page, a draft, %s",
    async (_what, o, change, want) => {
      const w = await at("draft", o);
      expect(await page(w, change)).toBe(want);
    },
    T,
  );

  it(
    "the customer's list, 13 boxes",
    async () => {
      const w = await at("no bill");
      await w.list({ A: 130 }, "CUSTOMER");
      expect(await seen(w)).toBe("375 less 10, 2 free | 375");
    },
    T,
  );

  it(
    "a promotion works the free units out again, on two lines of one product",
    async () => {
      const inner = all.h.orders.promotionsService;
      const promo = { id: "p", type: "BUY_N_GET_M", value: 1, minQty: 5, scope: "ALL" };
      all.h.orders.promotionsService = { activeForCatalog: async () => [promo] };
      try {
        const w = await at("draft", { lines: [FREE, { ...FREE }] });
        const [a, b] = w.products;
        const moved = { where: { productId: b.id }, data: { productId: a.id } };
        await w.p.orderItem.updateMany(moved);
        await w.p.invoiceItem.updateMany(moved);
        const o = await w.order();
        const { id } = o.lineItems.find((l: any) => l.position === 0);
        const edit = (items: object[]) =>
          w.run(() =>
            all.h.orders.updateOrderItems(
              o.id,
              { items, ackSentRevert: true },
              w.users.TENANT_ADMIN,
            ),
          );
        await edit([{ id, ...boxes(18) }]);
        expect(await seen(w)).toBe("445 less 10, 5 free; 410 less 10, 0 free | 855 | 855");
      } finally {
        all.h.orders.promotionsService = inner;
      }
    },
    T,
  );

  it(
    "the first bill of all of it keeps it, and the order's price moves both",
    async () => {
      const w = await at("no bill");
      await w.part(120);
      expect(await seen(w)).toBe("340 less 10, 2 free | 340 | 340");
      expect(await page(w, { ...boxes(12), unitPrice: 30 })).toBe(
        "350 less 10, 0 free | 350 | 350",
      );
    },
    T,
  );

  /** As on master: a price typed on Edit invoice runs over the order, where the free units end; Adjust prices leaves them. */
  it.each<[string, (w: World) => Promise<unknown>, number]>([
    ["the sale's Edit invoice", (w) => w.save({ A: { unitPrice: 30 } }), 350],
    ["Adjust prices", (w) => w.adjust(30), 290],
  ])(
    "%s, price 30.00, as on master",
    async (_what, save, total) => {
      for (const bill of ["draft", "sent"] as const) {
        const w = await at(bill);
        await save(w);
        expect((await seen(w)).split(" | ").slice(1)).toEqual([`${total}`, `${total}`]);
      }
    },
    T,
  );

  /** From its first bill of a part, or a void one, as on master to the cent. */
  const voided = async (w: World) => {
    const { items, payments: _p, id: _i, ...head } = (await w.inv()) as any;
    const rows = items.map(({ id: _r, invoiceId: _v, ...r }: any) => (void [_r, _v], r));
    const gone = { ...head, invoiceNumber: `${head.invoiceNumber}-V`, status: "VOID" };
    void [_p, _i];
    await w.p.invoice.create({ data: { ...gone, items: { create: rows } } });
  };
  it.each<[string, Bill, (w: World) => Promise<unknown>, string, string]>([
    [
      "6 of 12 billed",
      "no bill",
      (w) => w.part(60),
      "360 less 0, 0 free | 360 | 180",
      "385 less 0, 2 free | 385 | 210",
    ],
    ["billed 6 and 6", "no bill", (w) => w.part(60).then(() => w.part(60)), REVIEW, REVIEW],
    [
      "a void bill beside the draft",
      "draft",
      voided,
      "360 less 0, 0 free | 360 | 360",
      "385 less 0, 2 free | 385 | 385",
    ],
  ])(
    "as on master: %s",
    async (_what, bill, start, price, count) => {
      const after: string[] = [];
      for (const change of [{ ...boxes(12), unitPrice: 30 }, boxes(13)]) {
        const w = await at(bill);
        await start(w);
        after.push(await page(w, change).catch((e) => `${e.status} ${e.response?.code}`));
      }
      expect(after).toEqual([price, count]);
    },
    T,
  );
});
