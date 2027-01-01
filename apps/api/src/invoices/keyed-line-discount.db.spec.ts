/** W-3715 beside W-3647: a split with a one-time key bills each line's own discount, and a repeat returns it. */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { describeDb } from "../common/testing/db-spec";
import { IdempotencyService } from "../common/idempotency.service";
import { lineDiscountWorlds } from "../../test/line-discount-worlds";
import { InvoicesController } from "./invoices.controller";

const LINES = [
  { qty: 10, price: 10, less: 15 },
  { qty: 4, price: 5, less: 0 },
];
/** [quantity, discount, lineDiscount, amount] of every line, the dearest first. */
const figures = (invoice: any) =>
  invoice.items
    .map((i: any) => [i.qty, i.discount, i.lineDiscount, i.subtotal].map(Number))
    .sort((a: number[], b: number[]) => b[3] - a[3]);

describeDb("W-3715: a split with a key, on an order whose line holds a discount", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, 120_000);
  afterAll(() => all?.close(), 300_000);

  /** A delivered order of A and B, and its split through the route. */
  async function delivered() {
    const w = await all.world("NO_BILL", { lines: LINES });
    all.h.switchOn.delete(w.tenantId);
    const where = { tenantId: w.tenantId };
    await w.p.order.updateMany({ where, data: { status: "DELIVERED" } });
    const service = all.h.invoicesService;
    const controller = new (InvoicesController as any)(
      ...[service, null, null, null, null, w.p, new IdempotencyService()],
    );
    const { id, lineItems } = await w.order();
    const split = (qty: Record<string, number>, key?: string): Promise<any> => {
      const items = lineItems
        .map((l: any) => ({ orderItemId: l.id, qty: qty[w.nameOf(l)] ?? 0 }))
        .filter((i: any) => i.qty > 0);
      return w.run(() => controller.createPartialFromOrder(id, { items } as any, key));
    };
    const lineA = async () => {
      const line = (await w.order()).lineItems.find((l: any) => w.nameOf(l) === "A");
      return [Number(line.invoicedQty), Number(line.lineDiscount)];
    };
    return { split, lineA, bills: () => w.p.invoice.count({ where }) };
  }

  it("four at once and one later under one key: one invoice, and every answer has the discount", async () => {
    const w = await delivered();
    const press = () => w.split({ A: 10, B: 4 }, "k");
    const answers = await Promise.all([press(), press(), press(), press()]);
    answers.push(await press());
    for (const a of answers) {
      expect(figures(a)).toEqual([
        [10, 15, 15, 85],
        [4, 0, 0, 20],
      ]);
      expect(Number(a.total)).toBe(105);
    }
    expect(answers.filter((a) => !a.replayed)).toHaveLength(1);
    expect(await w.bills()).toBe(1);
    expect(await w.lineA()).toEqual([10, 15]);
  }, 60_000);

  it("the line in two parts, each pressed twice: two invoices, with the figures of a run without keys", async () => {
    const [keyed, plain] = [await delivered(), await delivered()];
    const parts: number[][] = [];
    for (const [qty, key] of [
      [4, "a"],
      [6, "b"],
    ] as const) {
      const first = figures(await keyed.split({ A: qty }, key));
      const again = await keyed.split({ A: qty }, key);
      expect(again.replayed).toBe(true);
      expect(figures(again)).toEqual(first);
      expect(figures(await plain.split({ A: qty }))).toEqual(first);
      parts.push(...first);
    }
    expect(parts.reduce((sum, p) => sum + p[3], 0)).toBe(85);
    expect(await keyed.bills()).toBe(2);
  }, 60_000);
});
