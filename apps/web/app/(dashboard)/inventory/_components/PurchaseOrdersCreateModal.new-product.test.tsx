import * as React from "react";
import userEvent from "@testing-library/user-event";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import {
  ReadOnlyGateProvider,
  markReadOnlyRefused,
  resetReadOnlyRefusedForTests,
} from "@/lib/read-only-gate";
import { CreatePOModal } from "./PurchaseOrdersCreateModal";
import { PurchaseOrdersEditModal } from "./PurchaseOrdersEditModal";
import type { PurchaseOrder } from "./purchase-orders-shared";

/**
 * W-3013: the New product window opened by scanning an unknown code on New purchase order takes clicks and typing
 * (userEvent refuses `pointer-events: none`, which the order's dialog puts on <body>) and hands focus back to the scan box.
 */
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
const mockCreatePO = jest.fn();
const mockDraft: PurchaseOrder = {
  id: "po1",
  poNumber: "PO-1",
  supplier: { id: "s1", name: "Acme Supply", isActive: true },
  status: "DRAFT",
  totalAmount: "3",
  createdAt: "2026-09-01",
  expectedDate: "2026-10-01",
  items: [{ id: "i1", productId: "p1", qtyOrdered: "1", qtyReceived: "0", unitCost: "3" }],
};
jest.mock("@/lib/api/inventory", () => ({
  useCreatePurchaseOrder: () => ({ mutate: mockCreatePO, isPending: false }),
  useUpdatePurchaseOrder: () => ({ mutate: jest.fn(), isPending: false }),
  usePurchaseOrder: () => ({ data: mockDraft, isError: false }),
  useStockPositions: () => ({
    data: new Map(),
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  }),
}));
const mockCreateProduct = jest.fn();
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] }, isFetching: false }),
  useProductCategories: () => ({ data: [] }),
  useCreateProduct: () => ({ mutate: mockCreateProduct, isPending: false }),
}));
let mockTracked: unknown[] = [];
let mockSettled = true;
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: mockTracked, isSuccess: mockSettled, isError: false }),
}));
jest.mock("@/lib/barcode-resolve", () => ({
  ...jest.requireActual("@/lib/barcode-resolve"),
  resolveProductByCode: jest.fn().mockResolvedValue({ notFound: true }),
}));
jest.mock("@/lib/scan-cue", () => ({ playScanCue: jest.fn(), unlockScanCue: jest.fn() }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

beforeEach(() => {
  jest.clearAllMocks();
  resetReadOnlyRefusedForTests();
  mockTracked = [];
  mockSettled = true;
  mockCreateProduct.mockImplementation((p, opts) => {
    opts.onSuccess({ id: "n1", name: p.name, unit: p.unit, pricePerUnit: "0", sku: p.sku });
    opts.onSettled?.();
  });
});

const bar = () => screen.getByLabelText("Scan or type to add items") as HTMLInputElement;
async function scanUnknownThenCreate() {
  const user = userEvent.setup();
  render(
    <ReadOnlyGateProvider view={null}>
      <CreatePOModal
        suppliers={[{ id: "s1", name: "Acme Supply", isActive: true }]}
        products={[]}
        onClose={jest.fn()}
      />
    </ReadOnlyGateProvider>,
  );
  await user.type(bar(), "99887766{Enter}");
  await user.click(await screen.findByRole("button", { name: "Create product" }));
  return user;
}

it("takes clicks and typing, creates the product and returns to the scan box", async () => {
  const user = await scanUnknownThenCreate();
  expect(screen.getByRole("dialog", { name: "New product" })).toBeTruthy();
  const name = screen.getByPlaceholderText("e.g. Sourdough Bread");
  await waitFor(() => expect(name).toHaveFocus());
  await user.type(name, "Fresh Pie");
  const unit = screen.getByPlaceholderText("e.g. case, kg, unit");
  await user.click(unit);
  await user.type(unit, "case");
  await user.click(screen.getByRole("button", { name: "Create product" }));
  expect(mockCreateProduct).toHaveBeenCalledTimes(1);
  expect(mockCreatePO).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "New product" })).toBeNull());
  await waitFor(() => expect(bar()).toHaveFocus());
});

it("says a read-only refusal once inside New product, and keeps what was typed", async () => {
  // As the app does it: the gate flips, then the window's own onError runs.
  mockCreateProduct.mockImplementation((_p, opts) => {
    markReadOnlyRefused();
    opts.onError({ response: { status: 403, data: { code: "READ_ONLY" } } });
    opts.onSettled?.();
  });
  const user = await scanUnknownThenCreate();
  const name = screen.getByPlaceholderText("e.g. Sourdough Bread") as HTMLInputElement;
  const unit = screen.getByPlaceholderText("e.g. case, kg, unit") as HTMLInputElement;
  await user.type(name, "Fresh Pie");
  await user.click(unit);
  await user.type(unit, "case");
  await user.click(screen.getByRole("button", { name: "Create product" }));
  const window_ = screen.getByRole("dialog", { name: "New product" });
  expect(await within(window_).findByRole("alert")).toHaveTextContent(/read-only/i);
  expect([name.value, unit.value]).toEqual(["Fresh Pie", "case"]);
});

it("Tab and Shift+Tab wrap inside New product", async () => {
  const user = await scanUnknownThenCreate();
  const window_ = screen.getByRole("dialog", { name: "New product" });
  const create = screen.getByRole("button", { name: "Create product" });
  create.focus();
  await user.tab();
  expect(window_).toContainElement(document.activeElement as HTMLElement);
  expect(create).not.toHaveFocus();
  await user.tab({ shift: true });
  expect(create).toHaveFocus();
});

it("Cancel closes only the new-product window and returns to the scan box", async () => {
  const user = await scanUnknownThenCreate();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "New product" })).toBeNull());
  expect(screen.getByRole("dialog", { name: "Create purchase order" })).toBeTruthy();
  await waitFor(() => expect(bar()).toHaveFocus());
});

it("the regulated question takes a tap, with focus on its box and never on a button", async () => {
  mockTracked = [{ name: "Beer", active: true }];
  const user = await scanUnknownThenCreate();
  const question = await screen.findByRole("dialog", { name: /licensed or regulated/ });
  await waitFor(() => expect(question.firstElementChild).toHaveFocus());
  await user.click(screen.getByRole("button", { name: "No" }));
  await waitFor(() => expect(screen.getByPlaceholderText("e.g. Sourdough Bread")).toHaveFocus());
});

it('"Checking categories…" puts no layer around the order, so it can still be closed', async () => {
  mockSettled = false;
  await scanUnknownThenCreate();
  expect(screen.getByText("Checking categories…")).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "New product" })).toBeNull();
});

it("Edit purchase order has no shared window: the new-product window stays straight on the page body", async () => {
  const user = userEvent.setup();
  render(
    <PurchaseOrdersEditModal
      po={mockDraft}
      suppliers={[]}
      products={[{ id: "p1", name: "Widget" }]}
      onClose={jest.fn()}
    />,
  );
  fireEvent.change(bar(), { target: { value: "99887766" } });
  fireEvent.keyDown(bar(), { key: "Enter" });
  await user.click(await screen.findByRole("button", { name: "Create product" }));
  const win = screen
    .getByRole("heading", { name: "New product" })
    .closest("[data-scan-pause]") as HTMLElement;
  expect(win.parentElement!.parentElement).toBe(document.body);
  expect(screen.queryByRole("dialog", { name: "New product" })).toBeNull();
});
