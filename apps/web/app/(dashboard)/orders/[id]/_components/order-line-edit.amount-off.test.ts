import * as fs from "fs";
import * as path from "path";
import {
  endRefusalOnPriceWrite,
  refusedAmountOffTitle,
  type EditItemState,
} from "./order-line-edit";

/** W-1764: the pure helpers behind the web order edit's amount-off refusal. Placeholder names only. */
const line = (extra: Partial<EditItemState>): EditItemState =>
  ({
    id: "li-1",
    productId: "p1",
    productName: "Sample Cola 24pk",
    basePrice: 5,
    unitPrice: 5,
    qty: 1,
    ...extra,
  }) as EditItemState;

describe("refusedAmountOffTitle (W-1764)", () => {
  it("names the line and the most that can come off", () => {
    expect(refusedAmountOffTitle([line({ refusedOff: 45 })])).toBe(
      "The amount off for Sample Cola 24pk is more than its price. Enter $5.00 or less to save.",
    );
  });

  it("skips a cancelled and a pack-locked line, finds an unlisted line", () => {
    const cancelled = line({ id: "a", refusedOff: 45, cancelled: true });
    const locked = line({ id: "b", refusedOff: 45, packLocked: true });
    const unlisted = line({
      id: "c",
      refusedOff: 45,
      isUnlisted: true,
      productId: undefined as unknown as string,
      productName: "Sample Freight",
    });
    expect(refusedAmountOffTitle([cancelled, locked])).toBeNull();
    expect(refusedAmountOffTitle([cancelled, locked, unlisted])).toBe(
      "The amount off for Sample Freight is more than its price. Enter $5.00 or less to save.",
    );
    expect(refusedAmountOffTitle([line({})])).toBeNull();
  });
});

describe("endRefusalOnPriceWrite (W-1764)", () => {
  it("a price or anchor write ends the refusal; the refusal's own write keeps it", () => {
    expect(endRefusalOnPriceWrite({ unitPrice: 4 })).toStrictEqual({
      unitPrice: 4,
      refusedOff: undefined,
    });
    expect(endRefusalOnPriceWrite({ basePrice: 6 })).toStrictEqual({
      basePrice: 6,
      refusedOff: undefined,
    });
    expect(endRefusalOnPriceWrite({ unitPrice: 5, refusedOff: 45 })).toEqual({
      unitPrice: 5,
      refusedOff: 45,
    });
    expect(Object.keys(endRefusalOnPriceWrite({ qty: 2 }))).toEqual(["qty"]);
  });

  it("update() sends every patch through endRefusalOnPriceWrite (source pin)", () => {
    const src = fs.readFileSync(path.join(__dirname, "order-line-edit.tsx"), "utf8");
    const start = src.indexOf("function update(");
    expect(start).toBeGreaterThan(-1);
    const rest = src.slice(start);
    const body = rest.slice(0, rest.search(/\r?\n {2}\}\r?\n/));
    expect(body).toContain("endRefusalOnPriceWrite");
  });
});
