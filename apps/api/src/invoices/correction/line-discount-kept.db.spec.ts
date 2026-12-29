/** W-3647: every save of a sale keeps each line's own discount, on the invoice and on its order. Real Postgres. */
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
  ONE,
  type Opt,
  type State,
  type World,
} from "./testing/line-discount-world";

describeDb("W-3647: a line keeps its discount", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  const world = (state: State, o?: Opt) => all.world(state, o);
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, 120_000);
  afterAll(() => all?.close(), 600_000);

  const price = (unitPrice: number) => ({ A: { unitPrice } });
  /** Three back at the shop needs an answer on a delivered sale. */
  const cameBack = async (w: World, state: State) => {
    if (state !== "SENT") return {};
    const { id } = (await w.order()).lineItems.find((l: any) => l.productId === w.products[0].id);
    return { shippedLines: [{ orderItemId: id, answer: "CAME_BACK" }] };
  };
  const REST = "B 5x10 less 5 = 45";
  const bare = (l: string) => l.replace(/ less [\d.]+/, "");
  const T = 120_000;

  describe.each(["SENT", "UNDELIVERED"] as const)("%s sale, on the invoice page", (state) => {
    it.each([
      ["T1 price 18.00", { unitPrice: 18 }, "A 10x18 less 10 = 170", 215],
      ["T3 9 of 10", { qty: 9 }, "A 9x20 less 10 = 170", 215],
      ["T4 a note only", { notes: "hello" }, "A 10x20 less 10 = 190", 235],
      ["T6 price 0.50", { unitPrice: 0.5 }, "A 10x0.5 less 5 = 0", 45],
    ])(
      "%s",
      async (_name, change: any, line, total) => {
        const w = await world(state);
        const header = change.qty ? await cameBack(w, state) : {};
        expect(await w.preview({ A: change }, header)).toMatchObject({
          after: total,
          refuse: null,
        });
        const saved = await w.save({ A: change }, header);
        expect(saved.notice ?? "").toMatch(change.unitPrice === 0.5 ? /\$5\.00 for now/ : /^$/);
        expect(await w.show()).toMatchObject({
          total,
          invoice: [line, REST],
          order: [bare(line), bare(REST)],
          orderTotal: total,
        });
      },
      T,
    );

    /** Prices of A one after the other: the total after each. */
    it.each([
      ["T2 18.00 and back", {}, [18, 20], [215, 235]],
      ["0.50 and back", ONE, [0.5, 20], [0, 190]],
      // one line alone at 0.00 is refused on a sent invoice, on master too (ZERO_TOTAL)
      ["0.00 and back", {}, [0, 20], [45, 235]],
      ["0.50, 0.40 and back", ONE, [0.5, 0.4, 20], [0, 0, 190]],
      ["A15 1.50 beside 8.00 off the order, and back", { ...ONE, off: 8 }, [1.5, 20], [0, 182]],
    ])(
      "%s",
      async (_name, o: Opt, prices: number[], totals: number[]) => {
        const w = await world(state, o);
        const seen: number[] = [];
        for (const [i, to] of prices.entries()) {
          expect(await w.preview(price(to))).toMatchObject({ after: totals[i], refuse: null });
          await w.save(price(to));
          const now = await w.show();
          expect(now.orderTotal).toBe(now.total);
          seen.push(now.total);
        }
        expect(seen).toEqual(totals);
        expect((await w.show()).invoice[0]).toBe("A 10x20 less 10 = 190");
      },
      T,
    );

    it(
      "A15 the lines give way to the order's discount, and the other line edited keeps both right",
      async () => {
        const w = await world(state, {
          lines: [
            { qty: 10, price: 1, less: 5 },
            { qty: 5, price: 10, less: 5 },
          ],
          off: 8,
        });
        await w.save({ B: { unitPrice: 1.2 } }); // goods 5.00 + 1.00, 8.00 off
        expect(await w.show()).toMatchObject({ total: 0, orderTotal: 0 });
        await w.save({ B: { unitPrice: 10 } });
        expect(await w.show()).toMatchObject({
          total: 42,
          invoice: ["A 10x1 less 5 = 5", REST],
        });
      },
      T,
    );

    it(
      "an order note between, and the same save twice",
      async () => {
        const w = await world(state, ONE);
        await w.save(price(0.5));
        await w.save(price(0.5));
        await w.run(async () =>
          all.h.orders.updateOrderItems(
            (await w.order()).id,
            { items: [], orderNotes: "call first" },
            w.users.TENANT_ADMIN,
          ),
        );
        await w.save(price(20));
        expect(await w.show()).toMatchObject({ total: 190, orderTotal: 190 });
      },
      T,
    );

    // the page of a sale leaves the discount out; one open since before this change sends the recorded 0
    it.each([undefined, 0])(
      "T5 an old row recorded 0, the page sends %s",
      async (discount) => {
        const w = await world(state);
        await w.p.invoiceItem.updateMany({
          where: { tenantId: w.tenantId },
          data: { discount: 0 },
        });
        await w.save({ A: { unitPrice: 18, discount } });
        expect(await w.show()).toMatchObject({
          total: 215,
          invoice: ["A 10x18 less 10 = 170", REST],
        });
      },
      T,
    );
  });
});
