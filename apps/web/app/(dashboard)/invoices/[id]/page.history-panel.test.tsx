import * as React from "react";
import { AUDIT_ENTITY_TYPE_VALUES } from "@routeflow/types";
import { renderWithProviders } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * W-1504 T37 placement: staff see the History panel for this invoice, as the registry's lower-case "invoice"; a
 * CUSTOMER session never mounts it, so no history request is made. Harness as page.customer-role.test.tsx.
 */
const mockUseAuditHistory = jest.fn();
jest.mock("@/lib/api/audit", () => ({
  ...jest.requireActual("@/lib/api/audit"),
  useAuditHistory: (...a: unknown[]) => mockUseAuditHistory(...a),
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
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0014",
        status: "SENT",
        total: "35.00",
        paidAmount: "0.00",
        balanceDue: "35.00",
        issueDate: "2026-09-01T00:00:00.000Z",
        dueDate: "2026-10-01",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: [],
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

beforeEach(() => {
  mockUseAuditHistory.mockReset();
  mockUseAuditHistory.mockReturnValue({
    data: { pages: [{ entries: [], nextCursor: null }] },
    isPending: false,
    isError: false,
    error: null,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: jest.fn(),
    refetch: jest.fn(),
  });
});
afterEach(() => seedSession(null));

describe("invoice page History panel (W-1504 T37)", () => {
  it("staff see the panel for this invoice, entity type invoice (lower case, as the registry stores it)", () => {
    seedSession("OPERATOR");
    renderWithProviders(<InvoiceDetailPage />);
    expect(mockUseAuditHistory).toHaveBeenCalledWith("invoice", "inv-1", undefined);
    expect(AUDIT_ENTITY_TYPE_VALUES).toContain(mockUseAuditHistory.mock.calls[0][0]);
  });

  it("a CUSTOMER page does not mount the panel", () => {
    seedSession("CUSTOMER");
    renderWithProviders(<InvoiceDetailPage />);
    expect(mockUseAuditHistory).not.toHaveBeenCalled();
  });
});
