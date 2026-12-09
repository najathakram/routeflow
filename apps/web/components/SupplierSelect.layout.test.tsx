import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import { SupplierSelect } from "./SupplierSelect";

jest.mock("@/lib/api/suppliers", () => ({
  useCreateSupplier: () => ({ mutate: jest.fn(), isPending: false }),
}));

/** OB-1 (BETA 390px): in a narrow grid cell the select must be able to shrink so "+ New" stays clickable. */
describe("SupplierSelect layout", () => {
  it("the wrapper and the select can shrink below their intrinsic width (min-w-0)", () => {
    renderWithProviders(
      <SupplierSelect
        value=""
        onChange={() => {}}
        suppliers={[{ id: "s1", name: "Acme Foods" }]}
      />,
    );
    const select = screen.getByRole("combobox");
    expect(select.parentElement).toHaveClass("min-w-0");
    expect(select).toHaveClass("min-w-0");
  });
});
