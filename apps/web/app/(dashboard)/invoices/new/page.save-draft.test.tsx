import * as React from "react";
import userEvent from "@testing-library/user-event";
import { cleanup, act, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import NewInvoicePage from "./page";
import { invoiceDraftKey } from "@/lib/invoice-draft-storage";

/**
 * W-2627: an invoice-first business saves the New sale as a draft invoice (no stock moves) and issues it later.
 * The real useCreateSale runs here, so the posted body and the Idempotency-Key header are what the server gets.
 */

window.HTMLElement.prototype.scrollIntoView = jest.fn();

jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-10-26",
}));
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({
    user: { id: "user-1", role: "SUPER_ADMIN", tenantSlug: "acme" },
    isAuthenticated: true,
    isLoading: false,
  }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Co" }] } }),
  useCustomerPrices: () => ({ data: [] }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));

let mockSettings: () => Promise<unknown>;
let mockProduct: Record<string, unknown>;
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => {
      if (url === "/settings") return mockSettings();
      if (url.startsWith("/products/barcode/")) return Promise.resolve({ data: mockProduct });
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
  useToast: () => ({ toast: mockToast }),
}));

const REGULATED = "Invoices with regulated items are issued right away.";
const PAST_DAY = "A draft can't keep a past delivery day. Issue it now, or set the day to today.";
const WIDGET = { id: "prod-1", name: "Widget", pricePerUnit: "9.99" };
const INVOICE_FIRST = { invoiceLed: true, invoiceStartMode: "sale" };
const settings = (data: Record<string, unknown>) => () => Promise.resolve({ data });

function seed(over: Record<string, unknown> = {}) {
  window.localStorage.setItem(
    invoiceDraftKey("acme", "user-1")!,
    JSON.stringify({
      v: 1,
      savedAt: Date.now(),
      total: 30,
      data: {
        basis: "newSale",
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
        lines: [
          {
            productId: "prod-1",
            description: "Widget",
            qty: 3,
            unitPrice: 10,
            discount: 0,
            taxable: false,
          },
        ],
        ...over,
      },
    }),
  );
}

const button = (name: string) => screen.queryByRole("button", { name });
const ready = async (name: string) => {
  const el = await screen.findByRole("button", { name });
  await waitFor(() => expect(el).toBeEnabled());
  return el;
};
/** The sale body and the request config of the nth POST. */
const post = (n: number) => {
  const [url, body, config] = mockPost.mock.calls[n];
  expect(url).toBe("/orders/sell");
  return { body: body as Record<string, unknown>, config };
};
const keyOf = (n: number) =>
  (post(n).config as { headers: Record<string, string> }).headers["Idempotency-Key"];

async function open(over?: Record<string, unknown>) {
  seed(over);
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await screen.findByRole("button", { name: "Restore" });
  await act(() => new Promise((r) => setTimeout(r, 30))); // the start basis settles before the restore
  await user.click(screen.getByRole("button", { name: "Restore" }));
  await screen.findByDisplayValue("Widget");
  return user;
}

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  mockSettings = settings(INVOICE_FIRST);
  mockProduct = WIDGET;
  mockPost.mockResolvedValue({ data: { id: "inv-1" } });
});

describe("W-2627: Save draft for an invoice-first business", () => {
  it("posts the Issue body with asDraft, no delivery, no delivery day, under an Idempotency-Key", async () => {
    let user = await open({ issueDate: "2026-10-20" });
    await user.click(await ready("Save draft"));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/invoices/inv-1"));
    expect(mockToast).toHaveBeenCalledWith({ title: "Draft saved", variant: "success" });

    cleanup(); // the saved form is done (W-3437): the same sale again on a new one
    user = await open({ issueDate: "2026-10-20" });
    await user.click(await ready("Issue invoice"));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    const draft = post(0).body;
    const issue = post(1).body;
    expect(issue).toMatchObject({ deliveredNow: true, deliveredOn: "2026-10-26", send: true });
    expect(issue).not.toHaveProperty("asDraft");
    expect(draft).toEqual({
      ...issue,
      deliveredNow: false,
      deliveredOn: undefined,
      send: false,
      asDraft: true,
    });
    expect(draft).not.toHaveProperty("deliveredOn");
    expect(draft.orderDate).toBe("2026-10-20"); // a backdated invoice date still goes
    expect(draft).not.toHaveProperty("idempotencyKey");
    expect(post(0).config).toEqual({
      headers: { "Idempotency-Key": expect.stringMatching(/\S{8,}/) },
    });
  });

  it("is off for a known regulated line, with the reason on screen; Issue stays on", async () => {
    mockProduct = { ...WIDGET, trackedCategoryId: "cat-1" };
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Co"));
    await act(async () => capturedOnScan!("012345678905"));
    await screen.findByDisplayValue("Widget");
    const why = await screen.findByText(REGULATED);
    expect(button("Save draft")).toBeDisabled();
    expect(button("Save draft")).toHaveAttribute("aria-describedby", why.id);
    expect(button("Issue invoice")).toBeEnabled();
  });

  it("is off for a past delivery day, with the reason on screen", async () => {
    await open({ deliveredOn: "2026-10-20" });
    const why = await screen.findByText(PAST_DAY);
    expect(button("Save draft")).toBeDisabled();
    expect(button("Save draft")).toHaveAttribute("aria-describedby", why.id);
    expect(button("Issue invoice")).toBeEnabled();
  });

  it("is also in the More menu (phone), same handler and same disabled state", async () => {
    const user = await open();
    await ready("Save draft");
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Save draft" }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(post(0).body).toMatchObject({ asDraft: true, deliveredNow: false, send: false });
  });

  it("the More menu item is off with the button, and says why", async () => {
    const user = await open({ deliveredOn: "2026-10-20" });
    await screen.findByText(PAST_DAY);
    await user.click(screen.getByRole("button", { name: "More actions" }));
    const item = screen.getByRole("menuitem", { name: /save draft/i });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(within(item).getByText(PAST_DAY)).toBeInTheDocument();
  });

  it("deliver later: one button, 'Save for delivery', posting what 'Save draft invoice' posts today", async () => {
    const user = await open({ deliveredNow: false, deliveredOn: "2026-10-27" });
    const save = await ready("Save for delivery");
    expect(button("Save draft")).toBeNull();
    expect(button("Save draft invoice")).toBeNull();
    expect(button("Issue invoice")).toBeNull();
    await user.click(save);
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(post(0).body).toMatchObject({
      deliveredNow: false,
      deliveredOn: "2026-10-27",
      send: false,
    });
    expect(post(0).body).not.toHaveProperty("asDraft");
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Invoice saved" })),
    );
  });

  it.each([
    ["delivered now", {}, "Issue invoice"],
    ["deliver later", { deliveredNow: false, deliveredOn: "2026-10-27" }, "Save draft invoice"],
  ])("not invoice-first, %s: today's button and no Save draft", async (_how, over, name) => {
    mockSettings = settings({});
    await open(over);
    expect(await ready(name)).toBeEnabled();
    expect(button("Save draft")).toBeNull();
    expect(button("Save for delivery")).toBeNull();
  });

  it("while the settings read is loading, the sale buttons are held", async () => {
    let release!: () => void;
    const answer = new Promise((r) => (release = () => r({ data: INVOICE_FIRST })));
    mockSettings = () => answer;
    await open();
    expect(button("Issue invoice")).toBeDisabled();
    await act(async () => {
      release();
      await answer;
    });
    await ready("Issue invoice");
    expect(await ready("Save draft")).toBeEnabled();
  });

  it("a failed settings read shows today's buttons, no Save draft", async () => {
    mockSettings = () => Promise.reject(new Error("offline"));
    await open();
    expect(await ready("Issue invoice")).toBeEnabled();
    expect(button("Save draft")).toBeNull();
  });

  it("an unknown outcome locks the page, and Try again resends the same draft under the same key", async () => {
    mockPost.mockRejectedValueOnce({ response: { status: 500, data: { statusCode: 500 } } });
    const user = await open();
    await user.click(await ready("Save draft"));
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(button("Save draft")).toBeDisabled();
    expect(button("Issue invoice")).toBeDisabled();
    await user.click(again);
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    expect(post(1).body).toEqual(post(0).body);
    expect(post(1).body).toMatchObject({ asDraft: true, deliveredNow: false });
    expect(keyOf(1)).toBe(keyOf(0));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({ title: "Draft saved", variant: "success" }),
    );
  });

  it("a restriction warning's 'Sell anyway' resends a draft, not an issue", async () => {
    mockPost.mockRejectedValueOnce({
      response: {
        status: 409,
        data: {
          code: "RESTRICTION_WARNING",
          message: "Some items are restricted.",
          warningHash: "rw1:abc",
          lines: [
            {
              lineKey: "n:0",
              productId: "prod-1",
              displayName: "Widget",
              outcome: "BLOCK",
              rules: [{ id: "r1", states: ["CA"], legal: true, reasonText: "Restricted in CA." }],
            },
          ],
        },
      },
    });
    const user = await open();
    await user.click(await ready("Save draft"));
    await user.type(await screen.findByLabelText(/reason/i), "Owner approved");
    await user.click(screen.getByRole("button", { name: "Sell anyway" }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    expect(post(1).body).toEqual({
      ...post(0).body,
      restrictionOverrides: [{ lineKey: "n:0", reason: "Owner approved" }],
      warningHash: "rw1:abc",
    });
    expect(post(1).body).toMatchObject({ asDraft: true, deliveredNow: false });
  });
});
