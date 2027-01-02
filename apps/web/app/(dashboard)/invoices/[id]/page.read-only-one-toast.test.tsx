import * as React from "react";
import userEvent from "@testing-library/user-event";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { refusal } from "@/test-utils/global-error-toast";
import { handleMutationError } from "@/lib/mutation-error-toast";
import { API_ERROR_CODES } from "@routeflow/types";
import InvoiceDetailPage from "./page";

/**
 * W-1942b: a READ_ONLY refusal of the payment edit save or of Void raises exactly ONE toast: the app-wide one, with its
 * Pay now action. The page's own toast stays quiet (the stamp), while the page's reset and close still run.
 */
const mockToast = jest.fn();
const mockGlobalToast = jest.fn();
const mockPatch = jest.fn();
const mockPost = jest.fn();
const mockDelete = jest.fn();
let mockWithCash = false;
let mockInvoiceStatus = "PARTIALLY_PAID";
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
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
    post: (...a: unknown[]) => mockPost(...a),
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
    useUpdateInvoicePayment: actual.useUpdateInvoicePayment, // the REAL hooks: their meta is under test
    useVoidInvoice: actual.useVoidInvoice,
    useDeleteInvoicePayment: actual.useDeleteInvoicePayment,
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0014",
        status: mockInvoiceStatus,
        total: "35.00",
        paidAmount: "10.00",
        balanceDue: "25.00",
        issueDate: "2026-09-01T00:00:00.000Z",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: [
          {
            id: "pay-1",
            method: "CHECK",
            amount: "10.00",
            status: "PAID",
            reference: "1042",
            paidAt: "2026-10-01T00:00:00.000Z",
            createdAt: "2026-10-01T00:00:00.000Z",
          },
          {
            id: "pay-d",
            method: "CHECK",
            amount: "25.00",
            status: "DRAFT",
            reference: "2207",
            paidAt: "2026-10-02T00:00:00.000Z",
            createdAt: "2026-10-02T00:00:00.000Z",
            noLongerFits: true,
          },
          ...(mockWithCash
            ? [
                {
                  id: "pay-cash",
                  method: "CASH",
                  amount: "5.00",
                  status: "PAID",
                  paidAt: "2026-10-03T00:00:00.000Z",
                  createdAt: "2026-10-03T00:00:00.000Z",
                },
              ]
            : []),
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

const READ_ONLY = () =>
  refusal(403, { code: API_ERROR_CODES.READ_ONLY, reason: "set_by_admin", message: "RAW" });
const push = jest.fn();
/** The app's MutationCache config, with the cached subscription view the server answers Pay now from. */
const clientWithPayNow = () =>
  new QueryClient({
    mutationCache: new MutationCache({
      onError: (error, _v, _c, mutation) =>
        handleMutationError(
          error,
          mutation,
          mockGlobalToast as never,
          { push },
          {
            view: () => ({ status: "READ_ONLY", selfPay: { eligible: true } }) as never,
            refresh: jest.fn(),
            isAdmin: () => true,
          },
        ),
    }),
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

/** The mutation has settled AND the observer's per-call onError (run microtasks later) has run. */
const settled = async (queryClient: QueryClient) => {
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const expectOneGlobalPayNow = async (queryClient: QueryClient) => {
  await settled(queryClient);
  expect(mockGlobalToast).toHaveBeenCalledTimes(1);
  expect(mockGlobalToast.mock.calls[0][0]).toMatchObject({
    variant: "warning",
    action: { label: "Pay now" },
  });
  expect(mockToast).not.toHaveBeenCalled(); // the page's own toast stays quiet
};

describe("invoices/[id]: a READ_ONLY refusal is one toast with Pay now (W-1942b)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInvoiceStatus = "PARTIALLY_PAID";
    mockWithCash = false;
  });
  afterEach(() => seedSession(null));

  it("the payment edit save", async () => {
    seedSession("TENANT_ADMIN");
    mockPatch.mockRejectedValueOnce(READ_ONLY());
    const queryClient = clientWithPayNow();
    renderWithProviders(<InvoiceDetailPage />, { queryClient });
    fireEvent.click(screen.getAllByTitle("Edit payment")[0]);
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(mockGlobalToast).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    await expectOneGlobalPayNow(queryClient);
  });

  it("the row Void of a payment", async () => {
    seedSession("TENANT_ADMIN");
    mockInvoiceStatus = "WRITTEN_OFF"; // no Edit there, so the flagged row shows its own Void (W-3635)
    mockPatch.mockRejectedValueOnce(READ_ONLY());
    const queryClient = clientWithPayNow();
    renderWithProviders(<InvoiceDetailPage />, { queryClient });
    fireEvent.click(screen.getByTitle("Void payment"));
    await waitFor(() => expect(mockGlobalToast).toHaveBeenCalledTimes(1));
    await expectOneGlobalPayNow(queryClient);
  });

  it("the payment delete (Void payment dialog)", async () => {
    seedSession("TENANT_ADMIN");
    mockWithCash = true;
    mockDelete.mockRejectedValueOnce(READ_ONLY());
    const queryClient = clientWithPayNow();
    renderWithProviders(<InvoiceDetailPage />, { queryClient });
    const titles = screen.getAllByTitle("Void payment");
    fireEvent.click(titles[titles.length - 1]); // the cash row: a confirm dialog, then the DELETE
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Void payment" }));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockGlobalToast).toHaveBeenCalledTimes(1));
    await expectOneGlobalPayNow(queryClient);
  });

  it("Void invoice", async () => {
    seedSession("TENANT_ADMIN");
    mockPost.mockRejectedValueOnce(READ_ONLY());
    const queryClient = clientWithPayNow();
    renderWithProviders(<InvoiceDetailPage />, { queryClient });
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: /void invoice/i }));
    const dialog = await screen.findByRole("dialog");
    await user.type(
      within(dialog).getByLabelText("Why are you voiding this invoice?"),
      "Duplicate",
    );
    await user.click(
      Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent === "Void invoice")!,
    );
    await waitFor(() => expect(mockGlobalToast).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    await expectOneGlobalPayNow(queryClient);
  });
});

describe("invoices/[id]: a live-return void refusal is one toast with View return (W-1957)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInvoiceStatus = "PARTIALLY_PAID";
    mockWithCash = false;
  });
  afterEach(() => seedSession(null));

  it("Void invoice refused 409 INVOICE_HAS_LIVE_RETURN_CREDIT: the page toasts once, the app-wide handler stays off", async () => {
    seedSession("TENANT_ADMIN");
    mockPost.mockRejectedValueOnce(
      refusal(409, {
        code: API_ERROR_CODES.INVOICE_HAS_LIVE_RETURN_CREDIT,
        message: "RAW SERVER TEXT",
        returnId: "ret-1",
      }),
    );
    const queryClient = clientWithPayNow();
    renderWithProviders(<InvoiceDetailPage />, { queryClient });
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: /void invoice/i }));
    const dialog = await screen.findByRole("dialog");
    await user.type(
      within(dialog).getByLabelText("Why are you voiding this invoice?"),
      "Duplicate",
    );
    await user.click(
      Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent === "Void invoice")!,
    );
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    await settled(queryClient);
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(mockToast.mock.calls[0][0]).toMatchObject({
      title: "Couldn't void this invoice",
      variant: "error",
      action: { label: "View return" },
    });
    expect(JSON.stringify(mockToast.mock.calls[0][0])).not.toContain("RAW SERVER TEXT");
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });
});
