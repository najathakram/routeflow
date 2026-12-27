import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { BulkSetCostModal } from "./BulkSetCostModal";

const mutate = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  useBulkSetCostBasis: () => ({ mutate, isPending: false }),
}));

jest.mock("@/lib/api/product-units", () => ({ useUnitsEnabled: () => true }));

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

  it("sends a boxed row with its size, sends a single-piece row as typed, skips a blank row", async () => {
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
    expect(screen.getAllByRole("combobox")).toHaveLength(1); // only the boxed row has a size to pick
    await user.type(screen.getByLabelText("Cost per box for Acme Boxed"), "41.25");
    expect(screen.getByText("Saves as $8.25 a piece")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Cost per piece for Acme Single"), "8");
    await user.click(screen.getByRole("button", { name: /Set 2 Costs/ }));
    expect(mutate.mock.calls[0][0].items).toEqual([
      { productId: "a", unitCost: 41.25, per: "pack", expectedFactor: 5 },
      { productId: "b", unitCost: 8 },
    ]);
  });

  it("W-3298: doubtful rows are asked in the list, the rest keep their figures, the last answer saves", async () => {
    mutate.mockReset();
    renderWithProviders(
      <BulkSetCostModal
        products={[
          { id: "a", name: "Acme A", unitsPerBox: 12 },
          {
            id: "b",
            name: "Acme B",
            unitsPerBox: 12,
            units: [{ id: "u", label: "Inner", factorToBase: 6 }],
          },
          { id: "c", name: "Acme C", unitsPerBox: 2 },
        ]}
        fullName={(_id, n) => n}
        onClose={() => {}}
      />,
    );
    const pick = (name: string, size: string) =>
      userEvent.selectOptions(
        screen.getByRole("combobox", { name: new RegExp(`for ${name}$`) }),
        size,
      );
    const type = (name: string, v: string) =>
      userEvent.type(screen.getByRole("spinbutton", { name: new RegExp(`for ${name}$`) }), v);
    await pick("Acme A", "base");
    await type("Acme A", "47");
    await pick("Acme B", "u");
    await type("Acme B", "6");
    await pick("Acme C", "base");
    await type("Acme C", "9");
    mutate.mockImplementationOnce((_v, o) =>
      o.onError({
        response: {
          status: 409,
          data: {
            code: "COST_UNIT_CHECK",
            message: "x",
            rows: [
              { productId: "a", code: "COST_UNIT_CHECK", asTyped: 564, alt: 47, factor: 12 },
              { productId: "c", code: "COST_UNIT_CHECK", asTyped: 18, alt: 9, factor: 2 },
            ],
          },
        },
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: /Set 3 Costs/ }));
    expect(screen.getByText(/2 costs need an answer above/)).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "$47.00 per box ($3.9167 per piece)" }),
    );
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/1 cost needs an answer above/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "$9.00 per piece ($18.00 per box)" }));
    expect(mutate.mock.calls[1][0].items).toEqual([
      { productId: "a", unitCost: 47, per: "pack", expectedFactor: 12, unitConfirmed: true },
      { productId: "b", unitCost: 6, per: "u", expectedFactor: 6 },
      { productId: "c", unitCost: 9, per: "base", expectedFactor: 1, unitConfirmed: true },
    ]);
  });
});
