import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * W-2079: a draft has no Record payment button, so its empty Payment History must not tell staff to record a
 * payment. It says to issue the invoice first. A sent invoice keeps the old line and its button.
 */
let mockInvoice: Record<string, unknown>;

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api/invoices", () => {
  const actual = jest.requireActual("@/lib/api/invoices");
  const idle = () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isPending: false,
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
  });
  const hooks: Record<string, unknown> = {};
  for (const key of Object.keys(actual)) {
    if (/^use[A-Z]/.test(key)) hooks[key] = idle;
  }
  return {
    ...actual,
    ...hooks,
    useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  };
});
jest.mock("@/lib/api/counter-sale", () => ({
  ...jest.requireActual("@/lib/api/counter-sale"),
  useCounterSaleGate: () => ({ capability: undefined, loading: false }),
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useUnapplyCreditNote: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomerAdvancePayments: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/use-duplicate-invoice-action", () => ({
  useDuplicateInvoiceAction: () => ({ duplicate: jest.fn() }),
}));

const invoice = (status: string) => ({
  id: "inv-1",
  invoiceNumber: "INV-0015",
  status,
  total: "35.00",
  subtotal: "35.00",
  paidAmount: "0.00",
  balanceDue: "35.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods" },
  items: [],
  payments: [],
});

beforeEach(() => seedSession("OPERATOR"));
afterEach(() => seedSession(null));

describe("invoice page: Payment History on a draft (W-2079)", () => {
  it("a draft has no Record payment button and says to send it first", () => {
    mockInvoice = invoice("DRAFT");
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.queryByRole("button", { name: "Record payment" })).toBeNull();
    expect(screen.getByText(/Issue the invoice first/)).toBeInTheDocument();
    expect(screen.queryByText(/Record a payment to apply it/)).toBeNull();
  });

  it("a sent invoice keeps its Record payment button and the old line", () => {
    mockInvoice = invoice("SENT");
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getAllByRole("button", { name: "Record payment" }).length).toBeGreaterThan(0);
    expect(screen.getByText(/Record a payment to apply it/)).toBeInTheDocument();
    expect(screen.queryByText(/Issue the invoice first/)).toBeNull();
  });
});
