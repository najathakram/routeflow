/**
 * W-3357: which old plain lines the stock settle keeps in the size they were sold in, and which stay
 * at today's size. The real doors are in order-old-plain-line.db.spec.ts.
 */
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
