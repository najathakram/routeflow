import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { invoiceDraftKey } from "@/lib/invoice-draft-storage";
import NewInvoicePage from "./page";

/**
 * W-2606: one invoice holds products AND a typed charge (delivery, setup, a pallet fee). The sale sends it as an
 * unlisted line `{ name, unitPrice, qty }`, which the order engine taxes at the regular rate and moves no stock for.
 */
window.HTMLElement.prototype.scrollIntoView = jest.fn();
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-10-26",
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({
    user: { id: "user-1", role: "SUPER_ADMIN", tenantSlug: "acme" },
    isAuthenticated: true,
    isLoading: false,
  }),
}));
let mockPriceRights = true;
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockPriceRights,
}));
let mockCustomer: { id: string; businessName: string; isTaxExempt?: boolean };
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [mockCustomer] } }),
  useCustomerPrices: () => ({ data: [] }),
}));
let mockProducts: Record<string, unknown>[] = [];
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: mockProducts } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
const saleMutate = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: saleMutate, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
let mockInvoiceLed = true;
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) =>
      Promise.resolve({
        data: url.startsWith("/products/barcode/")
          ? { id: "prod-1", name: "Widget", pricePerUnit: "10.00" }
          : url === "/settings"
            ? { taxRate: 8, invoiceLed: mockInvoiceLed }
            : {},
      }),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
let capturedOnScan: ((code: string) => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void }) => {
    capturedOnScan = props.onScan;
    return null;
  },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
const toast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));

const BLANK_CHARGE = "Enter a name and a price for this charge, or remove it.";
const PICK = "Pick a product from the list, use “Add a charge” for a fee, or remove this line.";
const PICK_NO_RIGHTS = "Pick a product from the list, or remove this line.";
const NO_PRODUCTS =
  "Add at least one product. (For a fee or charge with no products, go back and choose “Fee or correction”.)";
const CHARGE_BODY = { name: "Delivery", unitPrice: 15, qty: 1 };

type User = ReturnType<typeof userEvent.setup>;
const button = (name: string | RegExp) => screen.getByRole("button", { name });

async function openSale(): Promise<User> {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  return user;
}
async function addWidget(user: User, qty = "2") {
  await act(async () => capturedOnScan!("012345678905"));
  await screen.findByDisplayValue("Widget");
  const box = screen.getAllByLabelText("Qty")[0];
  await user.clear(box);
  await user.type(box, qty);
  await user.tab();
}
async function addCharge(user: User, name: string, price: string) {
  await user.click(button("Add a charge"));
  if (name) await user.type(screen.getByLabelText("Charge name"), name);
  if (price) {
    await user.type(screen.getByLabelText("Price"), price);
    await user.tab();
  }
}
const sent = (n = 0) => saleMutate.mock.calls[n][0] as Record<string, any>;
const total = () => screen.getByText("Total amount").nextElementSibling?.textContent;
const issue = () => button("Issue invoice");

const KEY = invoiceDraftKey("acme", "user-1")!;
function seed(lines: Record<string, unknown>[], basis = "newSale") {
  window.localStorage.setItem(
    KEY,
    JSON.stringify({
      v: 1,
      savedAt: Date.now(),
      data: {
        basis,
        customer: { id: "cust-1", businessName: "Acme Co" },
        reference: "",
        subject: "",
        terms: "",
        issueDate: "2026-10-26",
        dueDate: "2026-11-25",
        dueDateEdited: false,
        termsText: "",
        notes: "",
        deliveredNow: true,
        deliveredOn: "2026-10-26",
        depositOpen: false,
        depositPercent: null,
        depositDueDate: "",
        adjustment: 0,
        lines,
      },
    }),
  );
}
const typed = { description: "Delivery", qty: 1, unitPrice: 15, discount: 0, taxable: true };
async function restore(): Promise<User> {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: "Restore" }));
  return user;
}

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear(); // a sale left unknown is kept for the tab
  mockPriceRights = true;
  mockProducts = [];
  mockInvoiceLed = true;
  mockCustomer = { id: "cust-1", businessName: "Acme Co" };
});

describe("W-2606: Add a charge on the sale form", () => {
  it("a charge is sent as an unlisted line and the footer equals the server", async () => {
    const user = await openSale();
    await addWidget(user);
    await addCharge(user, "  Delivery  ", "15");
    // 2 x 10.00 + 15.00 at 8%: tax 2.80, total 37.80 (the server taxes the charge at the regular rate)
    expect(total()).toBe("$37.80");
    expect(screen.getAllByText("$2.80").length).toBeGreaterThan(0);
    await user.click(issue());
    expect(sent().items).toHaveLength(2);
    expect(sent().items[1]).toStrictEqual(CHARGE_BODY);
  });

  it("focus lands on the charge name; the row has no search or unit control", async () => {
    const user = await openSale();
    await addWidget(user);
    const searches = screen.getAllByPlaceholderText(/description \/ product/i).length;
    await user.click(button("Add a charge"));
    expect(screen.getByLabelText("Charge name")).toHaveFocus();
    expect(screen.getByLabelText("Charge name")).toHaveAttribute("maxlength", "256");
    expect(screen.getByLabelText("Quantity")).toHaveValue("1.000");
    expect(screen.getByLabelText("Price")).toBeInTheDocument();
    expect(screen.getAllByPlaceholderText(/description \/ product/i)).toHaveLength(searches);
    expect(screen.getAllByLabelText("Unit price")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /price history/i })).toBeNull();
  });

  it("without price rights the button and its sentence are hidden, and a typed line keeps the old sentence", async () => {
    mockPriceRights = false;
    const user = await openSale();
    expect(screen.queryByRole("button", { name: "Add a charge" })).toBeNull();
    expect(screen.queryByRole("button", { name: /add custom item/i })).toBeNull();
    expect(screen.queryByText("Needs price rights. Ask your admin.")).toBeNull();
    await user.type(screen.getByPlaceholderText(/description \/ product/i), "Gizmo");
    expect(screen.getByText(PICK_NO_RIGHTS)).toBeInTheDocument();
  });

  it.each([
    ["untouched", "", ""],
    ["no name", "", "15"],
    ["priced 0", "Delivery", ""],
  ])("a charge that is %s marks the line and blocks", async (_n, name, price) => {
    const user = await openSale();
    await addWidget(user);
    await addCharge(user, name, price);
    expect(screen.getByText(BLANK_CHARGE)).toBeInTheDocument();
    expect(issue()).toBeDisabled();
    await user.click(screen.getAllByTitle("Remove item").at(-1)!);
    expect(screen.queryByText(BLANK_CHARGE)).toBeNull();
  });

  it("a charge quantity must be whole, and 0 is refused", async () => {
    const user = await openSale();
    await addWidget(user);
    await addCharge(user, "Delivery", "15");
    const qty = screen.getByLabelText("Quantity");
    await user.clear(qty);
    await user.type(qty, "1.5");
    expect(screen.getByText("Enter a whole number of 1 or more.")).toBeInTheDocument();
    await user.clear(qty);
    expect(
      screen.getByText("Enter a quantity of 1 or more, or remove this line."),
    ).toBeInTheDocument();
    expect(issue()).toBeDisabled();
  });

  it("a scan never takes over an untouched charge", async () => {
    const user = await openSale();
    await user.click(button("Add a charge"));
    await user.click(screen.getAllByTitle("Remove item")[0]); // only the charge is left
    // no product row is left, so the top scan box is the way in
    await user.type(screen.getByPlaceholderText(/scan barcode/i), "012345678905{Enter}");
    expect(await screen.findByDisplayValue("Widget")).toBeInTheDocument();
    expect(screen.getByLabelText("Charge name")).toBeInTheDocument();
  });

  it("the only line can be removed when it is a charge", async () => {
    const user = await openSale();
    await user.click(button("Add a charge"));
    await user.click(screen.getAllByTitle("Remove item")[0]);
    await user.click(screen.getByTitle("Remove item"));
    expect(screen.queryByLabelText("Charge name")).toBeNull();
    expect(screen.getByPlaceholderText(/description \/ product/i)).toBeInTheDocument();
    act(() => button("Undo").click()); // W-3425: in place of the blank row
    expect(screen.getByLabelText("Charge name")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/description \/ product/i)).toBeNull();
  });

  it("a typed line with no product is still refused", async () => {
    const user = await openSale();
    await addWidget(user);
    await user.click(button(/add line item/i));
    await user.type(screen.getAllByPlaceholderText(/description \/ product/i)[1], "Gizmo");
    expect(screen.getByText(PICK)).toBeInTheDocument();
    expect(issue()).toBeDisabled();
  });

  it("charges with no product are refused with the Fee or correction sentence", async () => {
    const user = await openSale();
    await addCharge(user, "Delivery", "15");
    await user.click(issue());
    expect(toast).toHaveBeenCalledWith({ title: NO_PRODUCTS, variant: "error" });
    expect(saleMutate).not.toHaveBeenCalled();
  });

  it("deliver later (save draft) sends the same line", async () => {
    const user = await openSale();
    await addWidget(user);
    await addCharge(user, "Delivery", "15");
    await user.click(button("No, deliver later"));
    await user.click(button("Save draft invoice"));
    expect(sent().deliveredNow).toBe(false);
    expect(sent().items[1]).toStrictEqual(CHARGE_BODY);
  });

  it("a tax-exempt customer pays no tax on the charge", async () => {
    mockCustomer = { id: "cust-1", businessName: "Acme Co", isTaxExempt: true };
    const user = await openSale();
    await addWidget(user);
    await addCharge(user, "Delivery", "15");
    expect(total()).toBe("$35.00");
  });

  it("a tax-exempt customer pays no tax on the fee form either", async () => {
    mockCustomer = { id: "cust-1", businessName: "Acme Co", isTaxExempt: true };
    const user = await openSale();
    await addCharge(user, "Delivery", "15");
    await user.click(button("Change"));
    await user.click(await screen.findByRole("button", { name: /^fee or correction/i }));
    expect(total()).toBe("$15.00");
  });

  it("a restored draft keeps the mark", async () => {
    seed([
      { ...typed, productId: "p-1", description: "Widget" },
      { ...typed, charge: true },
    ]);
    const user = await restore();
    expect(await screen.findByLabelText("Charge name")).toHaveValue("Delivery");
    await user.click(issue());
    expect(sent().items[1]).toStrictEqual(CHARGE_BODY);
  });

  it("a restored draft without the mark stays a typed line, never a charge", async () => {
    seed([{ ...typed, productId: "p-1", description: "Widget" }, typed]);
    await restore();
    expect(await screen.findByText(PICK)).toBeInTheDocument();
    expect(screen.queryByLabelText("Charge name")).toBeNull();
  });

  it("a retry after a lost answer resends the same body and key", async () => {
    const user = await openSale();
    await addWidget(user);
    await addCharge(user, "Delivery", "15");
    await user.click(issue());
    act(() => saleMutate.mock.calls[0][1].onError(new Error("Network Error")));
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(saleMutate).toHaveBeenCalledTimes(2));
    expect(sent(1)).toStrictEqual(sent(0));
    expect(sent(0).items[1]).toStrictEqual(CHARGE_BODY);
  });

  it("the mark survives a trip to the fee form, and the fee form keeps Add custom item", async () => {
    const user = await openSale();
    await addCharge(user, "Delivery", "15");
    await user.click(button("Change"));
    await user.click(await screen.findByRole("button", { name: /^fee or correction/i }));
    expect(screen.queryByRole("button", { name: "Add a charge" })).toBeNull();
    expect(button(/add custom item/i)).toBeEnabled();
    expect(screen.getAllByDisplayValue("Delivery")).toHaveLength(1);
    await user.click(button("Change"));
    await user.click(screen.getByRole("button", { name: /^new invoice/i }));
    expect(screen.getByLabelText("Charge name")).toHaveValue("Delivery");
  });

  it("following “Fee or correction” keeps the charge's tax and leaves no blank row to refuse", async () => {
    const user = await openSale();
    await addCharge(user, "Delivery", "15");
    expect(total()).toBe("$16.20");
    await user.click(button("Change"));
    await user.click(await screen.findByRole("button", { name: /^fee or correction/i }));
    expect(total()).toBe("$16.20");
    expect(screen.getAllByLabelText("Description")).toHaveLength(1);
  });

  it("a product picked on a line that came from a charge makes it a product line for good", async () => {
    mockInvoiceLed = false; // with the switch on the fee form has no product search
    const user = await openSale();
    await addCharge(user, "Wid", "15");
    await user.click(button("Change"));
    await user.click(await screen.findByRole("button", { name: /^fee or correction/i }));
    mockProducts = [{ id: "prod-1", name: "Widget", pricePerUnit: "10.00", unit: "each" }];
    await user.type(screen.getByDisplayValue("Wid"), "g");
    await user.click(await screen.findByText("Widget"));
    await user.type(await screen.findByDisplayValue("Widget"), " x"); // typing over it clears the product
    await user.click(button("Change"));
    await user.click(screen.getByRole("button", { name: /^new invoice/i }));
    expect(screen.getByDisplayValue("Widget x")).toBeInTheDocument();
    expect(screen.queryByLabelText("Charge name")).toBeNull();
  });
});
