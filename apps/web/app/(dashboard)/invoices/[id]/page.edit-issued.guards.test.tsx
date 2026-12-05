import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, renderWithProviders } from "@/test-utils/render";
import InvoiceDetailPage from "./page";

/** IF-2.13: the issued-invoice Edit door, history row and re-send prompt. */

let mockInvoice: Record<string, unknown>;
let mockRole = "TENANT_ADMIN";
let mockSearch = "";
const mockSend = jest.fn();
let mockRevisions: unknown[] = [];
const mockPush = jest.fn();

jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({
    isAuthenticated: true,
    isLoading: false,
    user: { id: "u1", role: mockRole, firstName: "Ada", lastName: "Op", email: "a@example.com" },
    logout: jest.fn(),
  }),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(mockSearch),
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
    useSendInvoiceEmail: () => ({ isPending: false, mutate: mockSend }),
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

const base = {
  id: "inv-1",
  invoiceNumber: "INV-x",
  status: "PAID",
  total: "100.00",
  paidAmount: "100.00",
  balanceDue: "0.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-09-15T00:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods", email: "ap@acme.test" },
  items: [],
  payments: [],
  issuedEditOn: true,
  editAction: "EDIT",
  editBlocked: null,
};

describe("IF-2.13 guards: the detail screen as today", () => {
  beforeEach(() => {
    mockInvoice = base;
    mockSearch = "";
    mockRole = "TENANT_ADMIN";
  });

  it("switch off: the screen as today", () => {
    mockInvoice = { ...base, status: "SENT", issuedEditOn: false, revisionCount: 2 };
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.queryByRole("link", { name: /^edit/i })).toBeNull();
    expect(screen.queryByText(/Revision history/)).toBeNull();
  });

  it("DRAFT unchanged: Edit shows on a draft", () => {
    mockInvoice = { ...base, status: "DRAFT", editAction: "EDIT", issuedEditOn: false };
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByRole("link", { name: /^edit$/i })).toHaveAttribute(
      "href",
      "/invoices/inv-1/edit",
    );
  });
});
