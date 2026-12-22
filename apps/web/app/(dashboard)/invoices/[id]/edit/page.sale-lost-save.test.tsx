import * as React from "react";
import userEvent from "@testing-library/user-event";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { handleMutationError } from "@/lib/mutation-error-toast";
import { apiClient } from "@/lib/api-client";
import { readCreditBack, rememberSavedCredit } from "@/lib/credit-back";
import EditInvoicePage from "./page";

/** W-2583: a lost save that did land says "Saved" alone: the app-wide error toast never shows first. */
const toast = jest.fn();
const line = {
  id: "li-1",
  orderItemId: "oi-1",
  productId: "p1",
  description: "Gum",
  qty: 2,
  unitPrice: 10,
  taxRate: 0,
  discount: 0,
};
const invoice = (extra: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-x",
  customerId: "c1",
  orderId: "o1",
  status: "SENT",
  issueDate: "2026-09-20T00:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  issuedEditOn: true,
  editAction: "EDIT",
  items: [line],
  payments: [],
  ...extra,
});
const mockInvoice = invoice();
const mockFresh = invoice({
  updatedAt: "2026-12-02T00:00:00.000Z",
  items: [{ ...line, qty: 3 }],
});

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoice: () => ({
    data: mockInvoice,
    isLoading: false,
    isError: false,
    refetch: async () => ({ data: mockRead, isError: false }),
  }),
}));
// The preview answers at once, except where a test asks for the real hook (its own error toast rule).
let mockRealPreview = false;
let mockRead = mockFresh;
jest.mock("@/lib/api/invoice-issued-edit", () => {
  const real = jest.requireActual("@/lib/api/invoice-issued-edit");
  const fake = {
    mutate: (_d: unknown, o: { onSuccess: (p: unknown) => void }) =>
      o.onSuccess({
        route: "in_place",
        stockEffect: [],
        resyncs: {},
        totalBefore: 20,
        totalAfter: 30,
        paid: 0,
        balanceAfter: 30,
        excess: 0,
        statusBefore: "SENT",
        statusAfter: "SENT",
        taxBefore: 0,
        taxAfter: 0,
        taxDifference: 0,
      }),
    isPending: false,
  };
  return {
    useInvoiceEditPreview: (...args: []) =>
      mockRealPreview ? real.useInvoiceEditPreview(...args) : fake,
  };
});
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: () => ({ data: undefined }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn(), patch: jest.fn() },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

function open(qty: string) {
  const router = { push: jest.fn() } as never;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    mutationCache: new MutationCache({
      onError: (error, _v, _c, mutation) =>
        handleMutationError(error, mutation, toast, router, {
          view: () => undefined,
          refresh: () => {},
          isAdmin: () => true,
        }),
    }),
  });
  renderWithProviders(<EditInvoicePage />, { queryClient });
  return async (user = userEvent.setup()) => {
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), qty);
    await user.click(screen.getByRole("button", { name: /review changes/i }));
    return user;
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRealPreview = false;
  mockRead = mockFresh;
  (apiClient.get as jest.Mock).mockResolvedValue({ data: {} });
});

it("a lost save that landed shows only Saved", async () => {
  (apiClient.patch as jest.Mock).mockRejectedValue(new Error("Network Error"));
  const user = await open("3")();
  await user.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(toast.mock.calls.map((c) => c[0].title)).toContain("Saved"));
  expect(toast.mock.calls.map((c) => c[0].title)).toEqual(["Saved"]);
});

it("a lost save that landed forgets an earlier give-back figure", async () => {
  rememberSavedCredit("inv-1", "c1", [], {
    invoicesRestated: [{ invoiceId: "inv-1", creditCreated: 30 }],
  });
  (apiClient.patch as jest.Mock).mockRejectedValue(new Error("Network Error"));
  const user = await open("3")();
  await user.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(toast.mock.calls.map((c) => c[0].title)).toContain("Saved"));
  expect(readCreditBack("inv-1")).toBeNull();
});

const refusal = (status: number, data: Record<string, unknown>) => ({
  response: { status, data },
});

it("a preview of an invoice someone else saved (409 INVOICE_STALE) shows the notice and no toast", async () => {
  mockRealPreview = true;
  (apiClient.post as jest.Mock).mockRejectedValue(refusal(409, { code: "INVOICE_STALE" }));
  await open("5")();
  expect(await screen.findByText(/changed while you were editing/)).toBeVisible();
  expect(toast).not.toHaveBeenCalled();
});

it("a preview refused 400 that a fresh read does not explain keeps its toast", async () => {
  mockRealPreview = true;
  mockRead = mockInvoice;
  (apiClient.post as jest.Mock).mockRejectedValue(refusal(400, { message: "Bad line." }));
  await open("5")();
  await waitFor(() =>
    expect(toast.mock.calls.map((c) => c[0].title)).toContain(
      "This didn't go through. Check what you entered, then try again.",
    ),
  );
});
