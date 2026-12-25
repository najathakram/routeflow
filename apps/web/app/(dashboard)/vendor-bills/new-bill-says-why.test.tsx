import * as React from "react";
import { act, screen, within, fireEvent, renderWithProviders } from "@/test-utils/render";
import VendorBillsPage from "./page";

/**
 * W-2989: one press on Create bill shows why nothing was saved: the first missing field (or the
 * "already recorded" notice) scrolls into view, takes focus and carries its words.
 */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => mockGet(...a), post: (...a: unknown[]) => mockPost(...a) },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({
    data: {
      data: [{ id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 }],
    },
  }),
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
  useSuppliers: () => ({
    data: [
      { id: "s1", name: "Acme Supply" },
      { id: "s2", name: "Acme Wholesale" },
    ],
  }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
  usePurchaseOrder: () => ({ data: undefined }),
}));

const DUPLICATE = {
  billId: "b9",
  billNumber: "BILL-2026-0042",
  status: "RECEIVED",
  resumable: false,
  totalOwed: 100,
  billDate: "2026-12-01",
  receivedDate: "2026-12-02",
  supplierName: "Acme Supply",
  itemCount: 2,
  matchedBy: "number",
  totalMatches: true,
};

const scrolled = jest.fn();
beforeEach(() => {
  jest.clearAllMocks();
  mockCreateBill.mockReset();
  mockGet.mockResolvedValue({ data: {} });
  mockPost.mockResolvedValue({ data: { duplicate: null } });
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled(this);
  };
});

const fields = (dialog: HTMLElement) => {
  const [bill, due] = Array.from(dialog.querySelectorAll<HTMLInputElement>('input[type="date"]'));
  const [qty, , cost] = within(dialog).getAllByRole("spinbutton");
  return {
    supplier: within(dialog).getAllByRole("combobox")[0],
    bill,
    due,
    product: within(dialog).getByPlaceholderText(/Search product/),
    qty,
    cost,
  };
};

/** A correct one-line bill; a test then takes one thing away. */
async function filled() {
  renderWithProviders(<VendorBillsPage />);
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
  const f = fields(dialog);
  fireEvent.change(f.supplier, { target: { value: "s1" } });
  fireEvent.change(f.due, { target: { value: "2026-12-30" } });
  fireEvent.change(f.product, { target: { value: "Acme Widget" } });
  fireEvent.change(f.cost, { target: { value: "4" } });
  fireEvent.blur(f.product);
  return { dialog, f };
}
const press = (dialog: HTMLElement) =>
  fireEvent.click(within(dialog).getByRole("button", { name: "Create bill" }));

function expectShown(el: HTMLElement, words: string) {
  expect(el).toHaveFocus();
  expect(el).toHaveAttribute("aria-invalid", "true");
  expect(el).toHaveAccessibleDescription(words);
  expect(scrolled).toHaveBeenCalledWith(el);
  expect(screen.getByText(words)).toBeInTheDocument();
}

describe("New supplier bill: Create says why (W-2989)", () => {
  it.each([
    ["supplier", "", "Select a supplier."],
    ["bill", "", "Bill date is required."],
    ["due", "", "Due date is required."],
    ["product", "", "Description is required."],
    ["qty", "", "Quantity must be greater than 0."],
    ["cost", "", "Cost is required."],
  ] as const)("a missing %s gets the focus and its words", async (name, value, words) => {
    const { dialog, f } = await filled();
    fireEvent.change(f[name], { target: { value } });
    press(dialog);
    expect(mockCreateBill).not.toHaveBeenCalled();
    expectShown(f[name], words);
  });

  it("the first of several wins and typed text stays", async () => {
    const { dialog, f } = await filled();
    fireEvent.change(f.qty, { target: { value: "" } });
    fireEvent.change(f.due, { target: { value: "" } });
    press(dialog);
    expect(f.due).toHaveFocus();
    expect(f.cost).toHaveValue(4);
    expect(f.product).toHaveValue("Acme Widget");
  });

  it("a second press brings the field back", async () => {
    const { dialog, f } = await filled();
    fireEvent.change(f.qty, { target: { value: "" } });
    press(dialog);
    (f.cost as HTMLElement).focus();
    press(dialog);
    expect(f.qty).toHaveFocus();
  });

  it("the already-recorded notice scrolls into view and takes focus", async () => {
    mockCreateBill.mockImplementation((_b, o) =>
      o.onError({ response: { data: { code: "DUPLICATE_VENDOR_BILL", duplicate: DUPLICATE } } }),
    );
    const { dialog } = await filled();
    press(dialog);
    const notice = within(dialog).getByTestId("duplicate-banner");
    expect(notice).toHaveFocus();
    expect(scrolled).toHaveBeenCalledWith(notice);
    expect(notice).toHaveTextContent("Already recorded as BILL-2026-0042");
  });

  it("the check made on leaving the invoice number does not take the focus", async () => {
    mockPost.mockResolvedValue({ data: { duplicate: DUPLICATE } });
    const { dialog } = await filled();
    const number = within(dialog).getByLabelText(/Supplier.s invoice no/);
    fireEvent.change(number, { target: { value: "INV-1" } });
    fireEvent.blur(number);
    const notice = await within(dialog).findByTestId("duplicate-banner");
    expect(notice).not.toHaveFocus();
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("a correct bill is sent with nothing marked or scrolled", async () => {
    const { dialog } = await filled();
    press(dialog);
    expect(mockCreateBill).toHaveBeenCalledTimes(1);
    expect(dialog.querySelector("[aria-invalid='true']")).toBeNull();
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("Create anyway refused for the purchase order shows and focuses the new reason", async () => {
    mockCreateBill.mockImplementation((body, o) =>
      o.onError({
        response: {
          data: body.allowDuplicate
            ? { code: "BILL_EXCEEDS_PO", poNumber: "PO-1", violations: [] }
            : { code: "DUPLICATE_VENDOR_BILL", duplicate: DUPLICATE },
        },
      }),
    );
    const { dialog } = await filled();
    press(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Create anyway" }));
    expect(within(dialog).queryByTestId("duplicate-banner")).toBeNull();
    expect(within(dialog).getByText(/more than PO-1 authorised/).parentElement).toHaveFocus();
  });

  it.each([
    ["cost", "4", "Cost is required."],
    ["qty", "2", "Quantity must be greater than 0."],
  ] as const)("the %s words go once the field is corrected", async (name, value, words) => {
    const { dialog, f } = await filled();
    fireEvent.change(f[name], { target: { value: "" } });
    press(dialog);
    fireEvent.change(f[name], { target: { value } });
    expect(within(dialog).queryByText(words)).toBeNull();
    expect(f[name]).not.toHaveAttribute("aria-invalid");
  });

  it.each([
    ["the wrong line goes with its words", 0, 0],
    ["the words follow their line up", 1, 1],
  ])("removing a line: %s", async (_name, wrong, left) => {
    const { dialog } = await filled();
    fireEvent.click(within(dialog).getByRole("button", { name: /Add Item/ }));
    const products = within(dialog).getAllByPlaceholderText(/Search product/);
    fireEvent.change(products[1]!, { target: { value: "Acme Gadget" } });
    const costs = within(dialog).getAllByLabelText("Unit Cost ($)");
    fireEvent.change(costs[1 - wrong]!, { target: { value: "9" } });
    fireEvent.change(costs[wrong]!, { target: { value: "" } });
    press(dialog);
    // Line 1 is removed either way.
    fireEvent.click(dialog.querySelector(".lucide-trash2, .lucide-trash-2")!.closest("button")!);
    expect(within(dialog).queryAllByText("Cost is required.")).toHaveLength(left);
  });

  it("the product list stays shut only for the focus the refusal sets", async () => {
    const { dialog, f } = await filled();
    const list = () => screen.queryByRole("option", { name: /Acme Bag/ });
    fireEvent.change(f.product, { target: { value: "" } });
    fireEvent.mouseDown(within(dialog).getByRole("button", { name: "Create bill" }));
    press(dialog);
    expect(f.product).toHaveFocus();
    expect(list()).toBeNull();
    fireEvent.keyDown(f.product, { key: "ArrowDown" });
    expect(list()).not.toBeNull();
    fireEvent.keyDown(f.product, { key: "Escape" });
    fireEvent.click(f.product);
    expect(list()).not.toBeNull();
    fireEvent.keyDown(f.product, { key: "Escape" });
    (f.qty as HTMLElement).focus();
    act(() => (f.product as HTMLElement).focus());
    expect(list()).not.toBeNull();
  });

  it("Enter in the empty product box shuts the list over its words", async () => {
    const { dialog, f } = await filled();
    fireEvent.change(f.product, { target: { value: "" } });
    act(() => (f.product as HTMLElement).focus());
    fireEvent.click(f.product);
    // The browser submits on Enter through the footer button; jsdom does not, so both are fired.
    fireEvent.keyDown(f.product, { key: "Enter" });
    fireEvent.submit(dialog.querySelector("form")!);
    expect(within(dialog).getByText("Description is required.")).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Acme Bag/ })).toBeNull();
    expect(mockCreateBill).not.toHaveBeenCalled();
  });

  it.each([
    ["typed", "Acme Gadget"],
    ["picked", "Acme Bag"],
  ])("removing a line above a %s name moves each name up with its line", async (how, second) => {
    const { dialog } = await filled();
    const add = () => fireEvent.click(within(dialog).getByRole("button", { name: /Add Item/ }));
    add();
    add();
    const boxes = () => within(dialog).getAllByPlaceholderText(/Search product/);
    if (how === "typed") fireEvent.change(boxes()[1]!, { target: { value: second } });
    else {
      fireEvent.focus(boxes()[1]!);
      fireEvent.mouseDown(screen.getByRole("option", { name: /Acme Bag/ }));
    }
    fireEvent.change(boxes()[2]!, { target: { value: "Acme Third" } });
    const costs = within(dialog).getAllByLabelText("Unit Cost ($)");
    for (const c of costs) fireEvent.change(c, { target: { value: "4" } });
    fireEvent.click(dialog.querySelector(".lucide-trash2, .lucide-trash-2")!.closest("button")!);
    expect(boxes().map((b) => (b as HTMLInputElement).value)).toEqual([second, "Acme Third"]);
    press(dialog);
    const [body] = mockCreateBill.mock.calls[0]!;
    expect(body.items.map((l: { description: string }) => l.description)).toEqual([
      second,
      "Acme Third",
    ]);
  });
});
