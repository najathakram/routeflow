import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { QueryClient } from "@tanstack/react-query";
import { seedSession } from "@/test-utils/session";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { API_ERROR_CODES } from "@routeflow/types";
import InvoiceDetailPage from "./page";
import { genericToastCopy } from "@/lib/generic-toast-copy";

/**
 * W-1946: an Apply advance that fails shows ONE toast in fixed words. The page's own toast carries the sentence, the
 * app-wide handler stays quiet, and no advance id or server text reaches the screen.
 */
const mockToast = jest.fn();
const mockGlobalToast = jest.fn();
const mockPost = jest.fn();
/** The mutation has settled AND the observer's per-call onError (run microtasks later) has run. */
const settled = async (queryClient: QueryClient) => {
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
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
    post: (...a: unknown[]) => mockPost(...a),
    patch: jest.fn(),
    delete: jest.fn(),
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
    useApplyAdvanceToInvoice: actual.useApplyAdvanceToInvoice, // the REAL hook: its meta is under test
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0014",
        status: "SENT",
        total: "35.00",
        paidAmount: "0.00",
        balanceDue: "35.00",
        issueDate: "2026-09-01T00:00:00.000Z",
        customerId: "c1",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: [],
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
  useCustomerAdvancePayments: () => ({
    data: [
      { id: "adv-1234567890", balance: "20.00", reference: "Wallet A", createdAt: "2026-10-01" },
    ],
    isLoading: false,
  }),
}));
jest.mock("@/lib/use-duplicate-invoice-action", () => ({
  useDuplicateInvoiceAction: () => ({ duplicate: jest.fn() }),
}));

const RAW = "Advance 7f3c9a10-0000-4000-8000-000000000001 changed while this was being applied";
const failApply = async (err: Error) => {
  seedSession("OPERATOR");
  jest.spyOn(window, "confirm").mockReturnValue(true);
  mockPost.mockRejectedValueOnce(err);
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  renderWithProviders(<InvoiceDetailPage />, {
    queryClient: queryClientWithGlobalErrorToast(mockGlobalToast),
  });
  await user.click(screen.getByRole("button", { name: "More actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Apply advance" }));
  await user.click(await screen.findByRole("button", { name: /Wallet A/ }));
  await waitFor(() => expect(mockToast).toHaveBeenCalled());
  return mockToast.mock.calls.map((c) => c[0]).filter((x) => x.title === "Could not apply advance");
};

describe("invoices/[id]: Apply advance failure shows one fixed-copy toast (W-1946)", () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => seedSession(null));

  it("ADVANCE_BALANCE_CHANGED: one page toast in fixed words, no raw text, app-wide stays quiet", async () => {
    const err = () => refusal(409, { code: API_ERROR_CODES.ADVANCE_BALANCE_CHANGED, message: RAW });
    const toasts = await failApply(err());
    expect(toasts).toHaveLength(1);
    expect(toasts[0].description).toBe(genericToastCopy(err()));
    expect(toasts[0].description).toBe(
      "The customer's credit changed while you were working. Refresh the page and try again.",
    );
    expect(toasts[0].description).not.toContain("Advance ");
    expect(toasts[0].description).not.toContain(RAW);
    expect(toasts[0].description).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });

  it("T23 (W-1491 P3): Apply advance sends the balance it showed as seenBalance [body {invoiceId} only]", async () => {
    await failApply(refusal(500, {}));
    expect(mockPost).toHaveBeenCalledWith(
      "/customers/c1/advance-payments/adv-1234567890/apply",
      expect.objectContaining({ invoiceId: "inv-1", seenBalance: 35 }),
    );
  });

  it("N1: ALLOCATION_BALANCE_CHANGED shows fixed coded copy and refetches the invoice", async () => {
    const err = () =>
      refusal(409, { code: API_ERROR_CODES.ALLOCATION_BALANCE_CHANGED, message: RAW });
    const spy = jest.spyOn(QueryClient.prototype, "invalidateQueries");
    const toasts = await failApply(err());
    expect(toasts).toHaveLength(1);
    expect(toasts[0].description).toBe(genericToastCopy(err()));
    expect(toasts[0].description).toContain("balance changed");
    expect(toasts[0].description).not.toContain(RAW);
    await waitFor(() =>
      expect(spy.mock.calls.map((c) => JSON.stringify((c[0] as any)?.queryKey))).toContain(
        JSON.stringify(["invoices", "inv-1"]),
      ),
    );
    spy.mockRestore();
  });

  it("a generic 500: the generic fixed line, never the server text, one toast", async () => {
    const toasts = await failApply(refusal(500, { message: "RAW server text" }));
    expect(toasts).toHaveLength(1);
    expect(toasts[0].description).toBe(genericToastCopy(refusal(500, {})));
    expect(toasts[0].description).not.toContain("RAW server text");
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });

  it("READ_ONLY: the app-wide read-only toast only, the page's own stays quiet (W-1942b seam)", async () => {
    seedSession("OPERATOR");
    jest.spyOn(window, "confirm").mockReturnValue(true);
    mockPost.mockRejectedValueOnce(
      refusal(403, { code: API_ERROR_CODES.READ_ONLY, reason: "set_by_admin", message: RAW }),
    );
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const queryClient = queryClientWithGlobalErrorToast(mockGlobalToast);
    renderWithProviders(<InvoiceDetailPage />, { queryClient });
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Apply advance" }));
    await user.click(await screen.findByRole("button", { name: /Wallet A/ }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockGlobalToast).toHaveBeenCalledTimes(1));
    await settled(queryClient);
    expect(mockGlobalToast.mock.calls[0][0]).toMatchObject({ variant: "warning" });
    const pageErrors = mockToast.mock.calls.filter(
      (c) => c[0]?.title === "Could not apply advance",
    );
    expect(pageErrors).toHaveLength(0);
  });
});
