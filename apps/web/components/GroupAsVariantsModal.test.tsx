import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { GroupAsVariantsModal } from "./GroupAsVariantsModal";

const mockMutate = jest.fn();
const mockProducts = [
  { id: "f", name: "Acme Bar 20K" },
  { id: "a", name: "Acme Bar 15K 5CT - Mint" },
  { id: "b", name: "Acme Gum" },
];
jest.mock("@/lib/api/catalog-when-open", () => ({
  useCatalogWhenOpen: () => ({ data: { data: mockProducts } }),
}));
jest.mock("@/lib/api/products", () => ({
  useBulkAssignParent: () => ({ mutateAsync: mockMutate }),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("./SearchableProductPicker", () => ({
  SearchableProductPicker: ({ onChange }: { onChange: (id: string) => void }) => (
    <button onClick={() => onChange("f")}>pick family</button>
  ),
}));

/** W-3743: grouping keeps every product's own name, and the window says so in plain words. */
it("says that names stay, takes the flavor off the name's end and shows the one name that changes", () => {
  mockMutate.mockResolvedValue({ succeeded: [], failed: [] });
  render(<GroupAsVariantsModal isOpen onClose={jest.fn()} selectedIds={["a", "b"]} />);
  expect(
    screen.getByText(
      "Each product keeps its name, price and stock. The group is only a heading above them. You can take a product out again on its page.",
    ),
  ).toBeInTheDocument();
  expect(screen.queryByText(/parentProductId|variantName/)).toBeNull();

  fireEvent.click(screen.getByText("pick family"));
  // "Acme Gum" has no flavor in its name, so its whole name is the flavor
  expect(screen.getAllByTestId("name-after-save").map((n) => n.textContent)).toEqual([
    "Name will be: Acme Bar 20K - Acme Gum",
  ]);
  fireEvent.click(screen.getByRole("button", { name: /^Group/ }));
  expect(mockMutate.mock.calls[0][0].assignments).toEqual([
    { id: "a", variantName: "Mint" },
    { id: "b", variantName: "Acme Gum" },
  ]);
});
