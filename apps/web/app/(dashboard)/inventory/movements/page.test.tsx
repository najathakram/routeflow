/**
 * W-1483 PR C: "Purchase charge" (LANDED_COST) is offered in the type filter like every other movement type.
 */
import * as React from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import MovementsPage from "./page";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/page-title-context", () => ({
  usePageTitle: () => ({ setTitle: jest.fn() }),
}));
let movements: unknown = { data: [] };
const mockUseStockMovements = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  useStockMovements: (...a: unknown[]) => {
    mockUseStockMovements(...a);
    return { data: movements, isLoading: false };
  },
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
  it("offers Purchase charge, and choosing it requests type=LANDED_COST", async () => {
    render(<MovementsPage />);
    expect(screen.getByRole("option", { name: "Purchase charge" })).toBeInTheDocument();
    const select = screen.getByRole("option", { name: "All types" }).closest("select")!;
    await userEvent.selectOptions(select, "LANDED_COST");
    expect(mockUseStockMovements).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "LANDED_COST" }),
    );
  });

  it("offers every movement type", () => {
    render(<MovementsPage />);
    expect(typeOptions()).toEqual([
      "",
      "PURCHASE",
      "SALE",
      "ADJUSTMENT",
      "RETURN",
      "WRITE_OFF",
      "COST_BASIS",
      "LANDED_COST",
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
