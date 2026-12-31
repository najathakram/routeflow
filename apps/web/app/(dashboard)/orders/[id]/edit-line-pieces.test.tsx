/**
 * W-3685: the edit builder counts a line's loose pieces once and names what was delivered in the line's own units.
 * The stock figure is what `settleStockForEdit` compares: the order's pieces after the save less the pieces it holds.
 * A changed count is whole units (`storedUnitSplit` answers null), so 3 Cases of 12 + 8 pcs made 4 Cases is 48 - 44 = 4.
 */
import * as React from "react";
import { renderHook } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import type { OrderItem } from "@/lib/api/orders";
import { lineStockViews, type StockLine } from "@/lib/line-stock";
import {
  buildEditItemFromLine,
  EditableLineItems,
  type EditItemState,
} from "./_components/order-line-edit";
import { savedPiecesByProduct, useEditLineStock } from "./edit-line-stock";

jest.mock("@/lib/api/stock-availability", () => ({
  useLineStockViews: (args: { lines: StockLine[]; savedPiecesByProduct?: Map<string, number> }) =>
    lineStockViews({
      ...args,
      failed: false,
      fetching: false,
      availability: {
        allowOversell: true,
        items: ["p1", "p2"].map((productId) => ({ productId, availablePieces: 1 })),
      } as never,
    }),
}));
jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => false,
  useProductUnits: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }) },
}));

const load = (over: Record<string, unknown>, now: Partial<EditItemState> = {}): EditItemState => ({
  ...buildEditItemFromLine({
    id: "l1",
    productId: "p1",
    qty: 10,
    unitPrice: 10,
    subtotal: 100,
    product: { name: "Acme Widget", unit: "each", unitsPerBox: null },
    ...over,
  } as unknown as OrderItem),
  ...now,
});

const box = (pack: number) => ({
  product: { name: "Acme Widget", unit: "BOX", unitsPerBox: pack },
});
const cases = (
  qty: number,
  boxes: number | null,
  pieces: number | null,
  pack: number | null = 12,
) => ({
  ...{ product: { name: "Acme Widget", unit: "case", unitsPerBox: pack } },
  ...{ qty, boxes, pieces, unitsPerBox: pack, unitLabel: "Case" },
});
const LOOSE = cases(44, 3, 8); // 3 Cases + 8 pcs
const ONLY_LOOSE = cases(8, 0, 8); // 0 Cases + 8 pcs
const TWO_BOXES = { ...box(10), qty: 20, boxes: 2, pieces: 0, unitsPerBox: 10 };
const plain = (now: Partial<EditItemState>) => load({ id: "l2" }, now); // 10 pieces saved

type StockRow = [name: string, items: EditItemState[], asks: number | undefined, status?: string];
const STOCK: StockRow[] = [
  ["plain 10, made 15", [load({}, { qty: 15 })], 5],
  ["2 boxes of 10 sold as boxes, made 3", [load({ ...box(10), qty: 2 }, { qty: 3 })], 10],
  ["split 2 boxes of 10, made 25 pieces", [load(TWO_BOXES, { qty: 25 })], 5],
  ["3 Cases, made 4", [load(cases(36, 3, 0), { qty: 4 })], 12],
  ["3 Cases + 8, untouched", [load(LOOSE)], 0],
  ["3 Cases + 8, made 4 Cases", [load(LOOSE, { qty: 4 })], 4],
  ["3 Cases + 8, made 2 Cases", [load(LOOSE, { qty: 2 })], 0],
  ["3 Cases + 8, made 50 Each", [load(LOOSE, { qty: 50, unitLabel: "Each", unitsPerBox: 1 })], 6],
  [
    "3 Cases + 8, swapped for 44 of another product",
    [load(LOOSE, { productId: "p2", qty: 44, unitLabel: undefined, unitsPerBox: null })],
    44,
  ],
  ["3 Cases + 8 on a draft", [load(LOOSE)], 44, "DRAFT"],
  ["3 Cases + 8 made 4, 10 more on a second line", [load(LOOSE, { qty: 4 }), plain({})], 4],
  ["3 Cases + 8 taken off, 10 made 60", [load(LOOSE, { cancelled: true }), plain({ qty: 60 })], 6],
  ["0 Cases + 8, untouched", [load(ONLY_LOOSE)], 0],
  [
    "0 Cases + 8 taken off, 10 made 20",
    [load(ONLY_LOOSE, { cancelled: true }), plain({ qty: 20 })],
    2,
  ],
  ["0 Cases + 8 and 10 on a draft", [load(ONLY_LOOSE), plain({})], 18, "DRAFT"],
  ["3 Cases of an unknown size, made 4", [load(cases(36, 3, 0, null), { qty: 4 })], undefined],
];

describe("the pieces an edit asks the shelf for", () => {
  it.each(STOCK)("%s", (_name, items, asks, status = "CONFIRMED") => {
    const { result } = renderHook(() => useEditLineStock(items, status));
    const live = items.filter((it) => !it.cancelled);
    const view = result.current.get(live[live.length - 1].id);
    expect(view?.state === "ready" ? view.requestedPieces : undefined).toBe(asks);
  });

  it("3 Cases of 12 + 8 pcs holds 44 pieces, 0 Cases + 8 pcs holds 8", () => {
    expect(savedPiecesByProduct([load(LOOSE)]).get("p1")).toBe(44);
    expect(savedPiecesByProduct([load(ONLY_LOOSE)]).get("p1")).toBe(8);
  });
});

type NoteRow = [
  says: string,
  line: Record<string, unknown>,
  delivered: number,
  now?: Partial<EditItemState>,
];
const NOTES: NoteRow[] = [
  ["10 each", {}, 10],
  ["2 BOX", { ...box(10), qty: 2 }, 2],
  ["2 boxes", TWO_BOXES, 20],
  ["1 box + 3 pcs", TWO_BOXES, 13],
  ["3 Cases", cases(36, 3, 0), 36],
  ["3 Cases + 8 pcs", LOOSE, 44],
  ["8 pcs", ONLY_LOOSE, 8],
  ["5 Each", { ...box(10), qty: 5, unitLabel: "Each", unitsPerBox: 1 }, 5],
  // the pack is not known: the plain number and unit
  ["8 BOX", { ...box(10), qty: 8, boxes: 0, pieces: 8, subtotal: 33 }, 8],
  // what was delivered keeps its unit while the line moves to another
  ["2 BOX", { ...box(10), qty: 2 }, 2, { unit: "Case", unitLabel: "Case", qty: 1 }],
];

describe("the note on a delivered line an admin may correct", () => {
  it.each(NOTES)("Delivered: %s", (says, line, deliveredQty, ...[now]) => {
    renderWithProviders(
      <EditableLineItems
        items={[load({ ...line, deliveredQty, lineEditMode: "CORRECT" }, now)]}
        onChange={() => {}}
        onAdd={() => {}}
        onDelete={() => {}}
        canEditPrice
        tierPriceFor={() => 10}
        isSpecialTierFor={() => false}
        tierForProductId={() => 1}
        pricingReady
      />,
    );
    expect(screen.getByTestId("correctable-note").textContent).toContain(
      `Delivered: ${says}. Changing this`,
    );
  });
});
