/**
 * W-1483 P2 (R-420 item 5): "Purchase charge" (LANDED_COST) has a label, so a row would read correctly, but nothing writes
 * the type until P6 ships it, so the type filter does not offer it.
 */
import * as React from "react";
import { render, screen, within } from "@testing-library/react";
import MovementsPage from "./page";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/page-title-context", () => ({
  usePageTitle: () => ({ setTitle: jest.fn() }),
}));
let movements: unknown = { data: [] };
jest.mock("@/lib/api/inventory", () => ({
  useStockMovements: () => ({ data: movements, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: { data: [] } }),
}));
jest.mock("@/lib/hooks/useUrlPage", () => ({
  useUrlPage: () => [1, jest.fn()],
  useClampPage: () => undefined,
}));
jest.mock("./_components/MovementsExportButton", () => ({
  MovementsExportButton: () => null,
}));

const typeOptions = () => {
  const select = screen.getByRole("option", { name: "All types" }).closest("select")!;
  return within(select)
    .getAllByRole("option")
    .map((o) => (o as HTMLOptionElement).value);
};

describe("MovementsPage type filter", () => {
  it("does not offer LANDED_COST", () => {
    render(<MovementsPage />);
    expect(typeOptions()).not.toContain("LANDED_COST");
    expect(screen.queryByRole("option", { name: "Purchase charge" })).toBeNull();
  });

  it("still offers every other movement type", () => {
    render(<MovementsPage />);
    expect(typeOptions()).toEqual([
      "",
      "PURCHASE",
      "SALE",
      "ADJUSTMENT",
      "RETURN",
      "WRITE_OFF",
      "COST_BASIS",
    ]);
  });
});

describe("MovementsPage follows the shared cost rule", () => {
  const row = {
    id: "m1",
    type: "PURCHASE",
    quantity: "5",
    unitCost: null,
    createdAt: "2026-10-02T00:00:00.000Z",
    product: { id: "p1", name: "Widget", unit: "ea" },
  };
  afterEach(() => {
    movements = { data: [] };
  });

  it("a hidden unit cost reads a dash with a spoken label", () => {
    movements = { data: [row], costVisible: false };
    render(<MovementsPage />);
    expect(screen.getByText("Cost hidden")).toBeInTheDocument();
  });

  it("a movement with no recorded cost on a visible read keeps its plain dash", () => {
    movements = { data: [row] };
    render(<MovementsPage />);
    expect(screen.queryByText("Cost hidden")).toBeNull();
  });
});
