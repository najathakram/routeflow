import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { returnPricingAxis } from "../returns/returns-pieces.util";
import { sameAxis } from "./kept-invoice-lines";
import { withLoosePacks } from "./loose-line-pack";
import { orderLineShape } from "./order-backsync-lines";

/** W-3985, the pure half: which order lines count pieces, and what a stored size of 1 means to the places that read it. */
const day = (n: number) => new Date(Date.UTC(2026, 0, n));
const four = { name: "Acme widget", unitsPerBox: 4 };
const line = (over: object = {}) => ({
  ...{ productId: "p1", unitLabel: null, boxes: null, pieces: null, unitsPerBox: null },
  ...{ createdAt: day(1), product: four, ...over },
});
const answer = (reading: string, at: Date, to = 4, entityId = "p1") => ({
  ...{ id: `${reading}-${to}`, entityId, createdAt: at, meta: { from: null, to, reading } },
});
const dbOf = (...rows: object[]) => ({ auditLog: { findMany: jest.fn().mockResolvedValue(rows) } });
const packs = (order: any) => order.lineItems.map((l: any) => l.product?.unitsPerBox);

describe("withLoosePacks", () => {
  it.each([
    ["Pieces after the line", line(), [answer("piece", day(2))], 1],
    ["nobody asked", line(), [answer("kept", day(2))], 1],
    ["Boxes after the line", line(), [answer("box", day(2))], 4],
    ["the line made after the answer", line({ createdAt: day(3) }), [answer("piece", day(2))], 4],
    ["the line and the answer at the same instant", line(), [answer("piece", day(1))], 4],
    ["no answer", line(), [], 4],
    [
      "Boxes at 4, then Pieces at 6",
      line({ product: { unitsPerBox: 6 } }),
      [answer("box", day(2)), answer("piece", day(3), 6)],
      4,
    ],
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
    const db = dbOf(answer("piece", day(2)));
    const order = { lineItems: [li] };
    expect(await withLoosePacks(db, order)).toEqual({ lineItems: [{ ...li }] });
    expect(db.auditLog.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ["a live bill without a size", { unitsPerBox: null, invoice: { status: "SENT" } }, 6],
    ["a void bill without a size", { unitsPerBox: null, invoice: { status: "VOID" } }, 4],
    ["a live bill at 4", { unitsPerBox: 4, invoice: { status: "SENT" } }, 4],
  ])("Boxes at 4, then Pieces at 6, and %s", async (_what, billed, size) => {
    const db = dbOf(answer("box", day(2)), answer("piece", day(3), 6));
    const li = line({ product: { unitsPerBox: 6 }, invoiceItems: [billed] });
    expect(packs(await withLoosePacks(db, { lineItems: [li] }))).toEqual([size]);
  });

  it("no order: nothing", async () => {
    expect(await withLoosePacks(dbOf(), null)).toBeNull();
  });

  it("two lines share one product row: only the loose one changes, with one query", async () => {
    const db = dbOf(answer("piece", day(2)));
    const order = { lineItems: [line(), line({ createdAt: day(3) })] };
    expect(packs(await withLoosePacks(db, order))).toEqual([1, 4]);
    expect(four.unitsPerBox).toBe(4);
    expect(db.auditLog.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("a stored size of 1", () => {
  const stored = { ...line(), id: "ii-1", qty: 24 };

  it("is the same count as a loose bill line stored without a size", () => {
    expect(sameAxis(stored, { ...line({ product: undefined, unitsPerBox: 1 }), qty: 20 })).toBe(
      true,
    );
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
