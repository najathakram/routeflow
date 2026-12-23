import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { invoiceDraftKey } from "@/lib/invoice-draft-storage";
import { INVOICE_REPLAY_TARGET_REMOVED_COPY } from "@routeflow/types/sale-attempt";
import NewInvoicePage from "./page";

/**
 * W-2762 + W-2754: an invoice can be saved while the answer is lost. The create key lives in the stored draft, so a
 * reload + Restore resends it; the page says what it knows (unconfirmed, or already saved). Real create hook and draft.
 */

window.HTMLElement.prototype.scrollIntoView = jest.fn();

const UNCONFIRMED =
  "We couldn't confirm that your invoice was saved. Press Save again. It won't be made twice.";
const REPLAYED = "Your earlier invoice had already been saved. No second invoice was made.";

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({
    user: { id: "user-1", role: "SUPER_ADMIN", tenantSlug: "acme" },
    isAuthenticated: true,
    isLoading: false,
  }),
}));

let mockToastSeq = 0;
const mockToast = jest.fn((_t: unknown) => `t-${++mockToastSeq}`);
const mockDismiss = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast, dismiss: mockDismiss }),
}));

jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({
    data: {
      data: [
        { id: "cust-1", businessName: "Acme Co" },
        { id: "cust-2", businessName: "Acme Beta" },
      ],
    },
  }),
  useCustomerPrices: () => ({ data: [] }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

const mockPost = jest.fn();
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: (...a: unknown[]) => mockPost(...a),
    patch: jest.fn().mockResolvedValue({ data: {} }),
    delete: jest.fn(),
  },
}));

jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useUpdateInvoice: () => ({
    mutate: jest.fn((_v: unknown, o: { onSuccess?: () => unknown }) => o.onSuccess?.()),
    mutateAsync: jest.fn().mockResolvedValue({}),
    isPending: false,
  }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
const mockCreateSale = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockCreateSale, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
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

const KEY = invoiceDraftKey("acme", "user-1")!;
const storedKey = () => JSON.parse(window.localStorage.getItem(KEY) ?? "null")?.data?.submitKey;
const creates = () => mockPost.mock.calls.filter((c) => c[0] === "/invoices");
const keyOf = (n: number) => creates()[n]?.[2]?.headers?.["Idempotency-Key"];
const toasts = () => mockToast.mock.calls.map((c) => c[0] as Record<string, any>);
const said = (title: string) => toasts().filter((t) => t.title === title);
const fail = (status?: number, data: object = {}) =>
  status ? { response: { status, data } } : new Error("Network Error");

const SAVE = /save as draft/i;
const BUTTONS: Array<[string, RegExp]> = [
  ["Save as draft", SAVE],
  ["Save and send", /save and send/i],
  ["Preview", /^preview$/i],
  ["Download", /^download$/i],
];

async function open(basis: RegExp = /^fee or correction \(no products\)$/i) {
  const user = userEvent.setup();
  const view = renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: basis }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  capturedOnScan!("012345678905");
  await screen.findByDisplayValue("Widget");
  return { user, view };
}
async function reload(view: ReturnType<typeof renderWithProviders>) {
  view.unmount();
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: "Restore" }));
  await screen.findByDisplayValue("Widget");
  return user;
}
const press = (user: ReturnType<typeof userEvent.setup>, name: RegExp) =>
  user.click(screen.getByRole("button", { name }));

beforeEach(() => {
  jest.clearAllMocks();
  mockToastSeq = 0;
  capturedOnScan = undefined;
  window.localStorage.clear();
  mockPost.mockResolvedValue({ data: { id: "inv-1", invoiceNumber: "INV-1" } });
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({
      data: url.startsWith("/products/barcode/")
        ? { id: "prod-1", name: "Widget", pricePerUnit: "9.99" }
        : {},
    }),
  );
});

describe("W-2762: the create key survives a lost answer", () => {
  it("reload while the request is out, Restore, Save: the same key", async () => {
    mockPost.mockReturnValueOnce(new Promise(() => {}));
    const { user, view } = await open();
    await press(user, SAVE);
    await waitFor(() => expect(creates()).toHaveLength(1));
    expect(storedKey()).toBe(keyOf(0));
    const again = await reload(view);
    await press(again, SAVE);
    await waitFor(() => expect(creates()).toHaveLength(2));
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("lost answer, edit, told the earlier one was saved, Save again: a new invoice, never a dead end", async () => {
    mockPost
      .mockRejectedValueOnce(fail())
      .mockRejectedValueOnce(fail(409, { code: "INVOICE_CREATE_KEY_CONFLICT" }));
    const { user } = await open();
    await press(user, SAVE);
    await waitFor(() => expect(said(UNCONFIRMED)).toHaveLength(1));
    await user.type(screen.getByDisplayValue("Widget"), " two");
    said(UNCONFIRMED)[0].onDismiss(); // the real toast says so when the next press closes it
    await press(user, SAVE);
    await waitFor(() => expect(said("Invoice already saved")).toHaveLength(1));
    expect(document.documentElement.style.getPropertyValue("--toast-bottom-inset")).not.toBe("");
    await press(user, SAVE);
    await waitFor(() => expect(creates()).toHaveLength(3));
    expect(keyOf(1)).toBe(keyOf(0));
    expect(keyOf(2)).not.toBe(keyOf(0));
    await waitFor(() => expect(said("Draft saved")).toHaveLength(1));
  });

  it.each(BUTTONS)(
    "%s: lost answer, that invoice deleted, Save: one press saves under a new key",
    async (_n, button) => {
      mockPost
        .mockRejectedValueOnce(fail())
        .mockRejectedValueOnce(fail(410, { code: "INVOICE_REPLAY_TARGET_REMOVED" }));
      const { user, view } = await open();
      await press(user, button);
      await waitFor(() => expect(said(UNCONFIRMED)).toHaveLength(1));
      const again = await reload(view);
      mockToast.mockClear();
      await press(again, button);
      await waitFor(() => expect(creates()).toHaveLength(3));
      expect(keyOf(1)).toBe(keyOf(0));
      expect(keyOf(2)).not.toBe(keyOf(0));
      expect(JSON.stringify(toasts())).not.toContain(INVOICE_REPLAY_TARGET_REMOVED_COPY);
    },
  );

  it.each(
    BUTTONS.flatMap(([n, b]) => [
      [n, "no answer", b, undefined],
      [n, "a 500", b, 500],
    ]) as Array<[string, string, RegExp, number | undefined]>,
  )(
    "%s with %s: the one message, stays, closes on the next press",
    async (_n, _w, button, code) => {
      mockPost.mockRejectedValue(fail(code));
      const { user } = await open();
      await press(user, button);
      await waitFor(() => expect(said(UNCONFIRMED)).toHaveLength(1));
      expect(toasts()).toHaveLength(1);
      expect(said(UNCONFIRMED)[0].duration).toBe(Infinity);
      expect(mockDismiss).not.toHaveBeenCalled();
      await press(user, button);
      await waitFor(() => expect(said(UNCONFIRMED)).toHaveLength(2));
      expect(mockDismiss.mock.calls).toEqual([["t-1"]]);
    },
  );

  it("the message sits above the action bar while it is up, and leaves no offset behind", async () => {
    const inset = () => document.documentElement.style.getPropertyValue("--toast-bottom-inset");
    mockPost.mockRejectedValue(fail());
    const { user } = await open();
    await press(user, SAVE);
    await waitFor(() => expect(said(UNCONFIRMED)).toHaveLength(1));
    expect(inset()).toBe("12px"); // jsdom lays nothing out: a 0 px bar + the 12 px gap
    said(UNCONFIRMED)[0].onDismiss();
    expect(inset()).toBe("");
  });

  it("leaving the page closes the message", async () => {
    mockPost.mockRejectedValue(fail(500));
    const { user, view } = await open();
    await press(user, SAVE);
    await waitFor(() => expect(said(UNCONFIRMED)).toHaveLength(1));
    view.unmount();
    expect(mockDismiss.mock.calls).toEqual([["t-1"]]);
  });

  it("a 400 keeps today's words", async () => {
    mockPost.mockRejectedValue(fail(400));
    const { user } = await open();
    await press(user, SAVE);
    await waitFor(() => expect(said("Failed to create invoice")).toHaveLength(1));
    expect(said("Failed to create invoice")[0].description).toBe(
      "Please check your inputs and try again.",
    );
    expect(said(UNCONFIRMED)).toHaveLength(0);
  });

  it.each([
    ["Preview", /^preview$/i, "Couldn't build preview"],
    ["Download", /^download$/i, "Couldn't generate PDF"],
  ])("%s: a PDF read that fails after a good create keeps today's words", async (_n, b, title) => {
    mockPost.mockResolvedValue({ data: { id: "inv-1", updatedAt: "T" } });
    const { user } = await open();
    mockGet.mockRejectedValue(fail(500));
    await press(user, b);
    await waitFor(() => expect(said(title)).toHaveLength(1));
    expect(said(UNCONFIRMED)).toHaveLength(0);
  });

  it.each(BUTTONS)("%s answered by a replay says no second invoice was made", async (_n, b) => {
    mockPost.mockResolvedValue({ data: { id: "inv-1", invoiceNumber: "INV-1", replayed: true } });
    const { user } = await open();
    await press(user, b);
    await waitFor(() => expect(said(REPLAYED)).toHaveLength(1));
    expect(said("Draft saved")).toHaveLength(0);
    expect(said("Invoice sent")).toHaveLength(0);
  });

  it("customer switch: the fresh create has a new key and says a replay", async () => {
    mockPost.mockImplementation((url: string) => {
      if (url.endsWith("/change-customer"))
        return Promise.reject(fail(409, { code: "CHANGE_CUSTOMER_OFF" }));
      const first = creates().length === 1;
      return Promise.resolve({ data: { id: first ? "a" : "b", replayed: !first } });
    });
    const { user } = await open();
    await press(user, /^preview$/i);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/invoices/a/pdf"));
    await user.click(screen.getByTitle("Remove customer"));
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Beta"));
    await press(user, SAVE);
    await waitFor(() => expect(said(REPLAYED)).toHaveLength(1));
    expect(keyOf(1)).toEqual(expect.any(String));
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  // /orders/sell compares products and counts only: the old key would open the first sale at its old prices.
  it("New sale is as before: its key is not kept in the draft, so Restore sends a new one", async () => {
    const { user, view } = await open(/^new invoice/i);
    await press(user, /issue invoice/i);
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
    window.dispatchEvent(new Event("pagehide")); // a real reload writes the draft
    expect(window.localStorage.getItem(KEY)).toContain("Widget");
    expect(storedKey()).toBeUndefined();
    const again = await reload(view);
    await press(again, /issue invoice/i);
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(2));
    const [first, second] = mockCreateSale.mock.calls.map((c) => c[0].idempotencyKey);
    expect(second).toEqual(expect.any(String));
    expect(second).not.toBe(first);
  });
});
