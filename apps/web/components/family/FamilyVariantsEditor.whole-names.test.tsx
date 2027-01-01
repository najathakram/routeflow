import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { FamilyVariantsEditor } from "./FamilyVariantsEditor";

jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "OPERATOR" } }) }));
jest.mock("@/lib/api/product-families", () => ({
  useUpdateFamilyVariants: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/components/cost/CostDisplay", () => ({
  CostField: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));

it("tells two flavors of one label apart, and says a changed one's new name (W-3743)", () => {
  const mint = { id: "v1", variantName: "Mint", nameIsWhole: true, pricePerUnit: "1.50" };
  const two = [
    { ...mint, name: "Acme Bar - China - Mint" },
    { ...mint, id: "v2", name: "Acme Bar - Mint" },
    { ...mint, id: "v3", name: "Acme Pod - Lime", variantName: null },
  ];
  render(<FamilyVariantsEditor familyId="fam1" variants={two} familyName="Acme Bar" />);
  for (const name of ["Acme Bar - China - Mint", "Acme Bar - Mint"])
    expect(screen.getByRole("link", { name })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Edit variants" }));
  expect(screen.getByText("Acme Bar - China - Mint")).toBeInTheDocument();
  // nothing touched: no new name, also for the one without a flavor
  expect(screen.queryByTestId("name-after-save")).toBeNull();
  fireEvent.change(screen.getByLabelText("Variant 1 name"), { target: { value: "Berry" } });
  expect(screen.getByTestId("name-after-save")).toHaveTextContent(
    "Name will be: Acme Bar - China - Berry",
  );
});
