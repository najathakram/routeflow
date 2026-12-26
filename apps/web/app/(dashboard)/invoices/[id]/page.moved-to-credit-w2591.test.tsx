import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * W-2591: a payment an edit moved whole to credit stays on the invoice at $0.00 and says "Moved to credit"; a row that
 * still holds money does not, and a voided 0.00 row keeps its own words. Harness as page.online-label-w2128.test.tsx.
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

const payment = (id: string, amount: string, status = "PAID") => ({
  id,
  amount,
  method: "CASH",
  status,
  paidOnline: false,
  paymentNumber: `PAY-${id}`,
  createdAt: "2026-12-02T00:00:00.000Z",
  paidAt: "2026-12-02T00:00:00.000Z",
});

afterEach(() => seedSession(null));

it("W-2591: only the live 0.00 row reads 'Moved to credit'", () => {
  seedSession("OPERATOR");
  mockInvoice = {
    id: "inv-1",
    invoiceNumber: "INV-0014",
    status: "PAID",
    total: "30.00",
    paidAmount: "30.00",
    balanceDue: "0.00",
    issueDate: "2026-12-01T00:00:00.000Z",
    dueDate: "2027-01-01",
    customer: { id: "c1", businessName: "Acme Foods" },
    items: [],
    payments: [payment("a", "0.00"), payment("b", "30.00"), payment("c", "0.00", "VOID")],
  };
  renderWithProviders(<InvoiceDetailPage />);
  const words = screen.getAllByText("Moved to credit");
  expect(words).toHaveLength(1);
  expect(words[0].closest("li")).toHaveTextContent("$0.00");
});
