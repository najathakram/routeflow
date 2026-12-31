import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { GroupAsVariantsModal } from "./GroupAsVariantsModal";

const mockMutate = jest.fn();
const mockToast = jest.fn();
const mockProducts: Record<string, unknown>[] = [
  { id: "f", name: "Acme Bar 20K" },
  { id: "a", name: "Acme Bar 15K 5CT - Mint" },
  { id: "b", name: "Acme Gum" },
  { id: "c", name: "Mint" },
  { id: "d", name: "Acme Bar 20K - Mint" },
  { id: "p", name: "Acme Pod" },
  { id: "e", name: "Mint", variantName: "Mint", nameIsWhole: false, parentProductId: "p" },
  { id: "g", name: "Acme Bar 20K - 12 pack", variantName: "Cola" },
  { id: "h", name: "Blue Razz", variantName: null, nameIsWhole: false, parentProductId: "p" },
];
jest.mock("@/lib/api/catalog-when-open", () => ({
  useCatalogWhenOpen: () => ({ data: { data: mockProducts } }),
}));
jest.mock("@/lib/api/products", () => ({
  useBulkAssignParent: () => ({ mutateAsync: mockMutate }),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("./SearchableProductPicker", () => ({
  SearchableProductPicker: ({ onChange }: { onChange: (id: string) => void }) => (
    <button onClick={() => onChange("f")}>pick family</button>
  ),
}));

/** W-3743: grouping keeps every product's own name, and the window says so in plain words. */
it("says that names stay, leaves an unreadable flavor blank and shows the names that change", () => {
  mockMutate.mockResolvedValue({ succeeded: [], failed: [] });
  render(<GroupAsVariantsModal isOpen onClose={jest.fn()} selectedIds={["a", "b", "c", "d"]} />);
  expect(
    screen.getByText(
      "Each product keeps its name, price and stock. The group is only a heading above them. You can take a product out again on its page.",
    ),
  ).toBeInTheDocument();
  expect(screen.queryByText(/parentProductId|variantName/)).toBeNull();
  expect(screen.getByLabelText("Variant name of Acme Gum")).toHaveValue("");

  fireEvent.click(screen.getByText("pick family"));
  fireEvent.change(screen.getByLabelText("Variant name of Acme Bar 20K - Mint"), {
    target: { value: "Mint plain" },
  });
  expect(screen.getAllByTestId("name-after-save").map((n) => n.textContent)).toEqual([
    "Name will be: Acme Bar 20K - Mint",
    "Name will be: Acme Bar 20K - Mint plain",
  ]);
  expect(
    screen.getByText(/^Each product keeps its price and stock\. Where no new name is shown/),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^Group/ }));
  expect(mockMutate.mock.calls[0][0].assignments).toEqual([
    { id: "a", variantName: "Mint" },
    { id: "b", variantName: "" },
    { id: "c", variantName: "Mint" },
    { id: "d", variantName: "Mint plain" },
  ]);
});

it("an emptied flavor uses the stored one: the window shows the name that comes of it", () => {
  render(<GroupAsVariantsModal isOpen onClose={jest.fn()} selectedIds={["e", "g", "h"]} />);
  fireEvent.click(screen.getByText("pick family"));
  for (const name of ["Mint", "Acme Bar 20K - 12 pack", "Blue Razz"])
    fireEvent.change(screen.getByLabelText(`Variant name of ${name}`), { target: { value: "" } });
  expect(screen.getAllByTestId("name-after-save").map((n) => n.textContent)).toEqual([
    "Name will be: Acme Bar 20K - Mint",
    "Name will be: Acme Bar 20K - Cola",
    "Name will be: Acme Bar 20K - Blue Razz",
  ]);
  expect(screen.queryByText(/^Each product keeps its name/)).toBeNull();
});

it("a refused product says which name is taken, in the server's words", async () => {
  const reason = 'A variant named "Mint" already exists for this product';
  mockMutate.mockResolvedValue({ succeeded: [], failed: [{ id: "c", reason }] });
  render(<GroupAsVariantsModal isOpen onClose={jest.fn()} selectedIds={["c"]} />);
  fireEvent.click(screen.getByText("pick family"));
  fireEvent.click(screen.getByRole("button", { name: /^Group/ }));
  await waitFor(() => expect(mockToast.mock.lastCall?.[0].description).toContain(reason));
});

it("shows the name a product gets when the family already has one of its name", () => {
  const taken = { variantName: "Mint", nameIsWhole: true, parentProductId: "f" };
  mockProducts.push({ id: "z", name: "Acme Bar 15K 5CT - Mint", ...taken });
  render(<GroupAsVariantsModal isOpen onClose={jest.fn()} selectedIds={["a"]} />);
  fireEvent.click(screen.getByText("pick family"));
  expect(screen.getByTestId("name-after-save")).toHaveTextContent(
    "Name will be: Acme Bar 20K - Mint",
  );
  mockProducts.pop();
});
