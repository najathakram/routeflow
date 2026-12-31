import * as React from "react";
import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { CreateOrderModal } from "./CreateOrderModal";
import { CustomerSearchPicker } from "./CustomerSearchPicker";

/**
 * W-2975: Create Order caps its height and scrolls its middle, so Close and the footer stay on screen while a phone
 * keyboard is open. Its two search lists sit in the flow (an absolute list hangs out of a scroll body) and stay next
 * to their field, so Tab still walks from the field through the rows.
 */
window.HTMLElement.prototype.scrollIntoView = jest.fn();

const LONG =
  "Acme Extra Long Name for a Wholesale Market and Delicatessen on the Corner of Main Street";
let mockCustomers: unknown[] = [];
let mockHeld: unknown[] = [];
let mockProducts: unknown[] = [];
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/orders",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: (p?: { status?: string }) => {
    const data = p?.status === "INACTIVE" ? mockHeld : mockCustomers;
    return { data: { data, meta: { total: data.length } } };
  },
  useCustomerPrices: () => ({ data: [] }),
  useCustomer: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: mockProducts } }),
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: { taxRate: 0 } }),
    post: jest.fn().mockResolvedValue({ data: { id: "d1" } }),
    patch: jest.fn().mockResolvedValue({ data: {} }),
    delete: jest.fn(),
  },
}));

const CUSTOMER_FIELD = "Search by business name…";
const PRODUCT_FIELD = "Search by name, SKU or scan barcode…";
const customer = (businessName: string) => ({ id: businessName, businessName, pricingTier: 1 });
const product = (name: string) => ({ id: name, name, sku: "S1", unit: "each", pricePerUnit: "2" });

async function openWindow() {
  const onClose = jest.fn();
  renderWithProviders(<CreateOrderModal isOpen onClose={onClose} />);
  const dialog = await screen.findByRole("dialog");
  const body = dialog.querySelector<HTMLElement>(":scope > .overflow-y-auto");
  return { dialog, body, onClose };
}

beforeEach(() => {
  localStorage.clear();
  mockCustomers = [];
  mockHeld = [];
  mockProducts = [];
});

describe("Create Order window (W-2975)", () => {
  it("scrolls one middle part; Close, Minimize and the footer buttons stay outside it", async () => {
    const { dialog, body } = await openWindow();
    expect(body).not.toBeNull();
    for (const name of ["Close", "Minimize", "Save as draft", /^Create Order/]) {
      expect(body!.contains(within(dialog).getByRole("button", { name }))).toBe(false);
    }
    expect(body!.contains(within(dialog).getByPlaceholderText(CUSTOMER_FIELD))).toBe(true);
    // no second height limit inside the scrolling part
    expect(body!.querySelector("form")!.className).not.toMatch(/max-h-/);
  });

  it("is held by its top edge and stops inside the visible screen", async () => {
    const { dialog } = await openWindow();
    const classes = dialog.className.split(/\s+/);
    expect(classes).toEqual(
      expect.arrayContaining([
        "translate-y-0",
        "top-[4vh]",
        "max-h-[92vh]",
        "supports-[height:100dvh]:top-[4dvh]",
        "supports-[height:100dvh]:max-h-[92dvh]",
        "max-w-2xl",
      ]),
    );
    expect(classes).not.toContain("-translate-y-1/2");
  });

  it.each([
    { list: "Customers", rows: "one", first: /^Acme Foods/ },
    { list: "Customers", rows: "long name", first: new RegExp(`^${LONG}`) },
    { list: "Customers", rows: "none", first: 'Add "Acme" as a new customer' },
    { list: "Customers", rows: "held", first: "Open customer", role: "link" },
    { list: "Products", rows: "one", first: /^Acme Cola/ },
    { list: "Products", rows: "long name", first: new RegExp(`^${LONG}`) },
    { list: "Products", rows: "none", first: /Create new product/ },
  ])("$list list, $rows: in the flow under its field, and Tab reaches it", async (row) => {
    const isCustomer = row.list === "Customers";
    const names = { one: [isCustomer ? "Acme Foods" : "Acme Cola"], "long name": [LONG] }[row.rows];
    if (isCustomer) mockCustomers = (names ?? []).map(customer);
    else mockProducts = (names ?? []).map(product);
    if (row.rows === "held") mockHeld = [{ ...customer("Acme Foods"), status: "INACTIVE" }];

    const { dialog, body } = await openWindow();
    expect(within(dialog).queryByRole("listbox", { name: row.list })).toBeNull();
    const user = userEvent.setup({ delay: null });
    const field = within(dialog).getByPlaceholderText(isCustomer ? CUSTOMER_FIELD : PRODUCT_FIELD);
    await user.type(field, "Acme");
    const list = await within(dialog).findByRole("listbox", { name: row.list });
    const role = row.role ?? (row.rows === "none" && isCustomer ? "button" : "option");
    const first = await within(list).findByRole(role, { name: row.first });

    expect(field).toHaveFocus();
    expect(list.className).not.toMatch(/\babsolute\b/);
    expect(body?.contains(list)).toBe(true);
    expect(field.parentElement).toBe(list.parentElement);
    if (!isCustomer) {
      // its own line under the field and the scan button, though it comes before the button for Tab
      expect(list.parentElement).toHaveClass("flex-wrap");
      expect(list).toHaveClass("order-last", "basis-full");
    }
    await user.tab();
    expect(first).toHaveFocus();
  });

  it("arrow keys and Enter pick; Escape closes the list, not the window", async () => {
    mockCustomers = [customer("Acme Foods"), customer("Acme Deli")];
    const { dialog, onClose } = await openWindow();
    const user = userEvent.setup({ delay: null });
    await user.type(within(dialog).getByPlaceholderText(CUSTOMER_FIELD), "Acme");
    await within(dialog).findByRole("listbox", { name: "Customers" });
    await user.keyboard("{Escape}");
    expect(within(dialog).queryByRole("listbox", { name: "Customers" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}{Enter}");
    expect(within(dialog).getByRole("button", { name: "Change customer" })).toBeInTheDocument();
    expect(within(dialog).getByText("Acme Deli")).toBeInTheDocument();
  });

  // jsdom lays nothing out, so the sizes are set by hand.
  it.each([
    { screen: "phone", typed: "", closes: false },
    { screen: "phone", typed: "Acme", closes: false },
    { screen: "desktop", typed: "", closes: true },
    { screen: "desktop", typed: "Acme", closes: true },
  ])("a tap outside, $screen, typed '$typed': closes = $closes", async (row) => {
    const { dialog, body, onClose } = await openWindow();
    const set = (el: Element | null, key: string, value: number) =>
      el && Object.defineProperty(el, key, { configurable: true, value });
    set(dialog, "offsetWidth", row.screen === "phone" ? window.innerWidth : 672);
    set(body, "scrollHeight", 900);
    set(body, "clientHeight", 300);
    const field = within(dialog).getByPlaceholderText(CUSTOMER_FIELD);
    if (row.typed) fireEvent.change(field, { target: { value: row.typed } });
    await new Promise((r) => setTimeout(r, 0)); // Radix listens for outside taps from the next task
    fireEvent.pointerDown(document.querySelector("[data-modal-overlay]")!);
    fireEvent.click(document.querySelector("[data-modal-overlay]")!);
    if (row.closes) await waitFor(() => expect(onClose).toHaveBeenCalled());
    else {
      await new Promise((r) => setTimeout(r, 50));
      expect(onClose).not.toHaveBeenCalled();
      expect(field).toHaveValue(row.typed);
    }
  });

  it("the payments pages' customer search still hangs its list under the field", () => {
    renderWithProviders(
      <CustomerSearchPicker
        value="Acme"
        onValueChange={() => {}}
        results={[{ id: "c1", businessName: "Acme Foods" }]}
        searched
        listOpen
        onListOpenChange={() => {}}
        onPick={() => {}}
        inputRef={React.createRef()}
      />,
    );
    expect(screen.getByRole("listbox", { name: "Customers" })).toHaveClass(
      "absolute left-0 right-0 top-full z-10 mt-1 overflow-hidden rounded-lg border border-surface-border bg-white shadow-dropdown",
      { exact: true },
    );
  });
});
