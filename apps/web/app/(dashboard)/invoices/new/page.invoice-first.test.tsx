import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";
import { invoiceDraftKey } from "@/lib/invoice-draft-storage";
import { LONG_TOAST_MS, codedToastCopy } from "@/lib/generic-toast-copy";

/**
 * W-2585: the delivery question, the invoice-led switch's dead ends, invoice words, and coded refusals on
 * /invoices/new.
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
let mockMethods: string[] = ["ROUTE", "SHIP"];
jest.mock("@/lib/fulfilment-caps", () => ({
  ...jest.requireActual("@/lib/fulfilment-caps"),
  useFulfilmentCaps: () => ({ methods: mockMethods }),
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
const mockCreateInvoice = jest.fn();
const mockSavePreviewDraft = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({
    mutate: mockCreateInvoice,
    mutateAsync: mockSavePreviewDraft,
    isPending: false,
  }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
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
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
let mockSettings: () => Promise<unknown>;
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => {
      if (url === "/settings") return mockSettings();
      if (url.startsWith("/products/barcode/"))
        return Promise.resolve({ data: { id: "prod-1", name: "Widget", pricePerUnit: "9.99" } });
      return Promise.resolve({ data: {} });
    },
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
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

const settings = (data: Record<string, unknown>) => () => Promise.resolve({ data });
const INVOICE_FIRST = { invoiceLed: true, invoiceStartMode: "sale" };
const KEY = invoiceDraftKey("acme", "user-1")!;
function seed(over: Record<string, unknown> = {}) {
  window.localStorage.setItem(
    KEY,
    JSON.stringify({
      v: 1,
      savedAt: Date.now(),
      total: 30,
      data: {
        basis: "standalone",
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
            productId: "p-1",
            description: "Widget",
            qty: 3,
            unitPrice: 10,
            discount: 2,
            taxable: false,
          },
        ],
        ...over,
      },
    }),
  );
}
const seedProductLine = () => ({
  productId: "p-1",
  description: "Widget",
  qty: 3,
  unitPrice: 10,
  discount: 0,
  taxable: false,
});
const FEE_LINE = { description: "Late fee", qty: 1, unitPrice: 10, discount: 0, taxable: false };

const heading = (name: string) => screen.queryByRole("heading", { name });
const deliveryQuestion = () => screen.queryByText("Going out today?");
const scanBox = () => screen.queryByPlaceholderText(/scan barcode/i);
const productBox = () => screen.queryByPlaceholderText("Description / product…");
const openFeeForm = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole("button", { name: /^fee or correction \(/i }));
};
const pickCustomer = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
};
const addWidget = async () => {
  await act(async () => capturedOnScan!("012345678905"));
  await screen.findByDisplayValue("Widget");
};
/** A settings answer the test releases itself. */
function lateSettings() {
  let release!: (data: Record<string, unknown>) => void;
  const answer = new Promise((r) => (release = (data) => r({ data })));
  mockSettings = () => answer;
  return async (data: Record<string, unknown>) => {
    await act(async () => {
      release(data);
      await answer;
    });
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  mockMethods = ["ROUTE", "SHIP"];
  mockSettings = settings({});
});

describe("the delivery question", () => {
  it("is hidden for an invoice-first, pickup-only business, and the sale posts as delivered today", async () => {
    mockSettings = settings(INVOICE_FIRST);
    mockMethods = ["PICKUP"];
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await screen.findByRole("heading", { name: "New invoice" });
    await waitFor(() => expect(deliveryQuestion()).toBeNull());
    await pickCustomer(user);
    await addWidget();
    await user.click(screen.getByRole("button", { name: "Issue invoice" }));
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
    expect(mockCreateSale.mock.calls[0][0]).toMatchObject({
      deliveredNow: true,
      deliveredOn: "2026-10-26",
    });
  });

  it.each([
    ["the invoice-led switch is off", { invoiceStartMode: "sale" }, ["PICKUP"]],
    ["invoices do not start on the sale", { invoiceLed: true }, ["PICKUP"]],
    ["the business also delivers", INVOICE_FIRST, ["PICKUP", "ROUTE"]],
    ["fulfilment is unset", INVOICE_FIRST, ["ROUTE", "SHIP"]],
  ])("stays when %s", async (_why, data, methods) => {
    mockSettings = settings(data);
    mockMethods = methods;
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await new Promise((r) => setTimeout(r, 30));
    const card = screen.queryByRole("button", { name: /^new invoice/i });
    if (card) await user.click(card);
    expect(await screen.findByRole("heading", { name: "New invoice" })).toBeInTheDocument();
    expect(deliveryQuestion()).toBeInTheDocument();
  });

  it("stays when the settings read fails", async () => {
    mockSettings = () => Promise.reject(new Error("offline"));
    mockMethods = ["PICKUP"];
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
    expect(deliveryQuestion()).toBeInTheDocument();
  });

  it("stays for a restored draft with its own date, and says invoice, not order", async () => {
    mockSettings = settings(INVOICE_FIRST);
    mockMethods = ["PICKUP"];
    seed({ basis: "newSale", deliveredOn: "2026-10-20" });
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await screen.findByRole("heading", { name: "New invoice" }); // sale start: the form, not the chooser
    await user.click(await screen.findByRole("button", { name: "Restore" }));
    expect(
      await screen.findByText(/^Delivered on .*: the invoice is issued now\.$/),
    ).toBeInTheDocument();
    expect(deliveryQuestion()).toBeInTheDocument();
    expect(screen.queryByText(/the order is/i)).toBeNull();
  });
});

describe("the invoice-led switch on the fee form", () => {
  it("hides product search and scan; the line description is a labelled text box", async () => {
    mockSettings = settings({ invoiceLed: true });
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await openFeeForm(user);
    await waitFor(() => expect(scanBox()).toBeNull());
    expect(productBox()).toBeNull();
    const box = screen.getByRole("textbox", { name: "Description" });
    await user.type(box, "Late fee");
    expect(box).toHaveValue("Late fee");
  });

  it("switch off keeps the product search and scan", async () => {
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await openFeeForm(user);
    expect(scanBox()).toBeInTheDocument();
    expect(productBox()).toBeInTheDocument();
  });

  it("a restored draft with a product opens on the sale form", async () => {
    mockSettings = settings({ invoiceLed: true });
    seed();
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: "Restore" }));
    expect(await screen.findByRole("heading", { name: "New invoice" })).toBeInTheDocument();
    expect(heading("Fee or correction")).toBeNull();
    expect(screen.getByDisplayValue("Widget")).toBeInTheDocument();
  });

  it("a restored draft with a product moves when the settings answer arrives afterwards", async () => {
    const release = lateSettings();
    seed({ lines: [seedProductLine(), FEE_LINE] });
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: "Restore" }));
    expect(await screen.findByRole("heading", { name: "Fee or correction" })).toBeInTheDocument();
    await release({ invoiceLed: true });
    expect(await screen.findByRole("heading", { name: "New invoice" })).toBeInTheDocument();
    expect(screen.getByDisplayValue("Late fee")).toBeInTheDocument(); // the typed line is kept
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledWith({
      title:
        "Products go on an invoice, so we moved your lines to New invoice. Line discounts, deposit changes and tax choices didn't carry over. Check the total.",
      variant: "info",
      duration: LONG_TOAST_MS,
    });
  });

  it("a fee saved by Preview is named when the form moves to New invoice", async () => {
    mockSavePreviewDraft.mockResolvedValue({ id: "inv-9" });
    seed({ lines: [FEE_LINE] });
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: "Restore" }));
    await user.click((await screen.findAllByRole("button", { name: /preview/i }))[0]);
    await waitFor(() => expect(mockSavePreviewDraft).toHaveBeenCalledTimes(1));
    await user.click(await screen.findByRole("button", { name: "Change" }));
    mockToast.mockClear();
    await user.click(screen.getByRole("button", { name: /^new invoice/i }));
    expect(mockToast).toHaveBeenCalledWith({
      title: "Your fee is still saved as a draft invoice.",
      variant: "info",
      duration: LONG_TOAST_MS,
    });
  });

  it("a restored fee-only draft stays on the fee form", async () => {
    mockSettings = settings({ invoiceLed: true });
    seed({ lines: [FEE_LINE] });
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: "Restore" }));
    expect(await screen.findByRole("heading", { name: "Fee or correction" })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Description" })).toHaveValue("Late fee"),
    );
    expect(heading("New invoice")).toBeNull();
  });

  it("product lines cannot be carried from the sale form onto the fee form", async () => {
    mockSettings = settings({ invoiceLed: true });
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
    await addWidget();
    await user.click(screen.getByRole("button", { name: "Change" }));
    await openFeeForm(user);
    expect(await screen.findByRole("heading", { name: "New invoice" })).toBeInTheDocument();
    expect(screen.getByDisplayValue("Widget")).toBeInTheDocument();
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "info" }));
  });
});

describe("while the settings answer is not known", () => {
  const cards = () => screen.queryAllByRole("button", { name: /^(new invoice|bill an order)/i });

  it("no start is shown, so a sale business never sees the chooser swap away", async () => {
    const release = lateSettings();
    renderWithProviders(<NewInvoicePage />);
    expect(cards()).toHaveLength(0);
    await release({ invoiceStartMode: "sale" });
    expect(await screen.findByRole("heading", { name: "New invoice" })).toBeInTheDocument();
  });

  it("a failed read ends on both cards and the product search", async () => {
    mockSettings = () => Promise.reject(new Error("offline"));
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await waitFor(() => expect(cards()).toHaveLength(2));
    await openFeeForm(user);
    expect(scanBox()).toBeInTheDocument();
    expect(productBox()).toBeInTheDocument();
  });
});

describe("invoice words", () => {
  it.each([
    [INVOICE_FIRST, "Fee or correction"],
    [{ invoiceStartMode: "sale" }, "Bill an order / Fee or correction"],
  ])("the sale-start back link for %j reads %s", async (data, label) => {
    mockSettings = settings(data);
    renderWithProviders(<NewInvoicePage />);
    expect(await screen.findByRole("button", { name: label })).toBeInTheDocument();
  });

  it("an invoice-first business's fee form has no order words", async () => {
    mockSettings = settings(INVOICE_FIRST);
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: "Fee or correction" }));
    await openFeeForm(user);
    expect(heading("Fee or correction")).toBeInTheDocument();
    expect(screen.getByText(/only for one-off charges/i).textContent).not.toMatch(/order/i);
  });

  it("an issued sale toasts Invoice issued", async () => {
    mockCreateSale.mockImplementation((_dto, o) => o.onSuccess({ id: "inv-1" }));
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
    await pickCustomer(user);
    await addWidget();
    await user.click(screen.getByRole("button", { name: "Issue invoice" }));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Invoice issued" })),
    );
  });
});

describe("a coded refusal shows its own sentence", () => {
  const coded = { response: { status: 400, data: { code: "INSUFFICIENT_STOCK" } } };
  const uncoded = { response: { status: 400, data: {} } };

  async function saveFee(err: unknown) {
    mockCreateInvoice.mockImplementation((_dto, o) => o.onError(err));
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await openFeeForm(user);
    await pickCustomer(user);
    await user.type(productBox()!, "Late fee");
    await user.click(screen.getByRole("button", { name: "Save as draft" }));
  }
  async function sell(err: unknown) {
    mockCreateSale.mockImplementation((_dto, o) => o.onError(err));
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
    await pickCustomer(user);
    await addWidget();
    await user.click(screen.getByRole("button", { name: "Issue invoice" }));
  }
  const shows = (description: string) =>
    waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ description, variant: "error" }),
      ),
    );

  it("on the fee form save", async () => {
    await saveFee(coded);
    await shows(codedToastCopy(coded)!);
  });
  it("on the sale", async () => {
    await sell(coded);
    await shows(codedToastCopy(coded)!);
  });
  it.each([
    ["fee form save", saveFee],
    ["sale", sell],
  ])("W-3624: a 403 on the %s says the account can't, not to check the inputs", async (_w, run) => {
    await run({ response: { status: 403, data: { message: "raw server text" } } });
    await shows("Your account can't do this. Ask whoever manages your account for access.");
  });
  it.each([
    ["fee form save", saveFee],
    ["sale", sell],
  ])("an uncoded error on the %s keeps today's text", async (_where, run) => {
    await run(uncoded);
    await shows("Please check your inputs and try again.");
  });
});
