import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * W-769 (owner 7b = A, SA-910 Part 2 step 4, SA-922 answer 4): a payment row the api marks `noLongerFits` (an unconfirmed row
 * that real money displaced) shows the ONE flag sentence on the invoice page, with a Void action. A row that still fits shows
 * no sentence. W-3635: on a PAID invoice the row has the ordinary Edit and Void, so its Void asks first, then voids.
 */
const mockPatch = jest.fn();
const mockDelete = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
// W-1504 R16: the staff-only History panel reads its own endpoint; this spec counts the page's other calls.
jest.mock("@/lib/api/audit", () => ({
  ...jest.requireActual("@/lib/api/audit"),
  useAuditHistory: () => ({ isPending: true, isError: false }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    delete: (...a: unknown[]) => mockDelete(...a),
  },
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
    useUpdateInvoicePayment: actual.useUpdateInvoicePayment, // the REAL hooks: the Void goes through one of them
    useDeleteInvoicePayment: actual.useDeleteInvoicePayment,
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0021",
        status: "PAID",
        total: "100.00",
        paidAmount: "100.00",
        balanceDue: "0.00",
        issueDate: "2026-10-01T00:00:00.000Z",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: [
          {
            id: "pay-d",
            method: "CHECK",
            amount: "100.00",
            status: "DRAFT",
            reference: "2207",
            paidAt: "2026-10-01T00:00:00.000Z",
            createdAt: "2026-10-01T00:00:00.000Z",
            noLongerFits: true,
          },
          {
            id: "pay-cash",
            method: "CASH",
            amount: "100.00",
            status: "PAID",
            paidAt: "2026-10-02T00:00:00.000Z",
            createdAt: "2026-10-02T00:00:00.000Z",
            noLongerFits: false,
          },
        ],
        orderId: "o1",
      },
      isLoading: false,
      isError: false,
    }),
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

const FLAG = "No longer fits this invoice: void it or move it to the customer's credit.";

describe("invoices/[id]: an unconfirmed payment that no longer fits (W-769)", () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => seedSession(null));

  it("positive control (green on master): the page renders the flagged DRAFT row (its check reference)", async () => {
    seedSession("OPERATOR");
    renderWithProviders(<InvoiceDetailPage />);
    expect(await screen.findByText(/2207/)).toBeInTheDocument();
  });

  it("the flagged DRAFT shows the ONE sentence once; the PAID row that displaced it shows nothing new", async () => {
    seedSession("OPERATOR");
    renderWithProviders(<InvoiceDetailPage />);
    expect(await screen.findAllByText(FLAG)).toHaveLength(1);
  });

  it("Void is offered once on the flagged row of a PAID invoice, asks first, then voids that row", async () => {
    seedSession("OPERATOR");
    mockDelete.mockResolvedValue({ data: {} });
    renderWithProviders(<InvoiceDetailPage />);
    const row = within((await screen.findByText(FLAG)).closest("li")!);
    fireEvent.click(row.getByRole("button", { name: "Void payment" })); // one, not two
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("so the balance due doesn't change");
    fireEvent.click(within(dialog).getByRole("button", { name: "Void payment" }));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
    expect(mockDelete.mock.calls[0][0]).toBe("/invoices/inv-1/payments/pay-d");
    expect(mockPatch).not.toHaveBeenCalled();
  });
});
