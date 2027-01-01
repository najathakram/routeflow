import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { CostPage } from "@/test-utils/cost-page";
import PurchaseOrdersPage from "./page";

/** W-3786: the purchase orders list, its open row and its two windows follow the page's one eye. */
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("./ScanPoButton", () => ({ ScanPoButton: () => null }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
const mockPo: Record<string, any> = {
  ...{ id: "po1", poNumber: "PO-0001", status: "DRAFT", totalAmount: "173.80" },
  supplier: { id: "s1", name: "Acme Supply", isActive: true },
  items: [
    { id: "i1", productId: "p1", qtyOrdered: "10", qtyReceived: "0", unitCost: "17.38" },
    { id: "i2", productId: "p1", qtyOrdered: "1", qtyReceived: "0", unitCost: "0" },
  ],
};
const mockStock = new Map([
  ["p1", { productId: "p1", onHand: 4, lastPoPrice: 16.21, averageCost: 15.94 }],
]);
const mockUpdate = jest.fn();
const mockMutation = () => ({ mutate: jest.fn(), isPending: false });
jest.mock("@/lib/api/inventory", () => ({
  usePurchaseOrders: () => ({ data: { data: [mockPo] }, isLoading: false }),
  usePurchaseOrder: () => ({ data: mockPo, isLoading: false }),
  useSuppliers: () => ({ data: [mockPo.supplier] }),
  useSendPurchaseOrder: () => mockMutation(),
  useClosePurchaseOrder: () => mockMutation(),
  useCreatePurchaseOrder: () => mockMutation(),
  useUpdatePurchaseOrder: () => ({ mutate: mockUpdate, isPending: false }),
  useStockPositions: () => ({ data: mockStock, isLoading: false, isError: false }),
}));
const mockCatalog = {
  data: [
    { id: "p1", name: "Acme Soda", sku: "A-1", currentStock: 4 },
    { id: "p2", name: "Acme Lime", sku: "A-2", currentStock: 0 },
  ],
};
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: mockCatalog, isFetching: false }),
}));

const COSTS = /173\.80|17\.38|16\.21|15\.94|34\.76/;
const html = () => document.body.innerHTML;
const open = (page: { start?: "hidden" | "shown"; mayShow?: boolean } = {}) =>
  render(
    <CostPage {...page}>
      <PurchaseOrdersPage />
    </CostPage>,
  );
afterEach(() => {
  delete mockPo.costVisible;
  mockPo.items[1].unitCost = "0";
});
const press = (name: string | RegExp, i = 0) =>
  fireEvent.click(screen.getAllByRole("button", { name })[i]!);
const expand = () => press("View details for PO-0001");

it("list and open row: hidden, the eye shows them", () => {
  open();
  expand();
  expect(html()).not.toMatch(COSTS);
  expect(screen.getAllByText("Cost hidden").length).toBeGreaterThan(2);
  press("Show cost");
  expect(screen.getAllByText("$173.80")).toHaveLength(2);
  expect(html()).toContain("17.38");
});

it.each([
  ["starts shown", { start: "shown" as const }, true],
  ["no right to see costs", { mayShow: false }, false],
])("list: %s", (_, page, seen) => {
  open(page);
  expand();
  expect(COSTS.test(html())).toBe(seen);
  expect(screen.queryAllByRole("button", { name: /(show|hide) cost/i })).toHaveLength(seen ? 1 : 0);
});

it("edit window: cost, stock line and totals hide; the window has the eye", () => {
  open();
  press("Edit PO-0001");
  expect(html()).not.toMatch(COSTS);
  // a stored 0 is no cost: it stays open, so nobody takes it for one
  expect(screen.getAllByRole("button", { name: /^Cost, line \d: hidden/ })).toHaveLength(1);
  expect(screen.getByLabelText(/^Cost per/)).toHaveValue(0);
  press("Show cost", 1);
  expect(screen.getByDisplayValue("17.38")).toBeInTheDocument();
  expect(html()).toMatch(/16\.21/);
  expect(screen.getAllByText("$173.80").length).toBeGreaterThan(1);
});

it("edit window: a save with costs hidden sends every cost as it stood", () => {
  open();
  press("Edit PO-0001");
  const qty = screen.getAllByDisplayValue("10")[0]!;
  fireEvent.change(qty, { target: { value: "11" } });
  expect(html()).not.toMatch(COSTS);
  fireEvent.submit(qty.closest("form")!);
  const { items } = mockUpdate.mock.calls[0]![0];
  expect(items).toMatchObject([
    { qtyOrdered: 11, unitCost: 17.38 },
    { qtyOrdered: 1, unitCost: 0 },
  ]);
});

it("edit window: a bulk cost change says how many lines change, not the costs", () => {
  open();
  press("Edit PO-0001");
  fireEvent.click(screen.getByLabelText("Select line 1"));
  press("Change cost by %");
  fireEvent.change(screen.getByLabelText("Percent"), { target: { value: "100" } });
  expect(screen.getByText(/1 line will\s+change/)).toBeInTheDocument();
  expect(html()).not.toMatch(COSTS);
  press("Show cost", 1);
  expect(screen.getByText("Line 1: now 17.38, after 34.76")).toBeInTheDocument();
});

it("new order window: a filled-in cost hides, a cost can be typed; totals stay hidden", () => {
  open();
  press("New purchase order");
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText("Product, line 1"), { target: { value: "p1" } });
  expect(dialog.getByRole("button", { name: "Cost, line 1: hidden. Show cost" })).toBeVisible();
  // never bought: no cost to fill in, so the field stays open
  fireEvent.change(dialog.getByLabelText("Product, line 1"), { target: { value: "p2" } });
  fireEvent.change(dialog.getByLabelText("Quantity, line 1"), { target: { value: "10" } });
  fireEvent.change(dialog.getByLabelText(/^Cost per/), { target: { value: "17.38" } });
  expect(dialog.getByLabelText(/^Cost per/)).toHaveValue(17.38);
  expect(html()).not.toMatch(/173\.80|16\.21|15\.94/);
  fireEvent.click(dialog.getByRole("button", { name: "Show cost" }));
  expect(dialog.getAllByText("$173.80")).toHaveLength(2);
});

it("the server sent no cost: no eye that does nothing on the list; a new order still has one", () => {
  mockPo.costVisible = false;
  open();
  expect(screen.queryByRole("button", { name: /(show|hide) cost/i })).toBeNull();
  press("New purchase order");
  expect(screen.getByRole("button", { name: "Show cost" })).toBeVisible();
});

it("new order window opened on a page without an eye has its own", () => {
  open({ mayShow: false });
  press("New purchase order");
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText("Quantity, line 1"), { target: { value: "10" } });
  fireEvent.change(dialog.getByLabelText(/^Cost per/), { target: { value: "17.38" } });
  expect(html()).not.toContain("173.80");
  fireEvent.click(dialog.getByRole("button", { name: "Show cost" }));
  expect(dialog.getAllByText("$173.80")).toHaveLength(2);
});
