import * as React from "react";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { planReady, previewRoute } from "@/test-utils/payment-preview-fake";
import FinancePaymentsPage from "./page";

// W-2078 / W-2077: Save as paid and Save as draft need an amount that rounds to at least 0.01.

const mockRecord = jest.fn(async (_dto: unknown) => ({ id: "p1" }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/payments",
  useSearchParams: () => new URLSearchParams(),
}));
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
const mockPreview = jest.fn(
  previewRoute(() => [
    { id: "inv-1", invoiceNumber: "INV-1", issueDate: "2026-09-01T00:00:00.000Z", balanceDue: 100 },
  ]),
);
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: { data: [], meta: {} } })),
    post: (...a: [string, unknown]) => mockPreview(...a),
  },
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Foods" }] } }),
}));

async function open(amount?: string) {
  renderWithProviders(<FinancePaymentsPage />);
  fireEvent.click(screen.getAllByRole("button", { name: /Record payment/i })[0]);
  fireEvent.change(screen.getByDisplayValue("Select customer…"), { target: { value: "cust-1" } });
  await waitFor(() => expect(screen.getAllByRole("row").length).toBeGreaterThan(1));
  if (amount !== undefined)
    fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: amount } });
}
// The 250 ms debounce and the preview answer have landed, so a disabled button is the guard, not a plan still loading.
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 700))));
const buttons = () => ({
  draft: screen.getByRole("button", { name: "Save as draft" }),
  paid: screen.getByRole("button", { name: "Save as paid" }),
});

describe("finance/payments modal: amount guard (W-2078)", () => {
  it("empty amount disables both save buttons", async () => {
    await open();
    await settle();
    expect(buttons().draft).toBeDisabled();
    expect(buttons().paid).toBeDisabled();
  });

  it.each(["0", "0.001", "0.004", "-5", "abc"])("amount %p keeps both disabled", async (value) => {
    await open(value);
    await settle();
    expect(buttons().draft).toBeDisabled();
    expect(buttons().paid).toBeDisabled();
  });

  it.each(["0.005", "0.01", "100"])("amount %p enables Save as paid", async (value) => {
    await open(value);
    await planReady();
    expect(buttons().paid).toBeEnabled();
  });

  it("saving 0.005 sends the rounded 0.01, never the raw amount", async () => {
    await open("0.005");
    await planReady();
    fireEvent.click(buttons().paid);
    await waitFor(() => expect(mockRecord).toHaveBeenCalled());
    expect(mockRecord.mock.calls[0][0]).toMatchObject({ totalAmount: 0.01 });
  });

  it("a credit overpay (150 on a 100 invoice) still saves as paid", async () => {
    await open("150");
    await planReady();
    expect(buttons().paid).toBeEnabled();
  });
});
