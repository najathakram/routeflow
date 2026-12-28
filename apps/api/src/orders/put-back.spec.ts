/** W-3365: which changes of a delivered sale the return forms name, read from its correction rows, lines and stock log. */
import { putBackLines } from "./put-back";

const at = (day: number, ms = 0) =>
  new Date(Date.UTC(2026, 11, 1) + Math.round((day - 1) * 86_400_000) + ms);
type Correction = { entityId: string; meta: Record<string, any> | null; createdAt: Date };
type Stock = { reference: string; type: string; productId: string; quantity: string; notes: any };
type Row = Correction | Stock;
type Line = { id: string; orderId: string; productId: string };

/** The correction row of a line that went from `before` to `after`; `back` is what it moved on the shelf, in pieces. */
const C = (day: number, before: number, after: number, x: Record<string, any> = {}): Correction => {
  const { order = "A", line = "L1", back = before - after, ...meta } = x;
  const figures = { qty: { before, after }, deliveredQty: { before, after } };
  return {
    entityId: order,
    meta: { lineId: line, stockDeltaPieces: back, ...figures, ...meta },
    createdAt: at(day),
  };
};
/** A row of the stock log: below 0 is out. */
const S = (quantity: number, notes: string | null = "EDIT", x: Partial<Stock> = {}): Stock => ({
  reference: "ORDER:A",
  type: "SALE",
  productId: "P",
  quantity: String(quantity),
  notes,
  ...x,
});
/** One save as RouteFlow writes it: the correction row, then the stock row of the net. */
const save = (day: number, before: number, after: number, x = {}): Row[] => [
  C(day, before, after, x),
  S(before - after),
];
const NEVER = { stampedAnswer: "NEVER_LEFT" };
const sold = (n = 10, notes = "CREATE") => S(-n, notes);
const L = (id = "L1", productId = "P", orderId = "A"): Line => ({ id, orderId, productId });
const ONE = [L()];
const TWO = [L(), L("L2")];

/** Answers like the database: each read by its own filter. */
const db = (rows: Row[], lines: Line[]) => ({
  auditLog: {
    findMany: jest.fn(async ({ where }: any) =>
      rows
        .filter((r): r is Correction => "meta" in r && where.entityId.in.includes(r.entityId))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
    ),
  },
  orderItem: {
    findMany: jest.fn(async ({ where }: any) =>
      lines.filter((l) => (where.id ?? where.orderId).in.includes(where.id ? l.id : l.orderId)),
    ),
  },
  stockMovement: {
    findMany: jest.fn(async ({ where }: any) =>
      rows.filter(
        (r): r is Stock =>
          "reference" in r &&
          r.type === where.type &&
          where.reference.in.includes(r.reference) &&
          Number(r.quantity) < where.quantity.lt,
      ),
    ),
  },
});
const staff = { role: "OPERATOR" };

describe("putBackLines (W-3365)", () => {
  // [what happened, the rows, the order's lines, the changes named]
  it.each<[string, Row[], Line[], string]>([
    ["10 to 7", [sold(), ...save(20, 10, 7)], ONE, "A P 20"],
    ["7, back to 10", [sold(), ...save(20, 10, 7), ...save(22, 7, 10)], ONE, ""],
    [
      "7, back to 10, then 6",
      [sold(), ...save(20, 10, 7), ...save(22, 7, 10), ...save(24, 10, 6)],
      ONE,
      "A P 24",
    ],
    ["7, then 8", [sold(), ...save(20, 10, 7), ...save(22, 7, 8)], ONE, "A P 20"],
    ["7, then 12", [sold(), ...save(20, 10, 7), ...save(22, 7, 12)], ONE, ""],
    [
      "two lines, the cut one raised back",
      [sold(20), ...save(20, 10, 7), ...save(22, 7, 10)],
      TWO,
      "",
    ],
    ["two lines, the other one raised", [sold(20), ...save(20, 10, 7), S(-3)], TWO, ""],
    [
      "10 old boxes of 12 to 8, then 10 Cases",
      [sold(120), C(20, 10, 96, { back: 24 }), S(24), S(-24)],
      ONE,
      "",
    ],
    [
      "the same after the box size became 24",
      [sold(120), C(20, 10, 96, { back: 24 }), S(24), S(-144)],
      ONE,
      "",
    ],
    ["10 old boxes to 8 only", [sold(120), C(20, 10, 96, { back: 24 }), S(24)], ONE, "A P 20"],
    [
      "cut, the sale voided, its order reopened",
      [sold(), ...save(20, 10, 7), S(7, "CANCEL"), S(-7, "UNCANCEL")],
      ONE,
      "A P 20",
    ],
    ["7, later 3 on a new line", [sold(), ...save(20, 10, 7), S(-3)], TWO, ""],
    ["the line taken off, 10 added again", [sold(), ...save(20, 10, 0), S(-10)], TWO, ""],
    ["7 and 3 at another price in one save", [sold(), C(28, 10, 7)], TWO, ""],
    [
      "100 typed and put right, each with a correction row",
      [sold(), ...save(28, 10, 100), ...save(28.01, 100, 10)],
      ONE,
      "",
    ],
    [
      "100 typed on the Delivered order, put right",
      [sold(), S(-90), ...save(28, 100, 10)],
      ONE,
      "",
    ],
    ["the same, the raise's stock row without a note", [S(-90, null), C(28, 100, 10)], ONE, ""],
    [
      "100 typed, put right in two steps",
      [sold(), S(-90), ...save(28, 100, 50), ...save(28.01, 50, 10)],
      ONE,
      "",
    ],
    ["a new product typed as 100, put right to 10", [S(-100), ...save(28, 100, 10)], ONE, ""],
    ["100 typed, put right to 7: 3 are back", [sold(), S(-90), ...save(28, 100, 7)], ONE, "A P 28"],
    [
      "Never left 2, then 100 typed and put right",
      [sold(12), ...save(20, 12, 10, NEVER), S(-90), ...save(28, 100, 10)],
      ONE,
      "",
    ],
    [
      "cut, raised back, then Never left 2",
      [sold(12), ...save(20, 12, 9), ...save(22, 9, 12), ...save(24, 12, 10, NEVER)],
      ONE,
      "",
    ],
    [
      "cut by 3, then Never left 2",
      [sold(12), ...save(20, 12, 9), ...save(24, 9, 7, NEVER)],
      ONE,
      "A P 20",
    ],
    [
      "12 on the line, 10 delivered, cut to 10",
      [sold(12), ...save(20, 12, 10, { deliveredQty: { before: 10, after: 10 } })],
      ONE,
      "",
    ],
    ["a standing order, 10 to 7", [sold(10, "TEMPLATE:t"), ...save(20, 10, 7)], ONE, "A P 20"],
    [
      "back to draft and issued again, 10 to 7",
      [sold(), S(10, "DEMOTE"), S(-10, "PROMOTE"), ...save(20, 10, 7)],
      ONE,
      "A P 20",
    ],
    [
      "back to draft and issued again, 100 typed and put right",
      [sold(), S(10, "DEMOTE"), S(-10, "PROMOTE"), S(-90), ...save(28, 100, 10)],
      ONE,
      "",
    ],
    [
      "cut to 8 before delivery, 80 typed and put right",
      [sold(), S(2), S(-72), ...save(28, 80, 8)],
      ONE,
      "",
    ],
    ["cut on two days", [sold(), ...save(20, 10, 7), ...save(28, 7, 5)], ONE, "A P 28, A P 20"],
    ["the whole line taken off", [sold(), ...save(20, 10, 0, { taken_off: true })], ONE, "A P 20"],
    [
      "raised back in the save that removed an undelivered line of 5: the stock row is the net",
      [sold(15), ...save(20, 10, 7), C(22, 7, 10), S(2)],
      ONE,
      "",
    ],
    [
      "raises of 0.1 and 0.7, put right by 0.8",
      [sold(), S(-0.1), S(-0.7), C(28, 10.8, 10, { back: 0.8 }), S(0.8)],
      ONE,
      "",
    ],
    // some pieces are back, but not surely: the form stays as it was before W-3365
    ["in doubt: 7, 10, 7", [sold(), ...save(20, 10, 7), S(-3), ...save(22, 10, 7)], ONE, ""],
    [
      "in doubt: 7, 12, 11",
      [sold(), ...save(20, 10, 7), ...save(22, 7, 12), ...save(24, 12, 11)],
      ONE,
      "",
    ],
    [
      "in doubt: 7, then 100 typed and put right to 7",
      [sold(), ...save(20, 10, 7), S(-93), ...save(28, 100, 7)],
      ONE,
      "",
    ],
    [
      "in doubt: 10 raised to 12 before delivery, 2 back",
      [sold(), S(-2), ...save(20, 12, 10)],
      ONE,
      "",
    ],
    ["in doubt: added by an edit, 3 back", [S(-10), ...save(20, 10, 7)], ONE, ""],
    ["in doubt: two lines from the start, one cut", [sold(20), ...save(20, 10, 7)], TWO, ""],
    ["cut on the bill, the customer kept them", [sold(), C(20, 10, 7, { back: 0 })], ONE, ""],
    [
      "P and Q cut, P raised back: each product by its own stock",
      [
        sold(),
        ...save(20, 10, 7),
        C(21, 5, 3, { line: "LQ" }),
        S(2, "EDIT", { productId: "Q" }),
        ...save(22, 7, 10),
      ],
      [L(), L("LQ", "Q")],
      "A Q 21",
    ],
    [
      "two orders of P: each by its own lines and stock",
      [
        ...save(20, 10, 7),
        C(22, 10, 7, { order: "B", line: "LB" }),
        S(-3, "EDIT", { reference: "ORDER:B" }),
      ],
      [L(), L("LB", "P", "B")],
      "A P 20",
    ],
    [
      "a row without a figure, and a line that is gone",
      [{ ...C(20, 10, 7), meta: null }, C(21, 10, 7, { line: "gone" })],
      ONE,
      "",
    ],
  ])("%s", async (_name, rows, lines, said) => {
    const got = await putBackLines(db(rows, lines), ["A", "B"], staff);
    expect(
      got.map((l) => `${l.orderId} ${l.productId} ${new Date(l.cutAt).getUTCDate()}`).join(", "),
    ).toBe(said);
  });

  it("sends the order, the product, the time and the line as it is now", async () => {
    const now = { ...L(), qty: "7", deliveredQty: "7", unitLabel: null, unitsPerBox: null };
    const lines = [{ ...now, boxes: null, pieces: null, unitPrice: "10.00", status: "DELIVERED" }];
    expect(await putBackLines(db(save(20, 10, 7), lines), ["A"], staff)).toEqual([
      {
        orderId: "A",
        productId: "P",
        cutAt: at(20).toISOString(),
        line: { unitLabel: null, unitsPerBox: null, boxes: null, pieces: null, qty: 7 },
      },
    ]);
  });

  // the one figure the note shows: what the line counts as delivered now, in the line's own count
  const CASE = { unitLabel: "Case", unitsPerBox: 12, boxes: 1, pieces: 0 };
  it.each<[string, Row[], Record<string, unknown>, object[]]>([
    ["made with 100 for 10, put right", save(28, 100, 10), { qty: 10 }, [{ qty: 10 }]],
    ["made with 13 for 10, put right", save(28, 13, 10), { qty: 10 }, [{ qty: 10 }]],
    ["7, then 8", [...save(20, 10, 7), ...save(22, 7, 8)], { qty: 8 }, [{ qty: 8 }]],
    [
      "cut on two days to 5",
      [...save(20, 10, 7), ...save(28, 7, 5)],
      { qty: 5 },
      [{ qty: 5 }, { qty: 5 }],
    ],
    ["the whole line taken off", save(20, 10, 0), { qty: 0, status: "CANCELLED" }, [{ qty: 0 }]],
    [
      "cut to 7, later billed 5 while 7 stay delivered",
      save(20, 10, 7),
      { qty: 5, deliveredQty: 7 },
      [{ qty: 7 }],
    ],
    ["2 Cases to 1", save(20, 24, 12), { qty: 12, ...CASE }, [{ qty: 12, ...CASE }]],
    [
      "an old line in boxes of 12, 10 to 8",
      [C(20, 10, 8, { back: 24 }), S(24)],
      { qty: 8, boxes: null, unitsPerBox: 12 },
      [{ qty: 8, boxes: null }],
    ],
  ])("the line now: %s", async (_name, rows, now, shown) => {
    const lines = [{ ...L(), deliveredQty: now.qty, ...now }];
    const got = await putBackLines(db(rows, lines), ["A"], staff);
    expect(got.map((l) => l.line)).toEqual(shown.map((x) => expect.objectContaining(x)));
  });

  it("145 corrected lines take three reads; an order never corrected takes one", async () => {
    const ids = Array.from({ length: 145 }, (_, i) => `L${i}`);
    const many = db(
      ids.map((line) => C(20, 10, 7, { line })),
      ids.map((id) => L(id, `product of ${id}`)),
    );
    expect(await putBackLines(many, ["A"], staff)).toHaveLength(145);
    const none = db([], []);
    await putBackLines(none, ["A"], staff);
    const reads = [many, none].map((d) =>
      Object.values(d).map((model) => model.findMany.mock.calls.length),
    );
    expect(reads).toEqual([
      [1, 1, 1],
      [1, 0, 0],
    ]);
  });

  it("a buyer and a driver get nothing and nothing is read", async () => {
    for (const role of ["CUSTOMER", "DRIVER"]) {
      const d = db(save(20, 10, 7), ONE);
      expect(await putBackLines(d, ["A"], { role })).toEqual([]);
      expect(d.auditLog.findMany).not.toHaveBeenCalled();
    }
  });

  it.each(["auditLog", "orderItem", "stockMovement"] as const)(
    "a failed read of %s answers nothing instead of failing the order or the quote",
    async (model) => {
      const d = db(save(20, 10, 7), ONE);
      d[model].findMany.mockRejectedValue(new Error("timeout"));
      expect(await putBackLines(d, ["A"], staff)).toEqual([]);
    },
  );
});
