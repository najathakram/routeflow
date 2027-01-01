import * as React from "react";
import userEvent from "@testing-library/user-event";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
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
let mockInvoice = invoice();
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
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    return user;
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRealPreview = false;
  mockRead = mockFresh;
  mockInvoice = invoice();
  (apiClient.get as jest.Mock).mockResolvedValue({ data: {} });
});

it("a lost save that landed shows only Saved", async () => {
  (apiClient.patch as jest.Mock).mockRejectedValue(new Error("Network Error"));
  const user = await open("3")();
  await user.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(toast.mock.calls.map((c) => c[0].title)).toContain("Saved"));
  expect(toast.mock.calls.map((c) => c[0].title)).toEqual(["Saved"]);
});

it("W-3150: a lost save of the discount and the shipping that landed shows only Saved", async () => {
  (apiClient.patch as jest.Mock).mockRejectedValue(new Error("Network Error"));
  mockRead = invoice({ updatedAt: "2026-12-02T00:00:00.000Z", discount: 4, shippingFee: 5 });
  open("2");
  fireEvent.change(screen.getByLabelText(/invoice discount/i), { target: { value: "4" } });
  fireEvent.change(screen.getByLabelText(/shipping fee/i), { target: { value: "5" } });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /save changes/i }));
  await user.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(toast.mock.calls.map((c) => c[0].title)).toContain("Saved"));
  expect(toast.mock.calls).toHaveLength(1);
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

const said = () => toast.mock.calls.map((c) => `${c[0].title} ${c[0].description ?? ""}`.trim());

it("a preview refused 400 that a fresh read does not explain keeps one toast, the app-wide one", async () => {
  mockRealPreview = true;
  mockRead = mockInvoice;
  (apiClient.post as jest.Mock).mockRejectedValue(refusal(400, { message: "Bad line." }));
  await open("5")();
  await waitFor(() => expect(said()).toHaveLength(1));
  expect(said()[0]).toContain("This didn't go through.");
});

const NOT_SAVED = "Nothing was saved. Check your connection, then try again.";

it.each([
  ["no answer", new Error("Network Error")],
  ["a 502", refusal(502, {})],
])("a check that gets %s says once that nothing was saved", async (_n, failure) => {
  mockRealPreview = true;
  mockRead = mockInvoice;
  (apiClient.post as jest.Mock).mockRejectedValue(failure);
  await open("5")();
  expect(await screen.findByText(NOT_SAVED)).toBeVisible();
  expect(said()).toEqual([]);
  expect(apiClient.patch).not.toHaveBeenCalled();
});

it("the check after a re-read that gets no answer says the same, once", async () => {
  mockRealPreview = true;
  (apiClient.post as jest.Mock)
    .mockResolvedValueOnce({
      data: { route: "in_place", stockEffect: [], resyncs: {}, creditedBefore: 0 },
    })
    .mockRejectedValue(new Error("Network Error"));
  (apiClient.patch as jest.Mock).mockRejectedValue(refusal(409, { code: "INVOICE_STALE" }));
  const user = await open("5")();
  await user.click(await screen.findByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(apiClient.post).toHaveBeenCalledTimes(2));
  expect(await screen.findByText(new RegExp(NOT_SAVED))).toBeVisible();
  expect(said()).toEqual([]);
});

// Delivered, so a plain change saves at once; the footer (5 x 10.00) is the server's total.
const delivered = { order: { status: "DELIVERED" } };
const keptAnswer = {
  route: "in_place",
  wouldRefuse: null,
  retryable: false,
  statusAfter: "SENT",
  totalAfter: 50,
  stock: [],
};
const quietAnswer = {
  data: {
    route: "in_place",
    statusBefore: "SENT",
    wouldRefuse: null,
    stockEffect: [],
    resyncs: {},
    creditedBefore: 0,
    totalBefore: 20,
    totalAfter: 50,
    paid: 0,
    balanceAfter: 50,
    saleEdit: { shippedCuts: [], byAnswer: { KEPT: keptAnswer, CAME_BACK: keptAnswer } },
  },
};

it("a refused save then a 502 check keeps what changed, and the next press reviews", async () => {
  mockRealPreview = true;
  mockInvoice = invoice(delivered);
  mockRead = { ...mockFresh, ...delivered };
  (apiClient.post as jest.Mock)
    .mockResolvedValueOnce(quietAnswer)
    .mockRejectedValueOnce(refusal(502, {}))
    .mockResolvedValue(quietAnswer);
  (apiClient.patch as jest.Mock).mockRejectedValue(refusal(409, { code: "INVOICE_STALE" }));
  const user = await open("5")();
  const notice = await screen.findByText(new RegExp(NOT_SAVED));
  expect(notice).toHaveTextContent(/changed while you were editing/);
  await user.click(screen.getByRole("button", { name: /save changes/i }));
  expect(await screen.findByRole("heading", { name: "What changes" })).toBeInTheDocument();
  expect(apiClient.patch).toHaveBeenCalledTimes(1);
});

it("a failed check that took in a colleague's change makes the next press review", async () => {
  mockRealPreview = true;
  mockInvoice = invoice(delivered);
  mockRead = { ...mockFresh, ...delivered };
  (apiClient.post as jest.Mock)
    .mockRejectedValueOnce(refusal(502, {}))
    .mockRejectedValueOnce(refusal(502, {}))
    .mockResolvedValue(quietAnswer);
  const user = await open("5")();
  expect(await screen.findByText(new RegExp(NOT_SAVED))).toBeVisible();
  await user.click(screen.getByRole("button", { name: /save changes/i }));
  expect(await screen.findByRole("heading", { name: "What changes" })).toBeInTheDocument();
  expect(apiClient.patch).not.toHaveBeenCalled();
});

it("after a save with no reply, a failed check never says nothing was saved", async () => {
  mockRealPreview = true;
  mockInvoice = mockRead = invoice(delivered);
  (apiClient.post as jest.Mock)
    .mockResolvedValueOnce(quietAnswer)
    .mockRejectedValue(new Error("Network Error"));
  (apiClient.patch as jest.Mock).mockRejectedValue(new Error("Network Error"));
  const user = await open("5")();
  await user.click(await screen.findByRole("button", { name: "Back to editing" }));
  await user.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(apiClient.post).toHaveBeenCalledTimes(2));
  expect(await screen.findByText(/couldn't tell if this was saved/)).toBeVisible();
  expect(screen.queryByText(/Nothing was saved/)).toBeNull();
});

// W-2593: a pending draft does not reread on no answer, so only its bare 400 is the page's to word.
it.each([
  ["no answer is the app-wide toast's alone", new Error("Network Error"), /couldn't confirm/],
  ["a 502 is the app-wide toast's alone", refusal(502, {}), /couldn't confirm|went wrong|server/i],
  ["a bare 400 is the page's alone", refusal(400, { message: "Bad line." }), /^Failed to update/],
])("a pending draft's Save both: %s", async (_n, failure, words) => {
  mockInvoice = mockRead = invoice({
    status: "DRAFT",
    order: { status: "PENDING", orderNumber: "1042" },
    pendingMirror: true,
    editAction: "EDIT_ORDER",
    linesEditableBeforeDelivery: true,
    orderRevisionNumber: 7,
    issuedEditOn: false,
  });
  mockRealPreview = true;
  const answer = { route: "in_place", wouldRefuse: null, retryable: false, stock: [] };
  (apiClient.post as jest.Mock).mockResolvedValue({
    data: {
      route: "in_place",
      stockEffect: [],
      resyncs: {},
      creditedBefore: 0,
      saleEdit: { shippedCuts: [], byAnswer: { KEPT: answer, CAME_BACK: answer } },
    },
  });
  (apiClient.patch as jest.Mock).mockRejectedValue(failure);
  const user = userEvent.setup();
  open("3");
  await user.clear(screen.getByLabelText("Qty"));
  await user.type(screen.getByLabelText("Qty"), "3");
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await user.click(await screen.findByRole("button", { name: "Save both" }));
  await waitFor(() => expect(said()).not.toHaveLength(0));
  expect(said()).toEqual([expect.stringMatching(words)]);
});
