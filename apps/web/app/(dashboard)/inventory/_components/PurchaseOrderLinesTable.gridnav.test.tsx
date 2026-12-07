/**
 * @jest-environment jsdom
 */
import * as React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { PurchaseOrderLinesTable } from "./PurchaseOrderLinesTable";
import { emptyEditLine, type EditLine } from "./purchase-orders-edit";

const mk = (qty: string, unitCost: string): EditLine => ({ ...emptyEditLine(), qty, unitCost });

function Grid() {
  const [lines, setLines] = React.useState([mk("1", "2"), mk("3", "4")]);
  return (
    <PurchaseOrderLinesTable
      lines={lines}
      setLines={setLines}
      products={[]}
      received={false}
      fallbackName={() => "Item"}
    />
  );
}

describe("PurchaseOrderLinesTable grid keyboard nav (W-1484)", () => {
  it("Enter and ArrowDown move qty down a row; ArrowRight moves qty to cost; Escape restores", () => {
    render(<Grid />);
    const qty = screen.getAllByLabelText("Quantity") as HTMLInputElement[];
    const cost = screen.getAllByLabelText(/^Cost per/) as HTMLInputElement[];
    qty[0].focus();
    fireEvent.keyDown(qty[0], { key: "Enter" });
    expect(document.activeElement).toBe(qty[1]);
    fireEvent.keyDown(qty[1], { key: "ArrowUp" });
    expect(document.activeElement).toBe(qty[0]);
    fireEvent.keyDown(qty[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(qty[1]);
    fireEvent.keyDown(qty[1], { key: "ArrowRight" });
    expect(document.activeElement).toBe(cost[1]);
    fireEvent.change(cost[1], { target: { value: "9" } });
    fireEvent.keyDown(cost[1], { key: "Escape" });
    expect(cost[1].value).toBe("4");
  });
});
