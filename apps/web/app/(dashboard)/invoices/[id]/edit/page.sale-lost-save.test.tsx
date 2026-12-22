import * as React from "react";
import userEvent from "@testing-library/user-event";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { handleMutationError } from "@/lib/mutation-error-toast";
import { apiClient } from "@/lib/api-client";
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
    refetch: async () => ({ data: mockFresh, isError: false }),
  }),
}));
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceEditPreview: () => ({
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
  }),
}));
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

it("a lost save that landed shows only Saved", async () => {
  (apiClient.get as jest.Mock).mockResolvedValue({ data: {} });
  (apiClient.patch as jest.Mock).mockRejectedValue(new Error("Network Error"));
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
  const user = userEvent.setup();
  await user.clear(screen.getByLabelText("Qty"));
  await user.type(screen.getByLabelText("Qty"), "3");
  await user.click(screen.getByRole("button", { name: /review changes/i }));
  await user.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(toast.mock.calls.map((c) => c[0].title)).toContain("Saved"));
  expect(toast.mock.calls.map((c) => c[0].title)).toEqual(["Saved"]);
});
