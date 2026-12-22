import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, renderWithProviders } from "@/test-utils/render";
import InvoiceDetailPage from "./page";

/**
 * C-2 / B-5a: the API refuses to issue a plain invoice over the customer's credit limit (409 CREDIT_LIMIT_EXCEEDED).
 * Send (email) and Mark as Sent open the same credit dialog the order screens use, with the server's figures, instead
 * of a "Failed" toast. Wrong value on master: a toast, no dialog.
 */

const REFUSAL = {
  message: "Request failed with status code 409",
  response: {
    status: 409,
    data: { code: "CREDIT_LIMIT_EXCEEDED", limit: 1000, exposure: 1100, message: "x" },
  },
};

let mockInvoice: Record<string, unknown>;
let mockRole = "TENANT_ADMIN";
const mockPush = jest.fn();
const mockToast = jest.fn();

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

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
    useSendInvoiceEmail: () => ({
      isPending: false,
      mutate: (_v: unknown, opts: { onError?: (e: unknown) => void }) => opts.onError?.(REFUSAL),
    }),
    useSendInvoice: () => ({
      isPending: false,
      mutate: (_v: unknown, opts: { onError?: (e: unknown) => void }) => opts.onError?.(REFUSAL),
    }),
  };
});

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

const draft = {
  id: "inv-1",
  invoiceNumber: "INV-0014",
  status: "DRAFT",
  total: "200.00",
  paidAmount: "0",
  balanceDue: "200.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-09-15T00:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods", email: "ap@acme.test" },
  items: [],
  payments: [],
};

async function expectCreditDialog() {
  expect(await screen.findByText("Credit limit exceeded")).toBeInTheDocument();
  expect(screen.getByText("$1,000.00")).toBeInTheDocument();
  expect(screen.getByText("$1,100.00")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /collect payment/i })).toBeInTheDocument();
  expect(screen.queryByText("Failed to send email")).not.toBeInTheDocument();
}

describe("InvoiceDetailPage: a send refused for credit (C-2)", () => {
  it("Send (email) refused: the credit dialog with the limit and the balance it would reach", async () => {
    mockInvoice = draft;
    renderWithProviders(<InvoiceDetailPage />);
    await userEvent.setup().click(screen.getByRole("button", { name: /^send$/i }));
    await expectCreditDialog();
  });

  it("Mark as Sent (no email on file) refused: the same dialog, not a Failed toast", async () => {
    mockInvoice = { ...draft, customer: { id: "c1", businessName: "Acme Foods", email: null } };
    renderWithProviders(<InvoiceDetailPage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^send$/i }));
    await user.click(await screen.findByRole("button", { name: /mark as sent/i }));
    await expectCreditDialog();
    expect(mockToast).not.toHaveBeenCalled();
  });
});
