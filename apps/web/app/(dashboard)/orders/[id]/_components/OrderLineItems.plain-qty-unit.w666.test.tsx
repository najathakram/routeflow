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
