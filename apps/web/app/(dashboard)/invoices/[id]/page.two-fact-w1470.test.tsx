import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * W-1470 PR2 (two-fact detail). Original header of the harness this was copied from:
 * W-1470 PR-2, S-9 / AC10: staff read the invoice detail's ribbon and header badge from the ONE shared tone table, so the
 * detail says what the list says (Issued is blue, Partial amber, Void grey). The word is the stored status: the detail page
 * read the stored word before W-1470 PR2; this file pins the two-fact reading. Harness as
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
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-10-04",
}));
jest.mock("@/lib/use-duplicate-invoice-action", () => ({
  useDuplicateInvoiceAction: () => ({ duplicate: jest.fn() }),
}));

const invoice = (over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-0014",
  status: "SENT",
  total: "35.00",
  paidAmount: "0.00",
  balanceDue: "35.00",
  isOverdue: true,
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-10-01",
  customer: { id: "c1", businessName: "Acme Foods" },
  items: [],
  payments: [],
  ...over,
});

afterEach(() => seedSession(null));

describe("W-1470 PR2: the invoice detail reads the two-fact view", () => {
  it("a Sent invoice the server calls overdue: banner, due date, ribbon and badge say both facts", () => {
    seedSession("OPERATOR");
    mockInvoice = invoice();
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByTestId("invoice-status-badge")).toHaveTextContent(
      "Issued · Overdue by 3 days",
    );
    const banner = screen.getByTestId("whats-next-banner");
    expect(banner).toHaveAttribute("data-state", "overdue");
    expect(banner).toHaveTextContent(/overdue by 3 days/i);
    expect(screen.getByTestId("invoice-due-date").className).toMatch(/text-danger/);
    const ribbon = screen.getByTestId("invoice-status-ribbon");
    expect(ribbon).toHaveTextContent("Issued");
    expect(ribbon).toHaveTextContent("Overdue");
    expect(ribbon).toHaveAttribute("role", "img");
    expect(ribbon).toHaveAttribute("aria-label", "Issued, overdue by 3 days");
  });

  it("a stored OVERDUE the server no longer calls overdue is not red and not an overdue banner", () => {
    seedSession("OPERATOR");
    mockInvoice = invoice({ status: "OVERDUE", isOverdue: false, dueDate: "2026-10-09" });
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByTestId("whats-next-banner")).toHaveAttribute("data-state", "sent");
    expect(screen.getByTestId("invoice-due-date").className).not.toMatch(/text-danger/);
    expect(screen.getByTestId("invoice-status-ribbon")).not.toHaveTextContent(/overdue/i);
  });

  it("a part-paid overdue invoice reads Partial and overdue together", () => {
    seedSession("OPERATOR");
    mockInvoice = invoice({ status: "PARTIAL", balanceDue: "10.00" });
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByTestId("invoice-status-badge")).toHaveTextContent(
      "Partial · Overdue by 3 days",
    );
    expect(screen.getByTestId("whats-next-banner")).toHaveAttribute("data-state", "overdue");
  });

  it.each(["SENT", "OVERDUE"])(
    "W-2890: overpaid past its due day, stored %s: reads Sent, no banner, actions stay",
    (status) => {
      seedSession("OPERATOR");
      mockInvoice = invoice({ status, paidAmount: "50.00", balanceDue: "0.00", isOverdue: false });
      renderWithProviders(<InvoiceDetailPage />);
      expect(screen.getByTestId("invoice-status-badge")).toHaveTextContent(/^Issued$/);
      expect(screen.getByTestId("whats-next-banner")).toBeEmptyDOMElement();
      expect(screen.getAllByRole("button", { name: /record payment/i }).length).toBeGreaterThan(0);
    },
  );

  it("the badge has an aria-label with both facts", () => {
    seedSession("OPERATOR");
    mockInvoice = invoice();
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByTestId("invoice-status-badge")).toHaveAttribute(
      "aria-label",
      "Issued, overdue by 3 days",
    );
  });
});

describe("W-1470 PR2: no view from the server falls back to the stored status word", () => {
  const noFacts = { balanceDue: undefined, isOverdue: undefined };

  it("stored OVERDUE: overdue banner, red due date, ribbon says Overdue", () => {
    seedSession("OPERATOR");
    mockInvoice = invoice({ ...noFacts, status: "OVERDUE" });
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByTestId("whats-next-banner")).toHaveAttribute("data-state", "overdue");
    expect(screen.getByTestId("invoice-due-date").className).toMatch(/text-danger/);
    expect(screen.getByTestId("invoice-status-ribbon")).toHaveTextContent("Overdue");
    expect(screen.getByTestId("invoice-status-ribbon")).toHaveAttribute("role", "img");
  });

  it("stored SENT past its due date stays Sent: no red, sent banner", () => {
    seedSession("OPERATOR");
    mockInvoice = invoice({ ...noFacts, status: "SENT" });
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByTestId("whats-next-banner")).toHaveAttribute("data-state", "sent");
    expect(screen.getByTestId("invoice-due-date").className).not.toMatch(/text-danger/);
    expect(screen.getByTestId("invoice-status-badge")).toHaveTextContent(/^Issued$/);
  });
});

describe("W-1470 PR2: the banner's rendered words follow the facts", () => {
  const banner = () => screen.getByTestId("whats-next-banner");

  it("c1: a stored PARTIAL that owes the whole total reads the Sent banner, not Partial", () => {
    seedSession("OPERATOR");
    mockInvoice = invoice({ status: "PARTIAL", isOverdue: false, dueDate: "2026-10-09" });
    renderWithProviders(<InvoiceDetailPage />);
    expect(banner()).toHaveTextContent("Record payment as soon as you receive it.");
    expect(banner()).not.toHaveTextContent("Partial payment received");
  });

  it("a stored SENT with part paid reads the Partial banner", () => {
    seedSession("OPERATOR");
    mockInvoice = invoice({ status: "SENT", isOverdue: false, balanceDue: "10.00" });
    renderWithProviders(<InvoiceDetailPage />);
    expect(banner()).toHaveTextContent("Partial payment received.");
  });

  it("a late Partial keeps the words Partial payment received and says overdue by 3 days", () => {
    seedSession("OPERATOR");
    mockInvoice = invoice({ status: "PARTIAL", balanceDue: "10.00" });
    renderWithProviders(<InvoiceDetailPage />);
    expect(banner()).toHaveTextContent("Partial payment received");
    expect(banner()).toHaveTextContent("overdue by 3 days");
  });

  it("a late Sent invoice reads the overdue words", () => {
    seedSession("OPERATOR");
    mockInvoice = invoice();
    renderWithProviders(<InvoiceDetailPage />);
    expect(banner()).toHaveTextContent("This invoice is overdue by 3 days.");
  });
});

describe("W-1470 PR2: a CUSTOMER keeps master's look (ruling 7210882888)", () => {
  it("stored SENT past due, server says overdue: due line and date are not red, no staff banner", () => {
    seedSession("CUSTOMER");
    mockInvoice = invoice({ status: "SENT", isOverdue: true });
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByTestId("invoice-due-date").className).not.toMatch(/text-danger/);
    expect(screen.queryByTestId("whats-next-banner")).toBeNull();
    expect(screen.getByTestId("customer-due-line")).toHaveTextContent(/Overdue · balance/);
  });

  it("stored OVERDUE the server no longer calls overdue: date and line still follow the stored word", () => {
    seedSession("CUSTOMER");
    mockInvoice = invoice({ status: "OVERDUE", isOverdue: false, dueDate: "2026-10-09" });
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByTestId("invoice-due-date").className).toMatch(/text-danger/);
    expect(screen.getByTestId("customer-due-line")).toHaveTextContent(/^Overdue/);
  });
});
