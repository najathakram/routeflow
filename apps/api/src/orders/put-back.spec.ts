/** W-3365: which changes of a delivered sale the return forms name, read from the order's correction rows. */
import { putBackLines } from "./put-back";

const at = (day: number) => new Date(Date.UTC(2026, 11, day, 18));
type Row = { entityId: string; meta: Record<string, unknown> | null; createdAt: Date };
/** A correction's audit row on a line of product P: `back` pieces of stock, the delivered figure from `before` to `after`. */
const c = (day: number, back: number, before: number, after: number, more = {}, order = "A") => ({
  entityId: order,
  meta: {
    lineId: "line-P",
    stockDeltaPieces: back,
    deliveredQty: { before, after },
    ...more,
  },
  createdAt: at(day),
});
const db = (rows: Row[]) => ({
  auditLog: {
    findMany: jest.fn(async ({ where }: any) =>
      rows
        .filter((r) => where.entityId.in.includes(r.entityId))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
    ),
  },
  orderItem: {
    findMany: jest.fn(async ({ where }: any) =>
      [...new Set<string>(where.id.in)]
        .filter((id) => id.startsWith("line-"))
        .map((id) => ({ id, productId: id.slice(5) })),
    ),
  },
});
const staff = { role: "OPERATOR" };
const Q = { lineId: "line-Q" };
const cut = c(20, 3, 10, 7);

describe("putBackLines (W-3365)", () => {
  it.each<[string, Row[], string]>([
    ["10 to 7", [cut], "A P 20"],
    ["7, then raised", [cut, c(22, -1, 7, 8)], "A P 20"],
    ["cut on two days", [cut, c(28, 2, 7, 5)], "A P 28, A P 20"],
    ["100 typed by mistake and put right", [c(20, -90, 10, 100), c(21, 90, 100, 10)], "A P 21"],
    ["the whole line taken off", [c(20, 10, 10, 0, { taken_off: true })], "A P 20"],
    ["12 on the line, 10 delivered, cut to 10", [c(20, 2, 10, 10)], ""],
    ["cut on the bill, the customer kept them", [c(20, 0, 10, 7)], ""],
    ["Never left", [c(20, 2, 12, 10, { stampedAnswer: "NEVER_LEFT" })], ""],
    [
      "P cut, then Never left on Q",
      [cut, c(21, 2, 12, 10, { ...Q, stampedAnswer: "NEVER_LEFT" })],
      "A P 20",
    ],
    ["two orders", [cut, c(22, 2, 5, 3, Q, "B")], "B Q 22, A P 20"],
    [
      "a row without a figure, and a line that is gone",
      [{ ...cut, meta: null }, c(21, 3, 10, 7, { lineId: "gone" })],
      "",
    ],
  ])("%s", async (_name, rows, said) => {
    const got = await putBackLines(db(rows), ["A", "B"], staff);
    expect(
      got.map((l) => `${l.orderId} ${l.productId} ${new Date(l.cutAt).getUTCDate()}`).join(", "),
    ).toBe(said);
  });

  it("sends the order, the product and the time, never a figure", async () => {
    expect(await putBackLines(db([cut]), ["A"], staff)).toEqual([
      { orderId: "A", productId: "P", cutAt: at(20).toISOString() },
    ]);
  });

  it("145 corrected lines take two reads; an order never corrected takes one", async () => {
    const many = db(
      Array.from({ length: 145 }, (_, i) => c(20, 3, 10, 7, { lineId: `line-${i}` })),
    );
    expect(await putBackLines(many, ["A"], staff)).toHaveLength(145);
    const none = db([]);
    await putBackLines(none, ["A"], staff);
    const reads = [many, none].map((d) => [
      d.auditLog.findMany.mock.calls.length,
      d.orderItem.findMany.mock.calls.length,
    ]);
    expect(reads).toEqual([
      [1, 1],
      [1, 0],
    ]);
  });

  it("a buyer and a driver get nothing and nothing is read", async () => {
    for (const role of ["CUSTOMER", "DRIVER"]) {
      const d = db([cut]);
      expect(await putBackLines(d, ["A"], { role })).toEqual([]);
      expect(d.auditLog.findMany).not.toHaveBeenCalled();
    }
  });

  it("a failed read answers nothing instead of failing the order or the quote", async () => {
    const d = db([cut]);
    d.orderItem.findMany.mockRejectedValue(new Error("timeout"));
    expect(await putBackLines(d, ["A"], staff)).toEqual([]);
  });
});
