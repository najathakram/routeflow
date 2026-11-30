import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { INVOICE_STATUS_RIBBON_CLASS } from "@/lib/invoice-status-display";
import InvoiceDetailPage from "./page";

/**
 * W-1470 PR-2, S-9 / AC10: staff read the invoice detail's ribbon and header badge from the ONE shared tone table, so the
 * detail says what the list says (Sent is blue, Partial amber, Void grey). The word is the stored status: the detail page
 * has no tenant day, so a past-due Sent invoice still reads "Sent" here (Q2, a follow-up row). Harness as
 * page.customer-role.test.tsx; a CUSTOMER keeps master's look (pinned there).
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

const invoice = (over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-0014",
  status: "OVERDUE",
  total: "35.00",
  paidAmount: "0.00",
  balanceDue: "35.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-10-01",
  customer: { id: "c1", businessName: "Acme Foods" },
  items: [],
  payments: [],
  ...over,
});

afterEach(() => seedSession(null));

describe("S-9 the staff ribbon and header badge read the shared tone", () => {
  it.each([
    ["SENT", "info", "Sent", /bg-info-bg/],
    ["VIEWED", "info", "Viewed", /bg-info-bg/],
    ["PARTIAL", "warning", "Partial", /bg-warning-bg/],
    ["PAID", "success", "Paid", /bg-success-bg/],
    ["OVERDUE", "danger", "Overdue", /bg-danger-bg/],
    ["VOID", "muted", "Void", /bg-sunken/],
    ["WRITTEN_OFF", "stone", "Written off", /bg-sunken/],
  ] as const)(
    "an OPERATOR's %s ribbon is the %s tone and the badge agrees",
    (status, tone, word, badge) => {
      seedSession("OPERATOR");
      mockInvoice = invoice({ status, dueDate: "2099-10-01" });
      renderWithProviders(<InvoiceDetailPage />);
      const ribbon = screen.getByTestId("invoice-status-ribbon");
      for (const cls of INVOICE_STATUS_RIBBON_CLASS[tone].split(" "))
        expect(ribbon.className).toContain(cls);
      expect(ribbon).toHaveTextContent(word);
      const header = screen.getByTestId("invoice-status-badge");
      expect(header.className).toMatch(badge);
      expect(header).toHaveTextContent(word);
    },
  );

  it("Sent is no longer teal and Void no longer red for staff (master's colours are gone)", () => {
    seedSession("TENANT_ADMIN");
    mockInvoice = invoice({ status: "SENT", dueDate: "2099-10-01" });
    const first = renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByTestId("invoice-status-ribbon").className).not.toMatch(/bg-teal-500/);
    expect(screen.getByTestId("invoice-status-badge").className).not.toMatch(/bg-warning-bg/);
    first.unmount();
    mockInvoice = invoice({ status: "VOID" });
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByTestId("invoice-status-ribbon").className).not.toMatch(/bg-red-500/);
  });

  it("a staff draft has no ribbon", () => {
    seedSession("OPERATOR");
    mockInvoice = invoice({ status: "DRAFT" });
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.queryByTestId("invoice-status-ribbon")).toBeNull();
  });
});
