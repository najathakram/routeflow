import { invoiceItem } from "@/test-utils/buyer-invoice-fixtures";
import * as React from "react";
import { renderWithProviders, screen, fireEvent } from "@/test-utils/render";
import type { BuyerInvoiceDetail } from "@/lib/api/buyer";
import Page from "./page";

/** UX guide B3: the pay button names the amount, not a promise about which invoice it settles. */
function makeInvoice(overrides: Record<string, unknown> = {}): BuyerInvoiceDetail {
  return {
    id: "inv-1",
    invoiceNumber: "INV-0001",
    status: "SENT",
    subtotal: 60,
    balanceDue: 60,
    taxAmount: 0,
    discount: 0,
    shippingFee: 0,
    total: 60,
    dueDate: "2026-11-06",
    sentAt: null,
    viewedAt: null,
    paidAt: null,
    issueDate: "2026-10-07",
    pdfUrl: null,
    notes: null,
    terms: "Net 30",
    paymentTermsLabel: "Net 30",
    orderId: null,
    items: [
      invoiceItem({
        id: "item-1",
        description: "Mango Juice",
        productId: "p1",
        qty: 6,
        unitPrice: 10,
        discount: 0,
        subtotal: 60,
        priceType: "STANDARD",
        notes: null,
      }),
    ],
    payments: [],
    customer: { id: "cust-1", businessName: "Acme Foods" },
    ...overrides,
  } as unknown as BuyerInvoiceDetail;
}

const mockUseBuyerInvoice = jest.fn((..._args: unknown[]) => ({
  data: makeInvoice(),
  isLoading: false,
  isError: false,
}));

const push = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ seller: "acme", id: "inv-1" }),
  useRouter: () => ({ push }),
}));
jest.mock("@/lib/buyer-auth-context", () => ({
  ...jest.requireActual("@/lib/buyer-auth-context"),
  useBuyerAuth: () => ({ activeSeller: { id: "seller-1", slug: "acme" }, isLoading: false }),
}));
jest.mock("@/lib/api/buyer", () => ({
  ...jest.requireActual("@/lib/api/buyer"),
  useBuyerInvoice: (...args: unknown[]) => mockUseBuyerInvoice(...args),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn(), dismiss: jest.fn() }),
}));

describe("buyer invoice detail — pay button label (UX guide B3)", () => {
  beforeEach(() => push.mockClear());

  it("reads Pay <balance>, never Pay this invoice", () => {
    mockUseBuyerInvoice.mockReturnValue({ data: makeInvoice(), isLoading: false, isError: false });
    renderWithProviders(<Page />);
    expect(screen.getByRole("button", { name: "Pay $60.00" })).toBeInTheDocument();
    expect(screen.queryByText("Pay this invoice")).toBeNull();
  });

  it("keeps the label on one line beside the badge and PDF at 390", () => {
    mockUseBuyerInvoice.mockReturnValue({ data: makeInvoice(), isLoading: false, isError: false });
    renderWithProviders(<Page />);
    expect(screen.getByRole("button", { name: "Pay $60.00" })).toHaveClass("whitespace-nowrap");
  });

  it("guard: it still seeds the payments page with amount=60.00", () => {
    mockUseBuyerInvoice.mockReturnValue({ data: makeInvoice(), isLoading: false, isError: false });
    renderWithProviders(<Page />);
    fireEvent.click(screen.getByRole("button", { name: /^Pay / }));
    expect(push).toHaveBeenCalledWith(expect.stringContaining("amount=60.00"));
  });
});

describe("buyer invoice detail: a payment's date is the business's day (W-3064)", () => {
  const paidAt = "2026-12-15T12:00:00.000Z";
  const show = (day?: string) => {
    const payment = { id: "p1", amount: 10, method: "CASH", status: "PAID", paidAt, day };
    mockUseBuyerInvoice.mockReturnValue({
      data: makeInvoice({ payments: [payment] }),
      isLoading: false,
      isError: false,
    });
    renderWithProviders(<Page />);
  };

  it("prints the sent day, not the moment read on this computer", () => {
    show("2026-11-30");
    expect(screen.getByText("30 Nov 2026")).toBeInTheDocument();
  });

  it("with no day (an older API) formats the moment as before", () => {
    show();
    expect(screen.getByText("15 Dec 2026")).toBeInTheDocument();
  });
});
