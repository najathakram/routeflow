import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import {
  ReadOnlyGateProvider,
  markReadOnlyRefused,
  resetReadOnlyRefusedForTests,
} from "@/lib/read-only-gate";
import ExpensesPage from "./page";

/**
 * W-3002: the New product window opened from a New supplier bill line takes clicks and typing (userEvent refuses
 * `pointer-events: none`, which the bill's dialog puts on <body>), is reachable and named, and never costs the bill.
 */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const mockCreateProduct = jest.fn();
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [{ id: "p1", name: "Acme Bag", unit: "piece" }] } }),
  useProductCategories: () => ({ data: ["Bakery"] }),
  useCreateProduct: () => ({ mutate: mockCreateProduct, isPending: false }),
}));
const mockCreateBill = jest.fn();
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
  useCreateVendorBill: () => ({ mutate: mockCreateBill, isPending: false }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply" }] }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
  usePurchaseOrder: () => ({ data: undefined }),
}));

beforeEach(() => {
  jest.clearAllMocks();
  resetReadOnlyRefusedForTests();
  mockCreateProduct.mockImplementation((p, opts) => {
    opts.onSuccess({ id: "p9", name: p.name, unit: p.unit, pricePerUnit: "0" });
    opts.onSettled?.();
  });
});

/** A bill with line 1 filled and a new product being typed on line 2; its Create button clicked. */
async function openNewProductFromLine2() {
  const user = userEvent.setup();
  renderWithProviders(
    <ReadOnlyGateProvider view={null}>
      <ExpensesPage />
    </ReadOnlyGateProvider>,
  );
  await user.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const bill = await screen.findByRole("dialog", { name: /New supplier bill/ });
  await user.selectOptions(within(bill).getAllByRole("combobox")[0], "s1");
  const qty = () => within(bill).getAllByPlaceholderText("1") as HTMLInputElement[];
  const products = () =>
    within(bill).getAllByPlaceholderText(/Search product/) as HTMLInputElement[];
  await user.click(products()[0]);
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
  await user.type(qty()[0], "3");
  await user.click(within(bill).getByRole("button", { name: /Add Item/ }));
  await user.type(products()[1], "Fresh Pie");
  // The list is portalled out of the bill (W-2971): its pointer-events come from a class, which jsdom lacks.
  fireEvent.mouseDown(screen.getByRole("button", { name: /Create "Fresh Pie"/ }));
  const unit = screen.getByPlaceholderText("e.g. case, kg, unit") as HTMLInputElement;
  return { user, bill, qty, products, unit };
}
const billValues = (bill: HTMLElement) =>
  Array.from(bill.querySelectorAll<HTMLInputElement>("#create-bill-form input")).map(
    (el) => el.value,
  );
const newProductName = () => screen.queryByPlaceholderText("e.g. Sourdough Bread");

describe("W-3002: New product inside New supplier bill", () => {
  it("takes a click and typing in Unit, creates onto line 2, and leaves the typed bill alone", async () => {
    const { user, bill, products, unit } = await openNewProductFromLine2();
    const before = billValues(bill);
    await user.click(unit);
    expect(unit).toHaveFocus();
    await user.type(unit, "case");
    expect(unit.value).toBe("case");
    expect(billValues(bill)).toEqual(before);
    await user.click(screen.getByRole("button", { name: "Create product" }));
    expect(mockCreateProduct).toHaveBeenCalledTimes(1);
    expect(mockCreateBill).not.toHaveBeenCalled();
    await waitFor(() => expect(newProductName()).toBeNull());
    expect(products().map((el) => el.value)).toEqual(["Acme Bag", "Fresh Pie"]);
  });

  it("is a named dialog with focus in it, the bill's product list closed, and focus back on the line", async () => {
    const { user, qty } = await openNewProductFromLine2();
    const window_ = screen.getByRole("dialog", { name: "New product" }); // getByRole skips aria-hidden
    expect(window_).toContainElement(newProductName());
    expect(newProductName()).toHaveFocus();
    expect(screen.queryByRole("listbox", { name: "Products", hidden: true })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(qty()[1]).toHaveFocus());
  });

  it("on a phone, a tap beside New product closes neither it nor the bill (W-2971 guard)", async () => {
    const { user, bill, unit } = await openNewProductFromLine2();
    const windows = document.querySelectorAll('[role="dialog"][data-state="open"]');
    expect(windows).toHaveLength(2);
    expect(windows[1]).toContainElement(unit); // New product is the later layer: on top
    await user.click(newProductName()!.closest("[data-scan-pause]") as HTMLElement);
    expect(newProductName()).not.toBeNull();
    expect(bill).toBeInTheDocument();
  });

  it("Escape closes the Unit list, then New product, then the bill; an outside tap drops nothing", async () => {
    const { user, bill, unit } = await openNewProductFromLine2();
    await user.click(unit);
    // A pick from the portalled list: its pointer-events come from a Tailwind class, which jsdom lacks.
    fireEvent.mouseDown(screen.getByRole("button", { name: "kg" }));
    expect(unit.value).toBe("kg");
    await user.click(newProductName()!.closest("[data-scan-pause]") as HTMLElement);
    expect(unit.value).toBe("kg");
    expect(bill).toBeInTheDocument();

    await user.click(unit);
    expect(unit).toHaveAttribute("aria-controls");
    await user.keyboard("{Escape}");
    expect(newProductName()).not.toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(newProductName()).toBeNull());
    expect(screen.getByRole("dialog", { name: /New supplier bill/ })).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("says a read-only refusal once inside New product, and keeps what was typed", async () => {
    // As the app does it: the gate flips, then the window's own onError runs.
    mockCreateProduct.mockImplementation((_p, opts) => {
      markReadOnlyRefused();
      opts.onError({ response: { status: 403, data: { code: "READ_ONLY" } } });
      opts.onSettled?.();
    });
    const { user, unit } = await openNewProductFromLine2();
    await user.type(unit, "case");
    await user.click(screen.getByRole("button", { name: "Create product" }));
    const window_ = screen.getByRole("dialog", { name: "New product" });
    expect(await within(window_).findByRole("alert")).toHaveTextContent(/read-only/i);
    expect(unit.value).toBe("case");
    expect((newProductName() as HTMLInputElement).value).toBe("Fresh Pie");
  });

  it("names the Qty box the cursor returns to", async () => {
    const { qty } = await openNewProductFromLine2();
    expect(qty()[1]).toHaveAccessibleName(/^Qty/);
  });
});
