import * as React from "react";
import { AUDIT_ENTITY_TYPE_VALUES } from "@routeflow/types";
import { renderWithProviders } from "@/test-utils/render";
import CreditNoteDetailPage from "./page";

/** W-1504 T37 placement: the credit-note detail page mounts the History panel for its note, as "CreditNote". */
const mockUseAuditHistory = jest.fn();
jest.mock("@/lib/api/audit", () => ({
  ...jest.requireActual("@/lib/api/audit"),
  useAuditHistory: (...a: unknown[]) => mockUseAuditHistory(...a),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "cn-1" }),
  usePathname: () => "/credit-notes/cn-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useCreditNote: () => ({
    data: {
      id: "cn-1",
      creditNoteNumber: "CN-0007",
      status: "ISSUED",
      amount: "20.00",
      amountUsed: "0.00",
      customerId: "c1",
      customer: { id: "c1", businessName: "Acme Foods" },
      items: [],
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
    },
    isLoading: false,
    isError: false,
  }),
  useApplyCreditNote: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoices: () => ({ data: { data: [] }, isLoading: false }),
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

it("mounts the History panel for this credit note with the registry's CreditNote entity type", () => {
  renderWithProviders(<CreditNoteDetailPage />);
  expect(mockUseAuditHistory).toHaveBeenCalledWith("CreditNote", "cn-1", undefined);
  expect(AUDIT_ENTITY_TYPE_VALUES).toContain(mockUseAuditHistory.mock.calls[0][0]);
});
