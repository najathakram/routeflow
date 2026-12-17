import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { postWithPreview, type FakeOpenInvoice } from "@/test-utils/payment-preview-fake";
import FinancePaymentsPage from "./page";
import { pickPaymentCustomer } from "./pick-customer.helper";

/**
 * W-1503 A5c: the finance payments page's Record payment form draws the server's plan (POST
 * /invoices/payments/preview), the same table as the customer form (A5). The screen never orders or fills invoices
 * (its own waterfall and clamp are gone) and the save sends the plan's rows with the balance shown as `seenBalance`.
 * The over-allocation guards (REG-B1002 / REG-B838) are pinned in page.record-payment.test.tsx.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/payments",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
const mockRecord = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoicePayments: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 25, totalPages: 1 } },
    isLoading: false,
  }),
  useVoidPayment: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useExportPayments: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useRecordPaymentStandalone: () => ({ mutateAsync: mockRecord, isPending: false }),
  useUploadPaymentImage: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({
    data: {
      data: [
        { id: "cust-1", businessName: "Acme Foods" },
        { id: "cust-2", businessName: "Acme Deli" },
      ],
    },
  }),
}));
let mockOpen: Record<string, FakeOpenInvoice[]> = {};
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: { data: [], meta: {} } })),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));

const inv = (id: string, n: string, issued: string, balanceDue: number): FakeOpenInvoice => ({
  id,
  invoiceNumber: n,
  issueDate: `${issued}T00:00:00.000Z`,
  balanceDue,
});
const rowOf = (n: string) => screen.getByRole("row", { name: new RegExp(n) });
const applyOf = (n: string) =>
  (within(rowOf(n)).queryByRole("spinbutton") as HTMLInputElement | null)?.value;
const previewBodies = () =>
  mockPost.mock.calls.filter((c) => c[0] === "/invoices/payments/preview").map((c) => c[1]);
const typeTotal = (v: string) =>
  fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: v } });
const pickCustomer = async (id: string) => {
  const change = screen.queryByRole("button", { name: "Change customer" });
  if (change) fireEvent.click(change); // W-2084: a second pick starts from "Change customer"
  await pickPaymentCustomer(id === "cust-2" ? "Acme Deli" : "Acme Foods");
};
const saveAsPaid = () => screen.getByRole("button", { name: "Save as paid" });

function openForm() {
  renderWithProviders(<FinancePaymentsPage />);
  fireEvent.click(screen.getAllByRole("button", { name: /Record payment/i })[0]);
}

beforeEach(() => {
  jest.clearAllMocks();
  clearPaymentKeyRegistry();
  mockDenied = [];
  mockOpen = {
    "cust-1": [inv("a", "INV-A", "2026-08-01", 100), inv("b", "INV-B", "2026-09-01", 250)],
    "cust-2": [inv("z", "INV-Z", "2026-07-01", 40)],
  };
  mockRecord.mockResolvedValue({ payments: [{ id: "p1" }], paymentGroupId: "g1", excess: 0 });
  mockPost.mockImplementation((url: string, body: { customerId: string }, config?: unknown) =>
    postWithPreview(() => mockOpen[body.customerId] ?? [])(url, body, config),
  );
});

describe("finance payments Record payment on the payment preview (W-1503 A5c)", () => {
  it("draws the server's plan for the chosen customer, oldest first, with what is left after", async () => {
    openForm();
    await pickCustomer("cust-1");
    typeTotal("150");
    await waitFor(() => expect(applyOf("INV-B")).toBe("50"));
    expect(previewBodies().at(-1)).toMatchObject({ customerId: "cust-1", totalAmount: 150 });
    expect(applyOf("INV-A")).toBe("100");
    expect(within(rowOf("INV-B")).getByText("$200.00")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /left after/i })).toBeInTheDocument();
  });

  it("saves the plan's rows with the balance shown as seenBalance, the typed one marked handSet", async () => {
    openForm();
    await pickCustomer("cust-1");
    typeTotal("150");
    await waitFor(() => expect(applyOf("INV-A")).toBe("100"));
    fireEvent.change(within(rowOf("INV-B")).getByRole("spinbutton"), { target: { value: "120" } });
    await waitFor(() => expect(applyOf("INV-A")).toBe("30"));
    await waitFor(() => expect(saveAsPaid()).toBeEnabled());
    fireEvent.click(saveAsPaid());
    await waitFor(() => expect(mockRecord).toHaveBeenCalled());
    expect(mockRecord.mock.calls[0][0]).toMatchObject({
      customerId: "cust-1",
      totalAmount: 150,
      allocations: [
        { invoiceId: "a", amount: 30, seenBalance: 100 },
        { invoiceId: "b", amount: 120, seenBalance: 250, handSet: true },
      ],
    });
  });

  it("another customer's invoices never show under the one just picked", async () => {
    openForm();
    await pickCustomer("cust-1");
    await waitFor(() => expect(rowOf("INV-A")).toBeInTheDocument());
    await pickCustomer("cust-2");
    expect(screen.queryByRole("row", { name: /INV-A/ })).not.toBeInTheDocument();
    await waitFor(() => expect(rowOf("INV-Z")).toBeInTheDocument());
    expect(previewBodies().at(-1)).toMatchObject({ customerId: "cust-2", pinned: [] });
  });

  it("without SPLIT_PAYMENT_BY_HAND the amounts are plain text", async () => {
    mockDenied = ["FINANCE"];
    openForm();
    await pickCustomer("cust-1");
    typeTotal("150");
    await waitFor(() => expect(within(rowOf("INV-B")).getByText("$50.00")).toBeInTheDocument());
    expect(within(rowOf("INV-A")).queryByRole("spinbutton")).not.toBeInTheDocument();
  });
});
