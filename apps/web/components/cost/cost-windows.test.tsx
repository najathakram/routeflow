import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import { InlineCreateProductModal } from "@/components/InlineCreateProductModal";
import { packReadingCopy } from "@/components/PackReadingAsk";
import { SetCostModal } from "@/components/SetCostModal";
import { VariantSplitModal } from "@/components/VariantSplitModal";
import { FamilyVariantsGrid } from "@/components/family/FamilyVariantsGrid";
import { CostEye } from "./CostDisplay";

/** W-3689: the windows that open over a page follow that page's eye. */
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));

const open = (node: React.ReactNode, start: "hidden" | "shown" = "hidden") =>
  renderWithProviders(
    <CostPage start={start}>
      <CostEye />
      {node}
    </CostPage>,
  );
const html = () => document.body.innerHTML;

const item = {
  id: "p1",
  name: "Acme Widget",
  unit: "Each",
  currentStock: 40,
  unitsPerBox: null,
  averageCost: 37.5,
};

it("Set cost: opens empty, and the current cost is hidden", () => {
  open(<SetCostModal item={item} onClose={() => {}} />);
  expect(screen.getByLabelText(/Cost per piece/)).not.toHaveValue(37.5);
  expect(html()).not.toMatch(/37\.5/);
});

it("Set cost: with costs shown it opens on the stored cost, as before", () => {
  open(<SetCostModal item={item} onClose={() => {}} />, "shown");
  expect(html()).toMatch(/37\.5/);
});

it("New product from a bill line: the suggested price stays, the cost behind it does not", () => {
  open(
    <InlineCreateProductModal
      isOpen
      onClose={() => {}}
      onCreated={() => {}}
      initialPrice={22.66}
      initialCost={17.43}
    />,
  );
  expect(screen.getByText(/Suggested from the invoice cost\./)).toBeInTheDocument();
  expect(html()).not.toMatch(/17\.43|30%/);
});

it("Split to variants: the product's cost is not offered as the example", () => {
  const parent = { id: "p1", name: "Acme Blank", currentStock: 100, averageCost: "17.43" };
  open(<VariantSplitModal parent={parent as never} onClose={() => {}} />);
  fireEvent.click(screen.getAllByRole("button", { name: /cost/i }).find((b) => b.closest("td"))!);
  expect(screen.getByPlaceholderText("0.0000")).toBeInTheDocument();
  expect(html()).not.toContain("17.43");
  fireEvent.click(screen.getByText("Show cost"));
  expect(html()).toContain("17.43");
});

it("the box-or-piece question is asked without the cost", () => {
  const asked = JSON.stringify(packReadingCopy(0, 24, 17.43, true));
  expect(asked).toContain("Is this product's cost for a box of 24, or for one piece?");
  expect(asked).not.toMatch(/17\.43|0\.73/);
});

it("Family variants: a cost in the grid is hidden, an empty one can be typed", () => {
  const row = {
    name: "Red",
    sku: "",
    barcode: "",
    unitSku: "",
    pricePerUnit: "20",
    unit: "",
    unitsPerBox: "",
    standardCost: "17.43",
  };
  open(
    <FamilyVariantsGrid
      rows={[row, { ...row, name: "Blue", standardCost: "" }] as never}
      cellMessages={{}}
      onChange={() => {}}
    />,
  );
  expect(html()).not.toContain("17.43");
  expect(screen.getByRole("button", { name: /^Cost, variant 1: hidden/ })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /^Cost, variant 2/ })).toBeNull();
});

it("Family variants: two scans in a cost stay in the field, and it keeps the focus", () => {
  const Grid = () => {
    const [rows, setRows] = React.useState([{ name: "Red", pricePerUnit: "20", standardCost: "" }]);
    return (
      <FamilyVariantsGrid
        rows={rows as never}
        cellMessages={{}}
        onChange={(next) => setRows(next as never)}
      />
    );
  };
  open(<Grid />);
  const cost = screen.getByRole("textbox", { name: /cost/i });
  cost.focus();
  for (const text of ["12.5", "12.5733000000035", "12.5733000000035733000000035"]) {
    fireEvent.change(cost, { target: { value: text } });
    expect(document.activeElement).toBe(cost);
    expect(cost).toHaveValue(text);
  }
});
