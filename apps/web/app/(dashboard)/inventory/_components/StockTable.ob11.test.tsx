import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { StockTable, type StockItem } from "./StockTable";
import { stockKpis, visibleStockRows } from "./stock-kpis";

const push = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  usePathname: () => "/inventory",
  useSearchParams: () => new URLSearchParams(),
}));

function item(over: Partial<StockItem> & { id: string; name: string }): StockItem {
  return {
    unit: "case",
    currentStock: 50,
    reorderPoint: null,
    averageCost: 2,
    totalValue: 100,
    unitsPerBox: 24,
    isActive: true,
    ...over,
  } as StockItem;
}

const ROWS: StockItem[] = [
  item({ id: "p-ok", name: "Acme Alpha", currentStock: 50, reorderPoint: 20 }),
  item({ id: "p-out", name: "Acme Bravo", currentStock: 0, totalValue: 0 }),
  item({ id: "p-low", name: "Acme Charlie", currentStock: 3, unitsPerBox: null, unit: "kg" }),
  item({ id: "p-off", name: "Acme Retired", currentStock: 4, totalValue: 40, isActive: false }),
];

function renderTable(showInactive = false) {
  return render(
    <StockTable
      stockItems={ROWS}
      stockSearch=""
      missingCostOnly={false}
      sectionFilter=""
      showInactive={showInactive}
      sectionNameById={new Map()}
      setAdjustPreselectId={jest.fn()}
      setShowAdjustModal={jest.fn()}
      onSetCost={jest.fn()}
      variantInfoById={new Map()}
      onAssignToVariants={jest.fn()}
    />,
  );
}

const rowOf = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;

describe("OB-11 inventory stock table", () => {
  beforeEach(() => push.mockClear());

  it("hides inactive rows by default and shows them, badged, behind the chip (F030, F109)", () => {
    const { unmount } = renderTable(false);
    expect(screen.queryByText("Acme Retired")).toBeNull();
    unmount();
    renderTable(true);
    expect(within(rowOf("Acme Retired")).getByText("Inactive")).toBeTruthy();
  });

  it("badges each row with the one shared stock status (F103)", () => {
    renderTable();
    expect(within(rowOf("Acme Alpha")).getByText("In stock")).toBeTruthy();
    expect(within(rowOf("Acme Bravo")).getByText("Out of stock")).toBeTruthy();
    expect(within(rowOf("Acme Charlie")).getByText("Low stock")).toBeTruthy();
  });

  it("shows the piece count bold and the box breakdown muted on its own line (F101)", () => {
    renderTable();
    const row = rowOf("Acme Alpha");
    const main = within(row).getByText("50 pcs");
    expect(main.className).toMatch(/font-semibold|font-bold/);
    const breakdown = within(row).getByText(/2 boxes \+ 2 pcs/);
    expect(breakdown.className).toMatch(/text-navy\/(60|70)/);
    expect(breakdown).not.toBe(main);
  });

  it("shows the reorder level when one is set (F105)", () => {
    renderTable();
    expect(within(rowOf("Acme Alpha")).getByText("Reorder at 20")).toBeTruthy();
    expect(within(rowOf("Acme Bravo")).queryByText(/Reorder at/)).toBeNull();
  });

  it("right-aligns the number columns with tabular digits and keeps headers on one line (F106, F107)", () => {
    renderTable();
    for (const name of ["Per Box", "Unit cost", "Total value"]) {
      const th = screen.getByText(name).closest("th") as HTMLElement;
      expect(th.className).toMatch(/whitespace-nowrap/);
      expect(th.className).toMatch(/text-right/);
    }
    const cells = rowOf("Acme Alpha").querySelectorAll("td");
    for (const i of [4, 5, 6]) {
      expect(cells[i].className).toMatch(/text-right/);
      expect(cells[i].className).toMatch(/tabular-nums/);
    }
  });

  it("opens the product when the row is clicked, but not when an action inside it is (F091)", () => {
    renderTable();
    fireEvent.click(within(rowOf("Acme Alpha")).getByRole("button", { name: "Adjust" }));
    expect(push).not.toHaveBeenCalled();
    fireEvent.click(within(rowOf("Acme Alpha")).getByText("In stock"));
    expect(push).toHaveBeenCalledWith("/products/p-ok");
  });
});

describe("OB-11 inactive chip leaves Stock value alone", () => {
  it("visibleStockRows drops inactive rows only when the chip is off", () => {
    expect(visibleStockRows(ROWS, false).map((r) => r.id)).toEqual(["p-ok", "p-out", "p-low"]);
    expect(visibleStockRows(ROWS, true)).toHaveLength(4);
  });

  it("the Stock value KPI is identical chip on or off and still counts inactive stock", () => {
    const off = stockKpis(ROWS);
    expect(off.stockValue).toBe(240);
    expect(stockKpis(visibleStockRows(ROWS, true)).stockValue).toBe(off.stockValue);
  });
});
