import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { returnPricingAxis } from "../returns/returns-pieces.util";
import { sameAxis } from "./kept-invoice-lines";
import { ownSingles, SIZES_MARKED_SINCE, withLoosePacks } from "./loose-line-pack";
import { orderLineShape } from "./order-backsync-lines";
import { billPackOf } from "./unit-line-bill-guard";

/** W-3985, the pure half: which order lines count pieces, and what a stored size of 1 means to the places that read it. */
const day = (n: number) => new Date(Date.UTC(2026, 0, n));
const four = { name: "Acme widget", unitsPerBox: 4 };
const line = (over: object = {}) => ({
  ...{ productId: "p1", unitLabel: null, boxes: null, pieces: null, unitsPerBox: null },
  ...{ qty: 24, createdAt: day(1), product: four, ...over },
});
const row = (action: string, at: Date, meta: object, entityId = "p1") => ({
  ...{ action: `product.${action}`, entityId, createdAt: at, meta },
});
const sized = (at: Date, from = 1, to = 4) => row("box-size-changed", at, { from, to });
/** A first size leaves two rows: its answer and the size. */
const answer = (reading: string, at: Date, to = 4, from: number | null = null) => [
  row("pack_introduced", at, { from, to, reading }),
  sized(at, 1, to),
];
const dbOf = (...rows: object[]) => ({
  auditLog: { findMany: jest.fn().mockResolvedValue(rows) },
  invoiceItem: { findFirst: jest.fn().mockResolvedValue(null) },
});
const packs = (order: any) => order.lineItems.map((l: any) => l.product?.unitsPerBox);

const LIVE = SIZES_MARKED_SINCE.getTime();
beforeAll(() => SIZES_MARKED_SINCE.setTime(day(0).getTime()));

describe("withLoosePacks", () => {
  it("the real date: a line made an hour after it counts pieces, an hour before it as before", async () => {
    const at = (hours: number) => new Date(LIVE + hours * 3_600_000);
    SIZES_MARKED_SINCE.setTime(LIVE);
    const lineItems = [line({ createdAt: at(1) }), line({ createdAt: at(-1) })];
    const got = packs(await withLoosePacks(dbOf(...answer("piece", at(2))), { lineItems }));
    SIZES_MARKED_SINCE.setTime(day(0).getTime());
    expect(got).toEqual([1, 4]);
  });

  it("a Boxes answer since: the bill keeps the size it has", async () => {
    const order = { lineItems: [line()] };
    const read = await withLoosePacks(dbOf(...answer("box", day(2))), order);
    expect(read.lineItems[0].sizeKnown).toBeUndefined();
  });

  it("a Boxes answer after the bill: the bill's pieces stay pieces", async () => {
    const db = dbOf(...answer("box", day(2)));
    db.invoiceItem.findFirst.mockResolvedValue({ id: "ii-1" });
    expect(packs(await withLoosePacks(db, { lineItems: [line()] }))).toEqual([1]);
  });

  const forBox = row("box-size-changed", day(2), { from: 1, to: 4, prices: "box" });
  const perPiece = row("prices-per-piece", day(2), { from: 1, to: 4 });
  const one = row("box-size-one", day(1), { from: null, to: 1 });
  it.each([
    ["Pieces after the line", line(), answer("piece", day(2)), 1],
    ["Pieces, and the prices for one piece", line(), [answer("piece", day(2))[0], perPiece], 1],
    ["nobody asked", line(), answer("kept", day(2)), 1],
    ["Pieces, then a bigger box", line(), [...answer("piece", day(2)), sized(day(3), 4, 6)], 1],
    ["Pieces, and the prices were for a box", line(), [answer("piece", day(2))[0], forBox], 4],
    ["Boxes after the line", line(), answer("box", day(2)), 4],
    ["the line made after the answer", line({ createdAt: day(3) }), answer("piece", day(2)), 4],
    ["the line priced after it", line({ pricedAt: day(3) }), answer("piece", day(2)), 4],
    ["the line and the answer at the same instant", line(), answer("piece", day(1)), 4],
    ["no rows", line(), [], 4],
    ["a size without an answer", line(), [sized(day(2))], 4],
    [
      "a size that was there, cleared, and set again",
      line(),
      [sized(day(2), 4, 1), ...answer("piece", day(3))],
      4,
    ],
    ["Boxes, then Pieces", line(), [...answer("box", day(2)), ...answer("piece", day(3))], 4],
    ["a size of 1 typed once", line(), [one, ...answer("piece", day(2))], 4],
    ["a first size that replaced a 1", line(), answer("piece", day(2), 4, 1), 4],
    ["a line from before the rows", line({ createdAt: day(-1) }), answer("piece", day(2)), 4],
  ])("%s", async (_what, li, rows, size) => {
    expect(packs(await withLoosePacks(dbOf(...rows), { lineItems: [li] }))).toEqual([size]);
  });

  it.each([
    ["a unit label", line({ unitLabel: "Each" })],
    ["boxes", line({ boxes: 6, pieces: 0 })],
    ["loose pieces only", line({ pieces: 24 })],
    ["its own size", line({ unitsPerBox: 4 })],
    ["a product without a size", line({ product: { unitsPerBox: null } })],
    ["no product", line({ productId: null, product: null })],
  ])("a line with %s asks nothing and stays as read", async (_what, li) => {
    const db = dbOf(...answer("piece", day(2)));
    const order = { lineItems: [li] };
    expect(await withLoosePacks(db, order)).toEqual({ lineItems: [{ ...li }] });
    expect(db.auditLog.findMany).not.toHaveBeenCalled();
  });

  it("no order: nothing", async () => {
    expect(await withLoosePacks(dbOf(), null)).toBeNull();
  });

  it("two lines share one product row: only the loose one changes, with one query", async () => {
    const db = dbOf(...answer("piece", day(2)));
    const order = { lineItems: [line(), line({ createdAt: day(3) })] };
    expect(packs(await withLoosePacks(db, order))).toEqual([1, 4]);
    expect(four.unitsPerBox).toBe(4);
    expect(db.auditLog.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("a stored size of 1", () => {
  const stored = { ...line(), id: "ii-1", qty: 24 };

  it("is this rule's own, unless the product once had a size of 1 or the line is older", async () => {
    const own = async (over: object, ...rows: object[]) => [
      ...(await ownSingles(dbOf(...rows), [{ ...stored, unitsPerBox: 1, ...over }])),
    ];
    const four = answer("piece", day(2));
    expect(await own({}, ...four)).toEqual(["ii-1"]);
    expect(await own({}, row("box-size-one", day(1), { from: 1, to: null }), ...four)).toEqual([]);
    expect(await own({ createdAt: day(-1) }, ...four)).toEqual([]);
    expect(await own({ unitLabel: "Each" }, ...four)).toEqual([]);
  });

  it("is the same count as a loose bill line stored without a size", () => {
    expect(sameAxis(stored, { ...line({ product: undefined, unitsPerBox: 1 }), qty: 20 })).toBe(
      true,
    );
  });

  it("gives way to today's size at a new price without being another count; another product is one", () => {
    const was = { ...stored, unitsPerBox: 1 };
    expect(sameAxis(was, { ...line({ product: undefined, unitsPerBox: 4 }), qty: 24 })).toBe(true);
    const other = { ...line({ product: four, unitsPerBox: 4, productId: "p2" }), qty: 24 };
    expect(sameAxis(was, other)).toBe(false);
  });

  it.each([
    ["Each to Case", { unitLabel: "Each", unitsPerBox: 1 }, { unitLabel: "Case", unitsPerBox: 4 }],
    ["no label to Each", {}, { unitLabel: "Each", unitsPerBox: 1 }],
  ])("row 14 guard: %s is still another count", (_what, was, now) => {
    const to = { ...line({ product: undefined, ...now }), qty: 24 };
    expect(sameAxis({ ...stored, ...was }, to)).toBe(false);
  });

  it.each([
    ["an order line without a size stays without", line(), null, null],
    ["an Each line takes it", line(), "Each", 1],
    ["a new order line takes it", null, null, 1],
  ])("back to the order: %s", (_what, existing, unitLabel, size) => {
    const sample = { boxes: null, pieces: null, unitsPerBox: 1, unitLabel };
    expect(orderLineShape(existing, { qty: 23, sample, n: 1 }).unitsPerBox).toBe(size);
  });

  it.each([
    ["gives way to a line in boxes of its own size", { boxes: 6, unitsPerBox: 4 }, 4],
    ["stays on a plain count", { boxes: null, unitsPerBox: null }, 1],
    ["stays on a split without a size above 1", { boxes: 24, unitsPerBox: 1 }, 1],
  ])("on the bill %s", (_what, li, size) => {
    expect(billPackOf(li, 1, 4)).toBe(size);
  });
  it("on the bill is judged again when the product's sizes are known", () => {
    const li = { unitsPerBox: null, sizeKnown: true };
    expect([billPackOf(li, 1, 4), billPackOf(li, 1, 1), billPackOf(li, 6, 4)]).toEqual([4, 1, 6]);
  });

  const unproven = new Map([["p1", { unknown: true, singleUnit: true } as any]]);
  const box = { qty: 2, boxes: null, pieces: null, unitsPerBox: 4, unitLabel: null };
  const loose = { ...box, qty: 24, unitsPerBox: 1 };
  it("a standard return of pieces beside boxes has one count, as when both stored 4", () => {
    expect(returnPricingAxis(unproven, "p1", 26, [loose, box])).toEqual({
      pieces: false,
      returned: 26,
    });
  });
  it("guard: an Each line beside a box line, or two sizes, still has none", () => {
    for (const other of [
      { ...loose, unitLabel: "Each" },
      { ...loose, unitsPerBox: 6 },
    ])
      expect(returnPricingAxis(unproven, "p1", 26, [other, box])).toEqual({ unresolved: true });
  });
});

it("every order read that feeds the bill goes through withLoosePacks", () => {
  const files = readdirSync(__dirname, { recursive: true, encoding: "utf8" });
  const reads = files
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".spec.ts"))
    .map((f) => [f, readFileSync(join(__dirname, f), "utf8")])
    .filter(([, src]) => src.includes("include: ORDER_LINE_INCLUDE"))
    .map(([f, src]) => [
      f,
      src.split("include: ORDER_LINE_INCLUDE").length,
      src.split("await withLoosePacks(").length,
    ]);
  expect(reads.sort()).toEqual([
    ["invoice-line-name.ts", 2, 2],
    ["resync-plan.ts", 2, 2],
  ]);
});
