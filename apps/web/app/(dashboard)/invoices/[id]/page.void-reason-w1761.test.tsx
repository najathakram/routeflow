import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, renderWithProviders } from "@/test-utils/render";

/** W-1761: a disabled More-menu action says why, and "covers only part of its order" shows only when it is true. */

import InvoiceDetailPage from "./page";

let mockInvoice: Record<string, unknown>;
let mockRole = "TENANT_ADMIN";
let mockSearch = "";
const mockSend = jest.fn();
let mockRevisions: unknown[] = [];
let mockDenied: string[] = [];
const mockReplace = jest.fn();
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
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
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

jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceRevisions: (_id: string, enabled: boolean) => ({
    data: enabled ? mockRevisions : undefined,
  }),
}));
// IF-8b: the CC list read answers at once with no list, so the send is not held for it (R-1766)
jest.mock("@/lib/api/invoice-cc", () => ({
  ...jest.requireActual("@/lib/api/invoice-cc"),
  useInvoiceCc: () => ({
    data: { recipients: [], automaticSends: false },
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  }),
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

const paid = {
  id: "inv-1",
  invoiceNumber: "INV-x",
  status: "PAID",
  total: "22.50",
  paidAmount: "22.50",
  balanceDue: "0.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-09-15T00:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods", email: "ap@acme.test" },
  items: [],
  payments: [],
  orderId: "o9",
  order: { status: "DELIVERED", orderNumber: "1001", total: "22.50" },
  issuedEditOn: true,
  editAction: null,
  editBlocked: { reason: "PART_OF_ORDER", orderId: "o9", orderNumber: "1001" },
};

const openMore = async () => userEvent.setup().click(screen.getByTitle("More actions"));

describe("InvoiceDetailPage: More menu reasons (W-1761)", () => {
  beforeEach(() => {
    mockInvoice = paid;
    mockSearch = "";
    mockRole = "TENANT_ADMIN";
    mockRevisions = [];
    mockDenied = [];
  });

  it("a paid invoice that covers its whole order never says it covers only part", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    await openMore();
    expect(screen.queryByText(/covers only part of its order/i)).toBeNull();
    expect(screen.getByRole("button", { name: /edit invoice/i })).toBeDisabled();
    expect(screen.getByText(/already has a payment/i)).toBeInTheDocument();
  });

  it("the disabled Void shows its reason and the working path", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    await openMore();
    expect(screen.getByRole("button", { name: /void invoice/i })).toBeDisabled();
    expect(screen.getByText(/A paid invoice can't be voided\. Give credit/)).toBeInTheDocument();
  });

  it("a paid invoice that covers only part still says so, and names a path that works", async () => {
    mockInvoice = { ...paid, order: { status: "DELIVERED", orderNumber: "1001", total: "40.00" } };
    renderWithProviders(<InvoiceDetailPage />);
    await openMore();
    const hint = screen.getByText(/covers only part of its order/i);
    expect(hint.textContent).not.toMatch(/void it/i);
    expect(hint.textContent).toMatch(/credit/i);
  });

  it("an unpaid part-covered invoice keeps the void-or-credit advice", async () => {
    mockInvoice = {
      ...paid,
      status: "SENT",
      paidAmount: "0.00",
      balanceDue: "22.50",
      order: { status: "DELIVERED", orderNumber: "1001", total: "40.00" },
    };
    renderWithProviders(<InvoiceDetailPage />);
    await openMore();
    expect(screen.getByText(/Void it and make a new one/i)).toBeInTheDocument();
  });
});
