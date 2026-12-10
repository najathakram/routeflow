import * as React from "react";
import { render, screen, within } from "@testing-library/react";
import type { OrderItem } from "@/lib/api/orders";
import { OrderLineItemCards } from "./OrderLineItemCards";
import { OrderLineItemsTable } from "./OrderLineItemsTable";

/**
 * W-666: a plain quantity (no boxes, no pieces, no named unit) carries its unit on the order detail
 * screen, in the table's Qty cell and on the cards. Display only; named-unit and boxed lines are pinned
 * byte-identical. Fixtures are placeholders.
 */
function line(over: Record<string, unknown> = {}): OrderItem {
  return {
    id: "li-1",
    productId: "p-1",
    product: { id: "p-1", name: "Sample Cola 12oz", unit: "bottle" },
    qty: 7,
    unitPrice: 10,
    priceType: "STANDARD",
    status: "PENDING",
    subtotal: 70,
    deliveredQty: 0,
    ...over,
  } as unknown as OrderItem;
}

const qtyCell = () => {
  const cell = document.querySelector('td[data-label="Qty"]');
  if (!cell) throw new Error("no Qty cell");
  return cell as HTMLElement;
};
const table = (l: OrderItem) =>
  render(<OrderLineItemsTable lineItems={[l]} orderStatus="CONFIRMED" total={70} />);
const cards = (l: OrderItem) =>
  render(<OrderLineItemCards lineItems={[l]} orderStatus="CONFIRMED" total={70} />);

const PLAIN: Array<[string, Record<string, unknown>, string]> = [
  ["a bottle line", {}, "7 bottles"],
  ["an each line", { product: { id: "p-1", name: "Sample Item", unit: "each" } }, "7 each"],
  ["quantity 1 is singular", { qty: 1 }, "1 bottle"],
  ["a fractional quantity", { qty: 2.5 }, "2.5 bottles"],
  ["a negative quantity", { qty: -3 }, "-3 bottles"],
  ["a custom item with no product", { productId: null, product: null }, "7 each"],
  [
    "a product with a blank unit",
    { product: { id: "p-1", name: "Sample Item", unit: "" } },
    "7 each",
  ],
  ["an invariant word (kg)", { product: { id: "p-1", name: "Sample Rice", unit: "kg" } }, "7 kg"],
];

describe("W-666 table: a plain quantity carries its unit", () => {
  it.each(PLAIN)("%s", (_n, over, text) => {
    table(line(over));
    expect(qtyCell()).toHaveTextContent(new RegExp(`^${text}$`));
  });

  it("keeps the mono number, right alignment and data-label", () => {
    table(line());
    const cell = qtyCell();
    expect(cell).toHaveAttribute("data-label", "Qty");
    expect(cell.className).toContain("text-right");
    expect(cell.querySelector("span.mono")).not.toBeNull();
  });

  it("keeps the 'N free' promo line under the quantity", () => {
    table(line({ promoFreeUnits: 2 }));
    expect(within(qtyCell()).getByText("2 free")).toBeInTheDocument();
    expect(qtyCell()).toHaveTextContent("7 bottles2 free");
    // Separate elements: the quantity text and the promo text never run together in one node.
    const qty = within(qtyCell()).getByText("7 bottles");
    const free = within(qtyCell()).getByText("2 free");
    expect(qty).not.toBe(free);
    expect(qty.contains(free)).toBe(false);
    expect(free.contains(qty)).toBe(false);
  });

  it("pin: a named-unit line reads '3 Cases', no tooltip, unchanged", () => {
    table(line({ qty: 36, boxes: 3, pieces: 0, unitsPerBox: 12, unitLabel: "Case", subtotal: 70 }));
    expect(qtyCell()).toHaveTextContent(/^3 Cases$/);
    expect(qtyCell().querySelector("[title]")).toBeNull();
  });

  it("pin: a boxed line reads its split with the 'N pcs total' tooltip, unchanged", () => {
    table(line({ qty: 27, boxes: 2, pieces: 3, unitsPerBox: 12 }));
    expect(qtyCell()).toHaveTextContent(/^2 boxes \+ 3 pcs$/);
    expect(qtyCell().querySelector('[title="27 pcs total"]')).not.toBeNull();
  });

  it("pin: a named-unit line with no split (factor 1) keeps its own text", () => {
    table(line({ qty: 3, unitLabel: "Piece" }));
    expect(qtyCell()).toHaveTextContent(/^3 Piece$/);
  });
});

describe("W-666 cards: a plain quantity carries its unit", () => {
  it.each(PLAIN)("%s", (_n, over, text) => {
    cards(line(over));
    expect(screen.getByText(`${text} × $10.00`)).toBeInTheDocument();
  });

  it("pin: a named-unit line reads '3 Cases · $30.00 / Case of 12', unchanged", () => {
    cards(
      line({ qty: 36, boxes: 3, pieces: 0, unitsPerBox: 12, unitLabel: "Case", unitPrice: 30 }),
    );
    expect(screen.getByText("3 Cases · $30.00 / Case of 12")).toBeInTheDocument();
  });

  it("pin: a boxed line reads its split with the 'N pcs total' tooltip, unchanged", () => {
    cards(line({ qty: 27, boxes: 2, pieces: 3, unitsPerBox: 12 }));
    const el = screen.getByText("2 boxes + 3 pcs · $10.00 / box of 12");
    expect(el).toHaveAttribute("title", "27 pcs total");
  });

  it("pin: a named-unit line with no split (factor 1) keeps its own text", () => {
    cards(line({ qty: 3, unitLabel: "Piece" }));
    expect(screen.getByText("3 Piece × $10.00")).toBeInTheDocument();
  });
});

const canProduct = { id: "p-1", name: "Sample Cola 12oz", unit: "can", unitsPerBox: 12 };
const caseProduct = { id: "p-1", name: "Sample Cola 12oz", unit: "case", unitsPerBox: 12 };
const PACK: Array<[string, Record<string, unknown>, string]> = [
  [
    "(a) pack product, piece-word unit",
    { product: canProduct, unitsPerBox: 12, unitPrice: 30 },
    "3 boxes",
  ],
  [
    "(b) pack product, pack-word unit",
    { product: caseProduct, unitsPerBox: 12, unitPrice: 30 },
    "3 boxes",
  ],
];
const EDGE: Array<[string, Record<string, unknown>, string]> = [
  ["qty 0", { qty: 0 }, "0 bottles"],
  ["qty 0.5", { qty: 0.5 }, "0.5 bottles"],
  ["qty -1 is singular", { qty: -1 }, "-1 bottle"],
  ["qty -3", { qty: -3 }, "-3 bottles"],
  ["unit 'unit'", { product: { id: "p-1", name: "Sample Item", unit: "unit" } }, "7 each"],
  ["unit 'Each'", { product: { id: "p-1", name: "Sample Item", unit: "Each" } }, "7 each"],
];

describe("W-666 round 1: a pack line's quantity uses the word its price is quoted per", () => {
  it.each(PACK)("table %s", (_n, over, text) => {
    table(line({ qty: 3, ...over }));
    expect(qtyCell()).toHaveTextContent(new RegExp(`^${text}$`));
    const note = screen.getByTestId("line-unit-price-unit").textContent ?? "";
    expect(note).toBe("/ box");
    expect(qtyCell().textContent?.endsWith(note.replace("/ ", "").concat("es"))).toBe(true);
  });

  it.each(PACK)("cards %s", (_n, over, text) => {
    cards(line({ qty: 3, ...over }));
    expect(screen.getByText(`${text} × $30.00`)).toBeInTheDocument();
  });

  it("a pack line with qty 1 reads '1 box'", () => {
    table(line({ qty: 1, product: canProduct, unitsPerBox: 12 }));
    expect(qtyCell()).toHaveTextContent(/^1 box$/);
  });

  it("pin: a boxed line on a pack product keeps its split text", () => {
    table(line({ qty: 27, boxes: 2, pieces: 3, unitsPerBox: 12, product: canProduct }));
    expect(qtyCell()).toHaveTextContent(/^2 boxes \+ 3 pcs$/);
    cards(line({ id: "li-2", qty: 27, boxes: 2, pieces: 3, unitsPerBox: 12, product: canProduct }));
    expect(screen.getByText("2 boxes + 3 pcs · $10.00 / box of 12")).toBeInTheDocument();
  });
});

describe("W-666 round 1: edge quantities and unit spellings", () => {
  it.each(EDGE)("table %s", (_n, over, text) => {
    table(line(over));
    expect(qtyCell()).toHaveTextContent(new RegExp(`^${text}$`));
  });
  it.each(EDGE)("cards %s", (_n, over, text) => {
    cards(line(over));
    expect(screen.getByText(`${text} × $10.00`)).toBeInTheDocument();
  });
});

const word = (unit: string) => ({ product: { id: "p-1", name: "Sample Item", unit } });
const AS_STORED: Array<[string, Record<string, unknown>, string]> = [
  ["EA", word("EA"), "7 EA"],
  ["CASE", word("CASE"), "7 CASE"],
  ["6 pack", word("6 pack"), "7 6 pack"],
  ["lbs", { ...word("lbs"), qty: 1 }, "1 lbs"],
  ["units", { ...word("units"), qty: 1 }, "1 units"],
  ["kg", word("kg"), "7 kg"],
];

describe("W-666 round 1: a unit that is not one lowercase word prints as stored", () => {
  it.each(AS_STORED)("table %s", (_n, over, text) => {
    table(line(over));
    expect(qtyCell()).toHaveTextContent(new RegExp(`^${text}$`));
  });
  it.each(AS_STORED.slice(0, 2))("cards %s", (_n, over, text) => {
    cards(line(over));
    expect(screen.getByText(`${text} × $10.00`)).toBeInTheDocument();
  });
  it("still agrees 'bottle' with the quantity", () => {
    table(line({ qty: 1 }));
    expect(qtyCell()).toHaveTextContent(/^1 bottle$/);
  });
});

describe("W-666 round 1: a pack product's plain line with no pack of its own, or a blank unit", () => {
  const noOwnPack = { qty: 3, unitPrice: 30, product: canProduct };
  const blankUnit = (unit: string | null) => ({
    qty: 3,
    unitPrice: 30,
    unitsPerBox: 12,
    product: { ...canProduct, unit },
  });

  it("table: no own pack on the line reads '3 boxes', price cell '/ box'", () => {
    table(line(noOwnPack));
    expect(qtyCell()).toHaveTextContent(/^3 boxes$/);
    expect(screen.getByTestId("line-unit-price-unit")).toHaveTextContent("/ box");
  });

  it("cards: no own pack on the line reads '3 boxes × $30.00'", () => {
    cards(line(noOwnPack));
    expect(screen.getByText("3 boxes × $30.00")).toBeInTheDocument();
  });

  it.each([
    ["empty string", ""],
    ["null", null],
  ])("table: blank unit (%s)", (_n, unit) => {
    table(line(blankUnit(unit)));
    expect(qtyCell()).toHaveTextContent(/^3 boxes$/);
  });

  it.each([
    ["empty string", ""],
    ["null", null],
  ])("cards: blank unit (%s)", (_n, unit) => {
    cards(line(blankUnit(unit)));
    expect(screen.getByText("3 boxes × $30.00")).toBeInTheDocument();
  });
});
