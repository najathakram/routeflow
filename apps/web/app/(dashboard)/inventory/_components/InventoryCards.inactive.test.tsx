import * as React from "react";
import { render, screen } from "@testing-library/react";
import { InventoryCards } from "./InventoryCards";

jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useMaySeeCost: () => true,
}));

const base = {
  id: "p1",
  name: "Acme Alpha",
  unit: "pcs",
  currentStock: 7,
  averageCost: 1,
  totalValue: 7,
};
const noop = jest.fn();

function renderCards(isActive: boolean) {
  return render(
    <InventoryCards
      items={[{ ...base, isActive }]}
      sectionNameById={new Map()}
      variantInfoById={new Map()}
      onSetCost={noop}
      onAdjust={noop}
      onAssignToVariants={noop}
    />,
  );
}

describe("InventoryCards inactive badge (OB-11)", () => {
  it("an inactive product wears Inactive instead of a stock status", () => {
    renderCards(false);
    expect(screen.getByText("Inactive")).toBeInTheDocument();
    expect(screen.queryByText("In stock")).toBeNull();
  });
  it("an active product keeps its stock status", () => {
    renderCards(true);
    expect(screen.getByText("In stock")).toBeInTheDocument();
    expect(screen.queryByText("Inactive")).toBeNull();
  });
});
