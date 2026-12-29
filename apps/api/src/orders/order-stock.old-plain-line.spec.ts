/**
 * W-3357: which old plain lines the stock settle keeps in the size they were sold in, and which stay
 * at today's size. The real doors are in order-old-plain-line.db.spec.ts.
 */
import { linePieceQty } from "@routeflow/pricing";
import { linesTypedAsCounts, resolveEditedLineQty } from "./edited-line-qty";
import { sizedAsTaken } from "./order-stock";

const day = (n: number) => new Date(Date.UTC(2026, 0, n));
type Answer = { day: number; reading: string; to: number };
type Row = { day: number; quantity: number };

const fakeDb = (answers: Answer[], rows: Row[], pack: number | null = 12) => ({
  auditLog: {
    findMany: jest.fn(async () =>
      answers.map((a, i) => ({
        id: `a${i}`,
        entityId: "p1",
        createdAt: day(a.day),
        meta: { reading: a.reading, to: a.to },
      })),
    ),
  },
  stockMovement: {
    findMany: jest.fn(async () =>
      rows.map((r) => ({ productId: "p1", quantity: r.quantity, createdAt: day(r.day) })),
    ),
  },
  product: { findMany: jest.fn(async () => [{ id: "p1", unitsPerBox: pack }]) },
});
const line = (over: Record<string, unknown> = {}) => ({
  id: "L1",
  createdAt: day(1) as Date | null,
  productId: "p1",
  qty: 10,
  deliveredQty: 0,
  status: "PENDING",
  boxes: null,
  pieces: null,
  unitsPerBox: null as number | null,
  unitLabel: null as string | null,
  ...over,
});
const PIECES = [{ day: 2, reading: "piece", to: 12 }];
const TOOK_10 = [{ day: 1, quantity: -10 }];
type Line = ReturnType<typeof line>;

describe("W-3357 sizedAsTaken", () => {
  it.each([
    ["Pieces", PIECES, 1],
    ["Boxes", [{ day: 2, reading: "box", to: 12 }], 12],
  ])("10 taken, then %s: both sides of a cut in that size", async (_name, answers, size) => {
    const held = [line()];
    const final = [line({ qty: 7 })];
    const out = await sizedAsTaken(fakeDb(answers, TOOK_10), "o1", held, final);
    expect([out.held[0].unitsPerBox, out.final[0].unitsPerBox]).toEqual([size, size]);
  });

  it("nothing held and the last row is what comes back: a reopen keeps the size", async () => {
    const db = fakeDb(PIECES, [...TOOK_10, { day: 1, quantity: 10 }]);
    const out = await sizedAsTaken(db, "o1", [line({ qty: 0 })], [line()]);
    expect(out.final[0].unitsPerBox).toBe(1);
  });

  it("a line retyped as boxes keeps its own split; the held side is still sized", async () => {
    const boxed = line({ qty: 12, boxes: 1, pieces: 0, unitsPerBox: 12 });
    const out = await sizedAsTaken(fakeDb(PIECES, TOOK_10), "o1", [line()], [boxed]);
    expect([out.held[0].unitsPerBox, out.final[0]]).toEqual([1, boxed]);
  });

  it.each([
    ["the rows took 120 (a size it had before)", line(), PIECES, [{ day: 1, quantity: -120 }]],
    ["no stock rows", line(), PIECES, []],
    ["no answer (an import)", line(), [], TOOK_10],
    ["sold after the answer", line({ createdAt: day(3) }), PIECES, [{ day: 3, quantity: -120 }]],
    ["its own stored size of 6", line({ unitsPerBox: 6 }), PIECES, TOOK_10],
  ] as [string, Line, Answer[], Row[]][])("today's size: %s", async (_name, l, answers, rows) => {
    const final = [{ ...l, qty: 7 }];
    const out = await sizedAsTaken(fakeDb(answers, rows), "o1", [l], final);
    expect(out).toEqual({ held: [l], final });
  });

  it.each([
    ["a split", line({ boxes: 1, pieces: 0, unitsPerBox: 12 })],
    ["a unit label", line({ unitLabel: "Dozen", unitsPerBox: 12 })],
    ["no date", line({ createdAt: null })],
  ] as [string, Line][])("reads nothing for a line with %s", async (_name, l) => {
    const db = fakeDb(PIECES, TOOK_10);
    await sizedAsTaken(db, "o1", [l], [l]);
    expect(db.auditLog.findMany).not.toHaveBeenCalled();
    expect(db.stockMovement.findMany).not.toHaveBeenCalled();
  });
});

describe("W-3357 a 7 typed on the order page is 7", () => {
  const BOXES = [{ day: 2, reading: "box", to: 12 }];
  const page = (n: number, size = 12) => ({ id: "L1", qty: n * size, boxes: n, pieces: 0 });
  const counts = async (l: Line, answers: Answer[], entry: object, pack: number | null = 12) => {
    const order = { findFirst: async () => ({ status: "PENDING", routeRunStopId: null }) };
    const db = { ...fakeDb(answers, TOOK_10, pack), order };
    return [...(await linesTypedAsCounts(db, "o1", [l], [entry as never]))];
  };

  it.each([
    ["Pieces", line(), PIECES, page(7), 12, true],
    [
      "Pieces, its size filled in by an invoice",
      line({ unitsPerBox: 12 }),
      PIECES,
      page(7),
      12,
      true,
    ],
    ["Boxes, today 24", line(), BOXES, page(7, 24), 24, true],
    ["Boxes, today 12: the split is right", line(), BOXES, page(7), 12, false],
    ["4 loose typed as well", line(), PIECES, { ...page(7), qty: 88, pieces: 4 }, 12, false],
    ["no answer", line(), [], page(7), 12, false],
    ["sold after the answer", line({ createdAt: day(3) }), PIECES, page(7), 12, false],
  ] as [string, Line, Answer[], object, number, boolean][])(
    "%s",
    async (_name, l, answers, entry, pack, isCount) => {
      expect(await counts(l, answers, entry, pack)).toEqual(isCount ? ["L1"] : []);
    },
  );

  it("saved as 7, no split; the tax per piece is the same as for the split", async () => {
    const entry = { ...page(7), asCount: true };
    const out = await resolveEditedLineQty({} as never, line() as never, entry, jest.fn());
    expect(out).toMatchObject({ qty: 7, boxes: null, pieces: null, was: 0 });
    const split = line({ qty: 84, boxes: 7, pieces: 0, unitsPerBox: 12 });
    expect(linePieceQty(line({ qty: 7 }), 12)).toBe(linePieceQty(split, 12));
  });
});
