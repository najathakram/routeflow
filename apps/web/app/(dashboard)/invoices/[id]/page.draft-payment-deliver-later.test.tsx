import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/** A deliver-later draft has no Send: its empty Payment History names the step its own button shows. */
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

const laterDraft = (issueSaleOffered: boolean) => ({
  ...invoice("DRAFT"),
  deliverLater: true,
  issueSaleOffered,
});

describe("invoice page: Payment History on a deliver-later draft", () => {
  it("names Mark delivered beside its button", () => {
    mockInvoice = laterDraft(true);
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByRole("button", { name: "Mark delivered" })).toBeInTheDocument();
    expect(
      screen.getByText(
        "A draft cannot take a payment yet. Mark it delivered first, then record the payment here.",
      ),
    ).toBeInTheDocument();
  });

  it("names no step when the button is not offered to this person", () => {
    mockInvoice = laterDraft(false);
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.queryByRole("button", { name: "Mark delivered" })).toBeNull();
    expect(screen.getByText("A draft cannot take a payment yet.")).toBeInTheDocument();
  });

  it("every other draft keeps Issue the invoice first", () => {
    mockInvoice = invoice("DRAFT");
    renderWithProviders(<InvoiceDetailPage />);
    expect(
      screen.getByText(
        "A draft cannot take a payment yet. Issue the invoice first, then record the payment here.",
      ),
    ).toBeInTheDocument();
  });
});
