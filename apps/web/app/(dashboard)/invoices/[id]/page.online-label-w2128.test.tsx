import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * W-2128: a payment the gateway settled reads "Paid online by card" where the method read "Credit card";
 * a staff-recorded card payment (paidOnline false) keeps "Credit card". Harness as page.customer-role.test.tsx.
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

const payment = (id: string, method: string, paidOnline: boolean) => ({
  id,
  amount: 35,
  method,
  status: "PAID",
  paidOnline,
  paymentNumber: `PAY-${id}`,
  createdAt: "2026-09-02T00:00:00.000Z",
  paidAt: "2026-09-02T00:00:00.000Z",
});

afterEach(() => seedSession(null));

describe("W-2128 invoice payment rows word the source", () => {
  it("a settled card payment row shows 'Paid online by card'; a recorded card row keeps 'Credit card'", () => {
    seedSession("OPERATOR");
    mockInvoice = {
      id: "inv-1",
      invoiceNumber: "INV-0014",
      status: "PARTIAL",
      total: "70.00",
      paidAmount: "70.00",
      balanceDue: "0.00",
      issueDate: "2026-09-01T00:00:00.000Z",
      dueDate: "2026-10-01",
      customer: { id: "c1", businessName: "Acme Foods" },
      items: [],
      payments: [payment("a", "CREDIT_CARD", true), payment("b", "CREDIT_CARD", false)],
    };
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getAllByText("Paid online by card")).toHaveLength(1);
    expect(screen.getAllByText("Credit card")).toHaveLength(1);
  });
});
