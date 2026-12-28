/** W-3365: which pieces the return forms call "back on the shelf", read from an order's corrections and its stock log. */
import { putBackLines } from "./put-back";

const at = (minute: number, ms = 0) => new Date(Date.UTC(2026, 11, 28, 18, minute, 0, ms));
type Row = { reference?: string; entityId?: string; productId?: string } & Record<string, unknown>;
/** A stock row of order A (or B): `pieces` back on the shelf, or out when negative. It follows its save's correction row. */
const s = (minute: number, pieces: number, productId = "P", order = "A"): Row => ({
  reference: `ORDER:${order}`,
  productId,
  quantity: String(pieces),
  createdAt: at(minute, 20),
});
/** A correction's audit row, with the pieces it says went back. */
const c = (minute: number, back: number, meta = {}, order = "A"): Row => ({
  entityId: order,
  meta: { stockDeltaPieces: back, ...meta },
  createdAt: at(minute),
});
/** The answer "Boxes" (or "Pieces") when product P got its pack size. */
const pack = (minute: number, to: number, reading = "box"): Row => ({
  introduced: "P",
  meta: { reading, to },
  createdAt: at(minute),
});
const db = (rows: Row[]) => ({
  auditLog: {
    findMany: jest.fn(async ({ where }: any) =>
      rows.filter((r) =>
        where.entityType === "Product"
          ? r.introduced === where.entityId
          : r.entityId && where.entityId.in.includes(r.entityId),
      ),
    ),
  },
  stockMovement: {
    findMany: jest.fn(async ({ where }: any) =>
      rows.filter(
        (r) =>
          r.reference &&
          where.reference.in.includes(r.reference) &&
          (!where.productId || where.productId.in.includes(r.productId)),
      ),
    ),
  },
});
const staff = { role: "OPERATOR" };
const read = async (rows: Row[], products?: string[]) =>
  (await putBackLines(db(rows), ["A", "B"], staff, products))
    .map((l) => `${l.orderId} ${l.productId} ${l.pieces}`)
    .join(", ");

const sold = s(0, -10);
const cut = [sold, c(1, 3), s(1, 3)];
const off = { taken_off: true };
const never = { stampedAnswer: "NEVER_LEFT" };

describe("putBackLines (W-3365)", () => {
  it.each<[string, Row[], string]>([
    ["10 to 7", cut, "A P 3"],
    ["7, then a plain raise to 8", [...cut, s(2, -1)], "A P 2"],
    ["7, then 10 again: raised, or 3 on a new line", [...cut, s(2, -3)], ""],
    ["7, up to 12, then 11", [...cut, s(2, -5), c(3, 1), s(3, 1)], "A P 1"],
    ["7, back to 10, then 6", [...cut, s(2, -3), c(3, 4), s(3, 4)], "A P 4"],
    ["split over two prices in one save", [sold, c(1, 3)], ""],
    ["the whole line taken off", [sold, c(1, 10, off), s(1, 10)], "A P 10"],
    ["taken off, then added again", [sold, c(1, 10, off), s(1, 10), s(2, -10)], ""],
    ["a Case taken off and a Box of 6 added", [s(0, -12), c(1, 12, off), s(1, 6)], "A P 6"],
    ["10 boxes without a unit to 9 Cases", [s(0, -120), c(1, 12), s(1, 12)], "A P 12"],
    ["a new unit for the same pieces", [s(0, -120), c(1, 0)], ""],
    ["cut on the bill, the customer kept them", [sold], ""],
    ["cut before the goods left", [sold, s(1, 3)], ""],
    ["cut before, then after delivery", [sold, s(1, 3), c(2, 2), s(2, 2)], "A P 2"],
    ["the Never left answer", [s(0, -12), c(1, 2, never), s(1, 2)], ""],
    ["Never left, then 10 to 7", [s(0, -12), c(1, 2, never), s(1, 2), c(2, 3), s(2, 3)], "A P 3"],
    ["two lines of one product", [...cut, c(2, 2), s(2, 2)], "A P 5"],
    ["another product instead", [sold, c(1, 10, off), s(1, 10), s(1, -10, "Q")], "A P 10"],
    ["3 boxes back, then the product gets 12 as Boxes", [...cut, pack(2, 12)], "A P 36"],
    ["the same, then a piece sold again", [...cut, pack(2, 12), s(3, -1)], "A P 35"],
    [
      "12 as Boxes before the cut, 12 as Pieces after",
      [pack(0, 12), ...cut, pack(2, 12, "piece")],
      "A P 3",
    ],
    [
      "two orders",
      [...cut, s(0, -5, "P", "B"), c(4, 2, {}, "B"), s(4, 2, "P", "B")],
      "A P 3, B P 2",
    ],
  ])("%s", async (_name, rows, said) => expect(await read(rows)).toBe(said));

  it("carries the last time some went back, not a later sale", async () => {
    const rows = [...cut, c(2, 2), s(2, 2), s(3, -1)];
    expect(await putBackLines(db(rows), ["A"], staff)).toEqual([
      { orderId: "A", productId: "P", pieces: 4, cutAt: at(2, 20).toISOString() },
    ]);
  });

  it("asks for the pack answers of the products that moved since the correction, not of the whole order", async () => {
    const d = db([sold, s(0, -5, "Q"), c(1, 3), s(1, 3)]);
    await putBackLines(d, ["A"], staff);
    const asked = d.auditLog.findMany.mock.calls.map(([{ where }]) => where.entityId);
    expect(asked).toEqual([{ in: ["A"] }, "P"]); // wrong value: "P" and "Q"
  });

  it("reads only the products asked for", async () => expect(await read(cut, ["Q"])).toBe(""));

  it("a buyer and a driver get nothing and nothing is read", async () => {
    for (const role of ["CUSTOMER", "DRIVER"]) {
      const d = db(cut);
      expect(await putBackLines(d, ["A"], { role })).toEqual([]);
      expect(d.auditLog.findMany).not.toHaveBeenCalled();
    }
  });

  it("a failed read answers nothing instead of failing the order or the quote", async () => {
    const d = db(cut);
    d.stockMovement.findMany.mockRejectedValue(new Error("timeout"));
    expect(await putBackLines(d, ["A"], staff)).toEqual([]);
  });
});
