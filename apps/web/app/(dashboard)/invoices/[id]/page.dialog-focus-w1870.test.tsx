import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, waitFor, renderWithProviders } from "@/test-utils/render";
import InvoiceDetailPage from "./page";

/**
 * W-1870 PR-8: the "No email on file" dialog is opened by a handler, not a Radix trigger, so on close (Escape,
 * Cancel, X) Radix had nothing to return focus to and it fell to <body>. Focus goes back to the button that opened it.
 */

let mockInvoice: Record<string, unknown>;

jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({
    isAuthenticated: true,
    isLoading: false,
    user: { id: "u1", role: "OPERATOR", firstName: "Ada", lastName: "Op", email: "a@example.com" },
    logout: jest.fn(),
  }),
}));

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

const noEmailDraft = {
  id: "inv-1",
  invoiceNumber: "INV-0014",
  status: "DRAFT",
  total: "35.00",
  paidAmount: "0",
  balanceDue: "35.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-09-15T00:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods", email: null },
  items: [],
  payments: [],
};

describe("InvoiceDetailPage: No email dialog returns focus to its opener (W-1870 PR-8)", () => {
  beforeEach(() => {
    mockInvoice = noEmailDraft;
  });

  async function open() {
    const user = userEvent.setup();
    renderWithProviders(<InvoiceDetailPage />);
    const send = screen.getByRole("button", { name: /^issue and email$/i });
    await user.click(send);
    await screen.findByRole("dialog", { name: /no email on file/i });
    return { user, send };
  }

  it("Escape returns focus to the Issue and email button", async () => {
    const { user, send } = await open();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(send).toHaveFocus());
  });

  it("Cancel returns focus to the Issue and email button", async () => {
    const { user, send } = await open();
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(send).toHaveFocus());
  });

  it("the X returns focus to the Issue and email button", async () => {
    const { user, send } = await open();
    await user.click(screen.getByRole("button", { name: /^close$/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(send).toHaveFocus());
  });
});

describe("InvoiceDetailPage: No email dialog opens on a control, not Close (W-1870 feel)", () => {
  it("focus starts on Cancel, the first control that is not the Close X", async () => {
    mockInvoice = noEmailDraft;
    const user = userEvent.setup();
    renderWithProviders(<InvoiceDetailPage />);
    await user.click(screen.getByRole("button", { name: /^issue and email$/i }));
    await screen.findByRole("dialog", { name: /no email on file/i });
    await waitFor(() => expect(screen.getByRole("button", { name: /^cancel$/i })).toHaveFocus());
  });
});
