import { billPackOf } from "../invoices/unit-line-bill-guard";
import { resolvePackFactors } from "./line-pack-factors";

/** W-3345: a plain line's own recorded pack, used only when every line of the product on the order was sold at that size. */
const line = (id: string, packAtSale: number | null, over: object = {}) => ({
  ...{ id, productId: "p", qty: 10, boxes: null, pieces: null, unitsPerBox: null },
  ...{ unitLabel: null, product: { unitsPerBox: 12 }, packAtSale },
  ...over,
});
type Line = ReturnType<typeof line>;
const factorsOf = async (lines: Line[]) => {
  const loadInvoiceItems = async () => new Map();
  const out = await resolvePackFactors({ orderId: "o", lines, loadInvoiceItems });
  return lines.map((l) => {
    const f = out.get(l.id);
    return f && "factor" in f ? f.factor : f ? "unknown" : "pieces";
  });
};
const billed = (lines: Line[]) => billPackOf(lines[0], null, 12, lines);
const REMOVED = { product: { unitsPerBox: null } };

describe("W-3345: the pack a line was sold in, for returns and bills", () => {
  it.each([
    ["sold at 24, pack now 12", [line("a", 24)], [24], 24],
    ["sold at 24, pack removed", [line("a", 24, REMOVED)], [24], 24],
    ["two lines sold at 24", [line("a", 24), line("b", 24)], [24, 24], 24],
    // as before
    ["not known", [line("a", null)], ["unknown"], 12],
    ["sold with no pack", [line("a", 1)], ["unknown"], 12],
    ["beside a line sold at 12", [line("a", 24), line("b", 12)], ["unknown", "unknown"], 12],
    ["beside a line not known", [line("a", 24), line("b", null)], ["unknown", "unknown"], 12],
    ["beside a named unit of 6", [line("a", 24), line("b", null, { unitsPerBox: 6, unitLabel: "Case" })], ["unknown", "unknown"], 12], // prettier-ignore
    ["filled from a bill, not known", [line("a", null, { unitsPerBox: 24 })], ["unknown"], 24],
  ] as Array<[string, Line[], unknown[], number]>)("%s", async (_name, lines, factors, bill) => {
    expect(await factorsOf(lines)).toEqual(factors);
    expect(billed(lines)).toBe(bill);
  });
});
