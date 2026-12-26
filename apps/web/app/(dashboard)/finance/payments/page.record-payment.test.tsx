import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { planReady, previewRoute } from "@/test-utils/payment-preview-fake";
import FinancePaymentsPage from "./page";
import { pickPaymentCustomer } from "./pick-customer.helper";

// REG-B1002 / REG-B838: the finance/payments "Record Payment" modal never lets an allocation pass the invoice's
// balance, never saves amounts set above what was received, and never shows the server's raw `message` in its
// failure toast. Since W-1503 A5c the table is the server's plan (the same PaymentPlanTable as the customer form):
// the over-total refusal is the planner's PINS_OVER_TOTAL, not a sum on the screen.

const recordMutateAsync = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/payments",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }), // SPLIT_PAYMENT_BY_HAND: amounts can be typed
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoicePayments: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 25, totalPages: 1 } },
    isLoading: false,
  }),
  useVoidPayment: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useExportPayments: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useRecordPaymentStandalone: () => ({ mutateAsync: recordMutateAsync, isPending: false }),
  useUploadPaymentImage: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
const mockPreview = jest.fn(
  previewRoute(() => [
    { id: "inv-1", invoiceNumber: "INV-1", issueDate: "2026-09-01T00:00:00.000Z", balanceDue: 100 },
  ]),
);
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async (_url: string, cfg?: { params?: { customerId?: string } }) => ({
      data: { data: [], meta: {}, lastMethod: cfg?.params?.customerId ? "ZELLE" : undefined },
    })),
    post: (...a: [string, unknown]) => mockPreview(...a),
  },
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Foods" }] } }),
}));

async function openModalWithCustomer() {
  renderWithProviders(<FinancePaymentsPage />);
  fireEvent.click(screen.getAllByRole("button", { name: /Record payment/i })[0]);
  await pickPaymentCustomer();
}
const typeTotal = (v: string) =>
  fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: v } });
const rowInput = async () =>
  within(await screen.findByRole("row", { name: /INV-1/ })).getByRole(
    "spinbutton",
  ) as HTMLInputElement;

describe("finance/payments RecordPaymentModal — over-allocation guards (REG-B1002, REG-B838)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearPaymentKeyRegistry();
  });

  it("W-2957: the method moves to the customer's last one when the customer is picked", async () => {
    renderWithProviders(<FinancePaymentsPage />);
    fireEvent.click(screen.getAllByRole("button", { name: /Record payment/i })[0]);
    const method = () => screen.getByLabelText("Payment method *") as HTMLSelectElement;
    expect(method().value).toBe("CASH");
    await pickPaymentCustomer();
    await waitFor(() => expect(method().value).toBe("ZELLE"));
  });

  it("clamps an allocation typed past the invoice's balance down to the balance", async () => {
    await openModalWithCustomer();
    fireEvent.change(await rowInput(), { target: { value: "500" } });
    // The invoice's balance is 100: a typed 500 never stands.
    expect((await rowInput()).value).toBe("100");
  });

  it("W-2134: a cleared field stays empty while typing 500 (clamped to the balance), and an empty field returns to auto on blur", async () => {
    await openModalWithCustomer();
    typeTotal("100");
    const field = await rowInput();
    await waitFor(() => expect(field.value).toBe("100"));
    fireEvent.change(field, { target: { value: "" } });
    await new Promise((r) => setTimeout(r, 400));
    expect(field.value).toBe("");
    fireEvent.change(field, { target: { value: "5" } });
    fireEvent.change(field, { target: { value: "50" } });
    expect(field.value).toBe("50");
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.blur(field);
    await waitFor(() => expect(field.value).toBe("100"));
    expect(screen.queryByText(/set by you/i)).toBeNull();
  });

  it("blocks Save when the amounts set add up to more than the amount received", async () => {
    await openModalWithCustomer();
    typeTotal("50");
    fireEvent.change(await rowInput(), { target: { value: "80" } });

    expect(
      await screen.findByText(/amounts you set add up to more than the amount received/),
    ).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save as paid" });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(recordMutateAsync).not.toHaveBeenCalled();
  });

  it("shows fixed copy, never the server's raw message, when recording fails", async () => {
    recordMutateAsync.mockRejectedValue({
      response: { status: 500, data: { message: "RAW-SERVER-TEXT prisma blew up" } },
    });
    await openModalWithCustomer();
    typeTotal("50");
    await planReady();
    fireEvent.click(screen.getByRole("button", { name: "Save as paid" }));

    await waitFor(() => expect(screen.getByText("Failed to record payment")).toBeInTheDocument());
    expect(screen.queryByText(/RAW-SERVER-TEXT/)).not.toBeInTheDocument();
  });
});
