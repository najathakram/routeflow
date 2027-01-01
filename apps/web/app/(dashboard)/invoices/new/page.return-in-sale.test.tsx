import * as React from "react";
import userEvent from "@testing-library/user-event";
import { SALE_RECOVERY_COPY as COPY } from "@routeflow/types/sale-attempt";
import { act, cleanup, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import NewInvoicePage from "./page";

/**
 * W-3736: goods taken back are typed in New sale and saved with it. The real page, the real Returns section and the real
 * useCreateSale run here, so the posted body and its Idempotency-Key are what the server gets; the quote is the server's.
 */

window.HTMLElement.prototype.scrollIntoView = jest.fn();

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
const mockUser = { id: "user-1", role: "OPERATOR", tenantSlug: "acme" };
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: mockUser, isAuthenticated: true, isLoading: false }),
  useOptionalAuth: () => ({ user: mockUser }),
}));
let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
  usePriceEditAllowed: () => true,
}));
let mockAddon = true;
jest.mock("@/lib/api/tobacco", () => ({
  ...jest.requireActual("@/lib/api/tobacco"),
  useHasAddon: () => mockAddon,
}));
const mockCustomers = [
  { id: "cust-1", businessName: "Acme Co" },
  { id: "cust-2", businessName: "Acme Two" },
  { id: "walk-1", businessName: "Walk-in", isWalkIn: true },
];
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: mockCustomers } }),
  useCustomerPrices: () => ({ data: [] }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({
    data: { data: [{ id: "prod-9", name: "Gadget", unit: "each", unitsPerBox: null }] },
  }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
let mockAutoApply = false;
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: { creditAutoApplyOnSend: mockAutoApply } }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
  useOrder: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
let mockCredit = 4;
jest.mock("@/lib/api/inline-returns", () => ({
  useInlineReturnQuote: () => ({
    isPending: false,
    mutate: (_body: unknown, on: { onSuccess: (q: unknown) => void }) =>
      on.onSuccess({
        chunks: [
          {
            sourceOrderId: "order-1",
            sourceInvoiceItemId: "inv-1",
            sourceOrderItemId: "oi-1",
            productId: "prod-9",
            pieces: 1,
            subtotal: mockCredit,
            taxAmount: 0,
            categoryTax: 0,
            priceSource: "SOURCE_INVOICE",
            unitPrice: mockCredit,
          },
        ],
        subtotal: mockCredit,
        taxAmount: 0,
        categoryTax: 0,
        total: mockCredit,
        productBreakdown: {},
        canRefund: false,
        paidInFull: false,
        paidMethods: [],
        paidWithStoreCredit: false,
        customerIsWalkIn: false,
      }),
  }),
}));
let mockSettings: Record<string, unknown> = {};
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => {
      if (url === "/settings") return Promise.resolve({ data: mockSettings });
      if (url.startsWith("/products/barcode/"))
        return Promise.resolve({ data: { id: "prod-1", name: "Widget", pricePerUnit: "10.00" } });
      return Promise.resolve({ data: {} });
    },
    post: (...args: unknown[]) => mockPost(...args),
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
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast, dismiss: jest.fn() }),
}));

type User = ReturnType<typeof userEvent.setup>;
const NOT_KEPT = "The return was not kept. Enter it again.";
const DRAFT_COPY = "Save the sale to record the return.";
const refusal = (status: number, data: object) => ({ response: { status, data } });
const bar = () => screen.getByTestId("invoice-action-bar");
const body = (n: number) => mockPost.mock.calls[n][1] as Record<string, any>;
const keyOf = (n: number) => mockPost.mock.calls[n][2].headers["Idempotency-Key"] as string;
const issue = (user: User) => user.click(screen.getByRole("button", { name: "Issue invoice" }));
const sends = (n: number) => waitFor(() => expect(mockPost).toHaveBeenCalledTimes(n));

async function pick(user: User, name: string) {
  await user.click(await screen.findByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText(name));
}
/** A $10.00 sale to `name`. */
async function ring(name = "Acme Co") {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  if (!mockSettings.invoiceLed)
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
  await pick(user, name);
  await act(async () => capturedOnScan!("012345678905"));
  await screen.findByDisplayValue("Widget");
  return user;
}
async function takeBack(user: User) {
  await user.click(screen.getByRole("button", { name: "Returns" }));
  await user.type(screen.getByLabelText(/add another product/i), "gad");
  await user.click(await screen.findByRole("button", { name: "Gadget" }));
  await user.clear(screen.getByLabelText(/^pieces$/i));
  await user.type(screen.getByLabelText(/^pieces$/i), "1");
  await waitFor(() => expect(bar()).toHaveTextContent("Return"));
}

const notKept = () => mockToast.mock.calls.filter(([t]) => t.title === NOT_KEPT).length;
const leave = () => {
  act(() => void window.dispatchEvent(new Event("pagehide")));
  cleanup();
};
const press = async (user: User, name: string | RegExp) =>
  user.click(await screen.findByRole("button", { name }));
const restore = async (user: User) => {
  await press(user, "Restore");
  await screen.findByText(/Draft restored/);
};
const noCustomer = (user: User) => press(user, /remove customer|change customer|clear/i);
/** Where the return came from. */
const STAGE = {
  none: () => ring(),
  typed: async () => {
    const user = await ring();
    await takeBack(user);
    return user;
  },
  // the answer was lost, the page was opened again, and Try again was answered: that sale was voided
  "put back": async (older: Record<string, string>) => {
    mockPost.mockRejectedValue(new Error("Network Error"));
    await issue(await STAGE.typed());
    await screen.findByTestId("sale-unknown");
    cleanup();
    Object.entries(older).forEach(([k, v]) => window.localStorage.setItem(k, v));
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    mockPost.mockRejectedValue(refusal(409, { code: "COUNTER_SALE_VOIDED" }));
    await press(user, COPY.tryAgain);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Remove return" })).toBeEnabled(),
    );
    return user;
  },
  "typed again over its draft": async () => {
    await STAGE.typed();
    leave();
    return STAGE.typed();
  },
  "typed for another over its draft": async () => {
    await STAGE.typed();
    leave();
    const user = await ring("Acme Two");
    await takeBack(user);
    return user;
  },
};
/** What happens to the sale next. */
const PATH = {
  change: async (user: User) => {
    await press(user, "Change");
    await press(user, /^new invoice/i);
    await screen.findByDisplayValue("Widget");
  },
  "no customer": noCustomer,
  "same customer again": async (user: User) => {
    await noCustomer(user);
    await pick(user, "Acme Co");
  },
  "other customer": async (user: User) => {
    await noCustomer(user);
    await pick(user, "Acme Two");
  },
  reload: async () => {
    leave();
    renderWithProviders(<NewInvoicePage />);
    await restore(userEvent.setup());
  },
  restore,
  "restore same": restore,
  "restore other": restore,
  refused: async (user: User) => {
    mockPost.mockRejectedValue(refusal(400, { message: "No" }));
    await issue(user);
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Could not create the sale" }),
      ),
    );
  },
  removed: async (user: User) => {
    const back = screen.queryByRole("button", { name: "Remove return" });
    if (back) return user.click(back);
    await press(user, "Returns");
    await press(user, "Discard return");
  },
};

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  mockDenied = [];
  mockAddon = true;
  mockCredit = 4;
  mockAutoApply = false;
  mockSettings = {};
  mockPost.mockResolvedValue({ data: { id: "inv-1", status: "SENT" } });
});

describe("W-3736: a return typed in New sale", () => {
  it.each([
    ["less than", 4, "Total $10.00Return −$4.00Amount due$6.00"],
    ["equal to", 10, "Total $10.00Return −$10.00Amount due$0.00"],
    ["more than", 12, "Total $10.00Return −$12.00Amount due$0.00Credit left $2.00"],
  ])("a return %s the sale: the totals, and one save that carries it", async (_l, credit, said) => {
    mockCredit = credit;
    const user = await ring();
    await takeBack(user);
    expect(bar()).toHaveTextContent(said);
    expect(screen.getByTestId("invoice-summary")).toHaveTextContent("Amount due");
    await issue(user);
    await sends(1);
    expect(mockPost.mock.calls[0][0]).toBe("/orders/sell");
    expect(body(0).inlineReturn).toMatchObject({
      returnKey: expect.stringMatching(/\S/),
      items: [{ productId: "prod-9", pieces: 1 }],
    });
    // its credit pays this invoice, so the message offers no Undo
    expect(mockToast).toHaveBeenCalledWith({ title: "Invoice issued", variant: "success" });
  });

  it("no return: the body and the total are as before", async () => {
    const user = await ring();
    expect(bar()).toHaveTextContent("Total amount$10.00");
    expect(bar()).not.toHaveTextContent("Amount due");
    await issue(user);
    await sends(1);
    expect(body(0)).not.toHaveProperty("inlineReturn");
  });

  it.each([
    ["a named customer", "Acme Co", [], true, true],
    ["the walk-in account", "Walk-in", [], true, false],
    ["staff without Orders", "Acme Co", ["ORDERS"], true, false],
    ["a business without returns", "Acme Co", [], false, false],
  ])("%s: Returns offered = %#", async (_l, name, denied, addon, offered) => {
    mockDenied = denied;
    mockAddon = addon;
    await ring(name);
    expect(!!screen.queryByRole("button", { name: "Returns" })).toBe(offered);
  });

  it("a discarded return and a changed customer both stop counting", async () => {
    const user = await ring();
    await takeBack(user);
    await user.click(screen.getByRole("button", { name: "Returns" }));
    await user.click(screen.getByRole("button", { name: "Discard return" }));
    expect(bar()).toHaveTextContent("Total amount$10.00");
    await takeBack(user);
    await user.click(
      screen.getByRole("button", { name: /remove customer|change customer|clear/i }),
    );
    expect(mockToast).toHaveBeenCalledWith({ title: NOT_KEPT, variant: "error" });
    await pick(user, "Acme Two");
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(bar()).toHaveTextContent("Total amount$10.00");
    await issue(user);
    await sends(1);
    expect(body(0)).toMatchObject({ customerId: "cust-2" });
    expect(body(0)).not.toHaveProperty("inlineReturn");
  });

  /** One rule on every path: a return that was there and is gone, without being sent or removed, is said once. */
  it.each<[keyof typeof STAGE, keyof typeof PATH, number]>([
    ["none", "change", 0],
    ["none", "reload", 0],
    ["typed", "change", 1],
    ["typed", "no customer", 1],
    ["typed", "same customer again", 1],
    ["typed", "other customer", 1],
    ["typed", "reload", 1],
    ["typed", "restore same", 0],
    ["typed", "restore other", 1],
    ["typed", "refused", 0],
    ["typed", "removed", 0],
    ["put back", "change", 1],
    ["put back", "no customer", 1],
    ["put back", "same customer again", 1],
    ["put back", "other customer", 1],
    ["put back", "reload", 1],
    ["put back", "restore same", 0],
    ["put back", "restore other", 1],
    ["put back", "refused", 0],
    ["put back", "removed", 0],
    ["typed again over its draft", "restore", 0],
    ["typed for another over its draft", "restore", 1],
  ])("a return %s, then %s: said %d times", async (from, path, said) => {
    if (path.startsWith("restore ")) {
      await ring(path === "restore same" ? "Acme Co" : "Acme Two");
      leave();
    }
    const older = { ...window.localStorage };
    const user = await STAGE[from](older);
    mockToast.mockClear();
    const there = /Amount due/.test(bar().textContent ?? "");
    expect(there).toBe(from !== "none");
    await PATH[path](user);
    expect(notKept()).toBe(said);
    if (screen.queryByTestId("invoice-action-bar"))
      expect(/Amount due/.test(bar().textContent ?? "")).toBe(there && !said && path !== "removed");
  });

  it.each([
    ["on", true, 4, true],
    ["off", false, 4, false],
    ["on, nothing due", true, 12, false],
    ["not known", undefined, 4, true],
  ])(
    "older credits used automatically %s: the amount due says so = %#",
    async (_l, on, credit, said) => {
      mockAutoApply = on as boolean;
      mockCredit = credit;
      const user = await ring();
      expect(bar()).not.toHaveTextContent("less any open credit applied");
      await takeBack(user);
      for (const place of [bar(), screen.getByTestId("invoice-summary")])
        expect(/less any open credit applied/.test(place.textContent ?? "")).toBe(said);
    },
  );

  it("a lost answer: Try again sends the same return, also after a reload, which shows it", async () => {
    mockPost.mockRejectedValue(new Error("Network Error"));
    let user = await ring();
    await takeBack(user);
    await issue(user);
    await user.click(await screen.findByRole("button", { name: COPY.tryAgain }));
    await sends(2);
    await screen.findByTestId("sale-unknown");
    cleanup();
    user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    expect(await screen.findByText("This sale includes a return worth $4.00.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Remove return" })).toBeDisabled();
    expect(bar()).toHaveTextContent("Total $10.00Return −$4.00Amount due$6.00");
    await user.click(screen.getByRole("button", { name: COPY.tryAgain }));
    await sends(3);
    expect(body(0).inlineReturn).toBeTruthy();
    expect([body(1), body(2)]).toEqual([body(0), body(0)]);
    expect([keyOf(1), keyOf(2)]).toEqual([keyOf(0), keyOf(0)]);

    // that sale was voided: the page opens again, the return still on it until it is removed
    mockPost.mockRejectedValue(refusal(409, { code: "COUNTER_SALE_VOIDED" }));
    await user.click(await screen.findByRole("button", { name: COPY.tryAgain }));
    await sends(4);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Remove return" })).toBeEnabled(),
    );
    await issue(user);
    await sends(5);
    expect(body(4).inlineReturn).toEqual(body(0).inlineReturn);
    await user.click(screen.getByRole("button", { name: "Remove return" }));
    expect(bar()).toHaveTextContent("Total amount$10.00");
  });

  it.each([
    ["refused", refusal(400, { message: "No" }), false],
    ["already recorded", refusal(409, { code: "INLINE_RETURN_KEY_TAKEN", message: "x" }), true],
  ])("%s: the return stays typed; the next save keeps its key = %#", async (_l, err, sameKey) => {
    mockPost.mockRejectedValue(err);
    const user = await ring();
    await takeBack(user);
    await issue(user);
    await sends(1);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Issue invoice" })).toBeEnabled(),
    );
    expect(bar()).toHaveTextContent("Return −$4.00");
    await issue(user);
    await sends(2);
    const [a, b] = [body(0).inlineReturn, body(1).inlineReturn];
    expect(b.items).toEqual(a.items);
    expect(b.returnKey === a.returnKey).toBe(sameKey);
  });

  it("a selling warning: Sell anyway sends the same return", async () => {
    mockPost.mockRejectedValueOnce(
      refusal(409, {
        code: "RESTRICTION_WARNING",
        warningHash: "rw1:abc",
        message: "Some items are restricted.",
        lines: [
          {
            ...{ lineKey: "n:0", productId: "prod-1", displayName: "Widget", outcome: "BLOCK" },
            rules: [{ id: "r1", states: ["CA"], legal: true, reasonText: "Restricted in CA." }],
          },
        ],
      }),
    );
    const user = await ring();
    await takeBack(user);
    await issue(user);
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/reason/i), "Owner approved");
    await user.click(within(dialog).getByRole("button", { name: "Sell anyway" }));
    await sends(2);
    expect(body(1).warningHash).toBe("rw1:abc");
    expect(body(1).inlineReturn).toEqual(body(0).inlineReturn);
  });

  it("an invoice-first business: Save draft is off with a return, says why, and the return stays typed", async () => {
    mockSettings = { invoiceLed: true, invoiceStartMode: "sale" };
    const user = await ring();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save draft" })).toBeEnabled());
    await takeBack(user);
    expect(screen.getByText(DRAFT_COPY)).toBeVisible();
    expect(screen.getByRole("button", { name: "Save draft" })).toBeDisabled();
    // a return not worth anything yet is not lost either
    await user.clear(screen.getByLabelText(/^pieces$/i));
    mockCredit = 0;
    await user.type(screen.getByLabelText(/^pieces$/i), "2");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(mockToast).toHaveBeenCalledWith({ title: DRAFT_COPY, variant: "error" });
    expect(mockPost).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/^pieces$/i)).toHaveValue(2);
  });
});
