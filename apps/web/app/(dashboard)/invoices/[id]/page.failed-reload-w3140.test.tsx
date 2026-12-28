import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * W-3140: a reload that fails after a save keeps the loaded invoice, and the form open on it (a refund may be under way).
 * "Invoice not found" is for no invoice at all. Harness as page.moved-to-credit-w2591.test.tsx.
 */
let mockInvoice: Record<string, unknown> | undefined;
let mockFailed = false;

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
    useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: mockFailed }),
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

beforeEach(() => {
  seedSession("OPERATOR");
  mockFailed = false;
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
    payments: [],
  };
});
afterEach(() => seedSession(null));

it("a failed reload keeps the page: the same menu stays mounted, with whatever it has open", () => {
  const { rerender } = renderWithProviders(<InvoiceDetailPage />);
  const menu = screen.getByRole("button", { name: "More actions" });
  mockFailed = true;
  rerender(<InvoiceDetailPage />);
  expect(screen.queryByText("Invoice not found.")).toBeNull();
  expect(screen.getByRole("button", { name: "More actions" })).toBe(menu);
  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
});

it("no invoice at all: the not found page", () => {
  mockInvoice = undefined;
  mockFailed = true;
  renderWithProviders(<InvoiceDetailPage />);
  expect(screen.getByText("Invoice not found.")).toBeInTheDocument();
});
