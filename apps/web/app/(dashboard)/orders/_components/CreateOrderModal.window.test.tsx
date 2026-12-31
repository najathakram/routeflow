import * as React from "react";
import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { CreateOrderModal } from "./CreateOrderModal";
import { CustomerSearchPicker } from "./CustomerSearchPicker";

/**
 * W-2975: Create Order caps its height and scrolls its middle, so Close and the footer stay on screen while a phone
 * keyboard is open. Its two search lists sit in the flow (an absolute list hangs out of a scroll body) and stay next
 * to their field, so Tab still walks from the field through the rows.
 */
const mockScroll = jest.fn(function (this: HTMLElement, { block }: { block: string }) {
  const { top, bottom } = this.getBoundingClientRect();
  if (block === "nearest") mockScrolled += Math.max(0, bottom - MIDDLE.bottom);
  if (block !== "nearest" || top < MIDDLE.top) mockScrolled += top - MIDDLE.top;
});
window.HTMLElement.prototype.scrollIntoView =
  mockScroll as unknown as typeof HTMLElement.prototype.scrollIntoView;
/** Every scroll asked for so far, in order: the element and where it should land. */
const scrolls = () =>
  mockScroll.mock.calls.map(([o], i) => [mockScroll.mock.instances[i], o.block]);

/**
 * jsdom lays nothing out. These are the boxes of the window at 390x420: the middle, in it a taller form (which has
 * `overflow-y-auto` too, but no height limit), in the form the rows, 40 px each. The first one opens behind the footer.
 */
const MIDDLE = { top: 129, bottom: 294 };
const BEHIND_FOOTER = 298;
let mockFirstRow = BEHIND_FOOTER;
let mockScrolled = 0;
window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
  const li = this.closest("li");
  const box = (top: number, height: number) => ({ top, bottom: top + height });
  const place = li
    ? box(mockFirstRow + 40 * [...li.parentElement!.children].indexOf(li) - mockScrolled, 40)
    : this.closest("form")
      ? box(MIDDLE.top - mockScrolled, 1200)
      : MIDDLE;
  return { left: 0, right: 0, x: 0, y: place.top, width: 0, height: 0, ...place } as DOMRect;
};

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
  mockScroll.mockClear();
  mockFirstRow = BEHIND_FOOTER;
  mockScrolled = 0;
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

  it.each(["Customers", "Products"])(
    "%s list: opening scrolls its first row out from behind the footer, an arrow key the marked row, new results nothing",
    async (name) => {
      const isCustomer = name === "Customers";
      const answer = (names: string[]) => {
        mockCustomers = names.map(customer);
        mockProducts = names.map(product);
      };
      answer(["Acme A", "Acme B", "Acme C"]);
      const { dialog } = await openWindow();
      const user = userEvent.setup({ delay: null });
      const field = within(dialog).getByPlaceholderText(
        isCustomer ? CUSTOMER_FIELD : PRODUCT_FIELD,
      );
      await user.type(field, "Acme");
      const list = await within(dialog).findByRole("listbox", { name });
      const rows = within(list).getAllByRole("option");
      expect(rows[0].getBoundingClientRect().bottom).toBe(MIDDLE.bottom);
      const opened = [[rows[0].parentElement, "nearest"]];
      expect(scrolls()).toEqual(opened);

      await user.keyboard("{ArrowDown}{ArrowDown}{ArrowUp}");
      const marked = [rows[0], rows[1], rows[0]].map((row) => [row, "nearest"]);
      expect(scrolls()).toEqual([...opened, ...marked]);

      answer(["Acme B", "Acme D"]);
      await user.type(field, " ");
      await within(list).findByRole("option", { name: /^Acme D/ });
      expect(scrolls()).toHaveLength(4);
      expect(field).toHaveFocus();
    },
  );

  it("products: the empty line shown while the search loads gives way to results, which come into view too", async () => {
    const { dialog } = await openWindow();
    const user = userEvent.setup({ delay: null });
    const field = within(dialog).getByPlaceholderText(PRODUCT_FIELD);
    await user.type(field, "Acme");
    await within(dialog).findByText("No products found.");
    mockScrolled = 0;
    mockProducts = [product("Acme A")];
    await user.type(field, " ");
    const row = await within(dialog).findByRole("option", { name: /^Acme A/ });
    expect(row.getBoundingClientRect().bottom).toBe(MIDDLE.bottom);
  });

  it.each(["Customers", "Products"])(
    "%s list: opening with its first row in view moves nothing",
    async (name) => {
      mockFirstRow = 254; // its last pixel is the middle's last
      mockCustomers = [customer("Acme A"), customer("Acme B")];
      mockProducts = [product("Acme A")];
      const { dialog } = await openWindow();
      const field = name === "Customers" ? CUSTOMER_FIELD : PRODUCT_FIELD;
      await userEvent.type(within(dialog).getByPlaceholderText(field), "Acme");
      await within(dialog).findByRole("listbox", { name });
      expect(mockScrolled).toBe(0);
    },
  );

  /**
   * The mouse events are sent by hand, as Chromium and WebKit were seen to send them. A row that arrives under a still
   * mouse gets mouseenter, and after a scroll in WebKit also a mousemove at the old place; a real move has a new place.
   * After a turn of the wheel Chromium sends the new row mouseenter only.
   */
  it.each(
    ["Customers", "Products"].flatMap((name) => [
      { name, mouse: "still", marks: false },
      { name, mouse: "moved onto the row", marks: true },
      { name, mouse: "wheel turned over the list", marks: true },
      { name, mouse: "nudged before the list opens", marks: false },
      { name, mouse: "wheel turned, then typed", marks: false },
      { name, mouse: "typed, then wheel turned before the list opens", marks: false },
    ]),
  )("$name list, mouse $mouse: marks a row for Enter: $marks", async ({ name, mouse, marks }) => {
    mockCustomers = [customer("Acme A"), customer("Acme B")];
    mockProducts = [product("Acme A"), product("Acme B")];
    (apiClient.get as jest.Mock).mockImplementation(async (url: string) => ({
      data: url.startsWith("/products/barcode/") ? product("Acme Scanned") : { taxRate: 0 },
    }));
    const { dialog } = await openWindow();
    const isCustomer = name === "Customers";
    const field = within(dialog).getByPlaceholderText(isCustomer ? CUSTOMER_FIELD : PRODUCT_FIELD);
    await userEvent.click(field);
    fireEvent.mouseMove(field, { clientX: 100, clientY: 150 });
    if (mouse === "wheel turned, then typed") fireEvent.wheel(field);
    fireEvent.keyDown(field, { key: "1" });
    fireEvent.change(field, { target: { value: "S1" } });
    let clientY = 150;
    if (mouse === "nudged before the list opens")
      fireEvent.mouseMove(field, { clientX: 100, clientY: (clientY = 152) });
    if (mouse.startsWith("typed, then wheel")) fireEvent.wheel(field);
    expect(within(dialog).queryByRole("option")).toBeNull(); // the list is not open yet
    const row = await within(dialog).findByRole("option", { name: /^Acme B/ });
    if (mouse === "wheel turned over the list") fireEvent.wheel(row);
    fireEvent.mouseEnter(row, { clientX: 100, clientY });
    if (mouse === "moved onto the row") clientY = 152;
    if (mouse !== "wheel turned over the list") fireEvent.mouseMove(row, { clientX: 100, clientY });
    expect(row).toHaveAttribute("aria-selected", String(marks));

    fireEvent.keyDown(field, { key: "Enter" });
    if (isCustomer && !marks) {
      expect(field).toHaveValue("S1"); // nobody picked
    } else if (isCustomer) {
      await waitFor(() => expect(field).not.toBeInTheDocument());
      expect(within(dialog).getByText("Acme B")).toBeInTheDocument();
    } else {
      const [added, other] = marks ? ["Acme B", "Acme Scanned"] : ["Acme Scanned", "Acme B"];
      expect(await within(dialog).findByText(added)).toBeInTheDocument();
      expect(within(dialog).queryByText(other)).toBeNull();
    }
  });

  it.each(["Customers", "Products"])(
    "%s list, wheel then an arrow key: the mark goes on from the row under the mouse, and Enter takes it",
    async (name) => {
      mockCustomers = ["Acme A", "Acme B", "Acme C"].map(customer);
      mockProducts = ["Acme A", "Acme B", "Acme C"].map(product);
      const { dialog } = await openWindow();
      const field = within(dialog).getByPlaceholderText(
        name === "Customers" ? CUSTOMER_FIELD : PRODUCT_FIELD,
      );
      await userEvent.type(field, "Acme");
      const row = (n: RegExp) => within(dialog).findByRole("option", { name: n });
      fireEvent.wheel(await row(/^Acme B/));
      fireEvent.mouseEnter(await row(/^Acme B/));
      fireEvent.keyDown(field, { key: "ArrowDown" });
      expect(await row(/^Acme C/)).toHaveAttribute("aria-selected", "true");
      fireEvent.keyDown(field, { key: "Enter" });
      expect(await within(dialog).findByText("Acme C")).toBeInTheDocument();
      expect(within(dialog).queryByText("Acme B")).toBeNull();
    },
  );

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
    expect(scrolls()).toEqual([]); // and the page does not move when it opens
  });
});
