import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { BulkSetCostModal } from "./BulkSetCostModal";

const mutate = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  useBulkSetCostBasis: () => ({ mutate, isPending: false }),
}));

describe("W-2135 bulk Set costs", () => {
  it("unboxed row reads Cost per piece", () => {
    renderWithProviders(
      <BulkSetCostModal
        products={[{ id: "c", name: "Acme Blank", unitsPerBox: null }]}
        fullName={(_id, n) => n}
        onClose={() => {}}
      />,
    );
    expect(screen.getByLabelText("Cost per piece for Acme Blank")).toBeInTheDocument();
  });

  it("converts a boxed row, sends a single-piece row as typed, skips a blank row", async () => {
    mutate.mockClear();
    const user = userEvent.setup();
    renderWithProviders(
      <BulkSetCostModal
        products={[
          { id: "a", name: "Acme Boxed", unitsPerBox: 5 },
          { id: "b", name: "Acme Single", unitsPerBox: 1 },
          { id: "c", name: "Acme Blank", unitsPerBox: null },
        ]}
        fullName={(_id, n) => n}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText(/Enter what a box costs you/)).toBeInTheDocument();
    expect(screen.getAllByText("per box")).toHaveLength(1);
    await user.type(screen.getByLabelText("Cost per box for Acme Boxed"), "41.25");
    expect(screen.getByText("$8.2500 per piece")).toBeInTheDocument();
    expect(screen.getAllByText("per box")).toHaveLength(1); // still there after typing
    await user.type(screen.getByLabelText("Cost per piece for Acme Single"), "8");
    await user.click(screen.getByRole("button", { name: /Set 2 Costs/ }));
    expect(mutate.mock.calls[0][0].items).toEqual([
      { productId: "a", unitCost: 8.25 },
      { productId: "b", unitCost: 8 },
    ]);
  });
});
