import { readFileSync } from "node:fs";
import path from "node:path";
import type { ApiProduct } from "./api/products";
import { PACK_PRICE_WORDS, packPriceWords } from "./pack-price-words";

/** W-3404 W1: what is said after a box size changes, on every row of the decision's table. */
const CHECK =
  "Quantities on standing orders and recurring invoices, and customers' own prices, now count the same way: check them first.";

/** Size `from` to `to` (null: no size) at `pricePerUnit`, tiers 2 to 5 in `tiers`. */
const words = (
  unit: string,
  from: number | null,
  to: number | null,
  pricePerUnit: string,
  tiers: string[] = [],
  labels?: Record<string, string>,
) => {
  const [priceTier2, priceTier3, priceTier4, priceTier5] = tiers;
  const now = {
    ...{ unit, unitsPerBox: to, pricePerUnit },
    ...{ priceTier2, priceTier3, priceTier4, priceTier5 },
  };
  return packPriceWords(
    "Widget",
    { unit, unitsPerBox: from },
    now as unknown as ApiProduct,
    labels,
  );
};

describe("packPriceWords", () => {
  it.each([
    [
      "the price is for a piece",
      words("each", null, 5, "15.00"),
      "$15.00 is now for a box of 5 ($3.00 a piece). To sell a box of 5 at $15.00 a piece, the price needs to be $75.00.",
    ],
    [
      "set tiers that differ from the price are named",
      words("each", null, 5, "15.00", ["13.00", "15.00", "0", "12.00"]),
      "$15.00 is now for a box of 5 ($3.00 a piece). To sell a box of 5 at $15.00 a piece, the price needs to be $75.00 (Tier 2: $65.00, Tier 5: $60.00).",
    ],
    [
      "a tier under the business's own name",
      words("each", null, 5, "15.00", ["13.00"], { "2": "Jobber" }),
      "$15.00 is now for a box of 5 ($3.00 a piece). To sell a box of 5 at $15.00 a piece, the price needs to be $75.00 (Jobber: $65.00).",
    ],
    [
      "the price is for a box already",
      words("each", null, 5, "75.00"),
      "$75.00 is now for a box of 5 ($15.00 a piece). To sell a box of 5 at $75.00 a piece, the price needs to be $375.00.",
    ],
    [
      "dozen",
      words("dozen", null, 12, "15.00"),
      "$15.00 is now for a box of 12 ($1.25 a piece). To sell a box of 12 at $15.00 a piece, the price needs to be $180.00.",
    ],
    [
      "tray",
      words("tray", null, 30, "9.00"),
      "$9.00 is now for a box of 30 ($0.30 a piece). To sell a box of 30 at $9.00 a piece, the price needs to be $270.00.",
    ],
    [
      "bag",
      words("bag", null, 10, "20.00"),
      "$20.00 is now for a box of 10 ($2.00 a piece). To sell a box of 10 at $20.00 a piece, the price needs to be $200.00.",
    ],
    [
      "pallet",
      words("pallet", null, 48, "900.00"),
      "$900.00 is now for a box of 48 ($18.75 a piece). To sell a box of 48 at $900.00 a piece, the price needs to be $43,200.00.",
    ],
    [
      "cs",
      words("cs", null, 12, "120.00"),
      "$120.00 is now for a box of 12 ($10.00 a piece). To sell a box of 12 at $120.00 a piece, the price needs to be $1,440.00.",
    ],
    [
      "a piece price that isn't whole cents",
      words("can", null, 12, "1.25"),
      "$1.25 is now for a box of 12 (about $0.10 a piece). To sell a box of 12 at $1.25 a piece, the price needs to be $15.00.",
    ],
    [
      "case 12 to 24",
      words("Case", 12, 24, "120.00"),
      "$120.00 is now for a case of 24 ($5.00 a piece). To sell a case of 24 at $10.00 a piece, the price needs to be $240.00.",
    ],
    [
      "5 to 6",
      words("each", 5, 6, "75.00", ["65.00"]),
      "$75.00 is now for a box of 6 ($12.50 a piece). To sell a box of 6 at $15.00 a piece, the price needs to be $90.00 (Tier 2: $78.00).",
    ],
    [
      "50 typed by mistake, then 5",
      words("each", 50, 5, "15.00"),
      "$15.00 is now for a box of 5 ($3.00 a piece). To sell a box of 5 at $0.30 a piece, the price needs to be $1.50.",
    ],
    [
      "3 to 6, not whole cents",
      words("each", 3, 6, "10.00"),
      "$10.00 is now for a box of 6 (about $1.67 a piece). To sell a box of 6 at about $3.33 a piece, the price needs to be $20.00.",
    ],
    [
      "size taken away",
      words("each", 5, null, "75.00", ["65.00"]),
      "$75.00 is now for a quantity of 1. To sell one piece at $15.00, the price needs to be $15.00 (Tier 2: $13.00).",
    ],
    [
      "a size set by mistake taken away",
      words("each", 5, null, "15.00"),
      "$15.00 is now for a quantity of 1. To sell one piece at $3.00, the price needs to be $3.00.",
    ],
    [
      "dozen, size taken away",
      words("dozen", 12, null, "15.00"),
      "$15.00 is now for a quantity of 1. To sell one piece at $1.25, the price needs to be $1.25.",
    ],
    [
      "3 taken away, not whole cents",
      words("each", 3, null, "10.00"),
      "$10.00 is now for a quantity of 1. To sell one piece at about $3.33, the price needs to be $3.33.",
    ],
  ])("%s", (_row, said, text) => {
    expect(said).toEqual({
      id: PACK_PRICE_WORDS,
      description: `Widget: the price didn't change, so ${text} ${CHECK}`,
    });
  });

  it.each([
    ["a case with no size before", words("Case", null, 12, "120.00")],
    ["a case with no size after", words("case", 12, null, "120.00")],
    ["price 0", words("each", null, 5, "0")],
    ["a price that rounds to 0.00", words("each", 500, null, "1.00")],
    ["a tier that rounds to 0.00", words("each", 500, null, "15.00", ["1.00"])],
    ["no size to 1", words("each", null, 1, "15.00")],
    ["the same size", words("each", 5, 5, "15.00")],
  ])("no words: %s", (_row, said) => {
    expect(said).toBeNull();
  });

  it("pin: both screens that save a size through usePackReadingSave show the words", () => {
    const dir = path.join(__dirname, "../app/(dashboard)/products");
    for (const file of ["page.tsx", "[id]/page.tsx"]) {
      const src = readFileSync(path.join(dir, file), "utf8");
      expect(src).toContain("usePackReadingSave(updateProduct)");
      expect(src).toMatch(/packPriceWords\(/);
    }
  });
});
