import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { postWithPreview, type FakeOpenInvoice } from "@/test-utils/payment-preview-fake";
import { CustomerRecordPaymentModal } from "./CustomerRecordPaymentModal";

/**
 * W-1474 R4w PR-1: the customer payment form opens on the business's default method, offers only its enabled
 * methods, and sends a check's number, bank and date (the check number replaces the reference).
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
const mockRecord = jest.fn();
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async (url: string, cfg?: { params?: { customerId?: string } }) =>
      url === "/invoices/payments/methods"
        ? {
            data: {
              methods: ["CASH", "CHECK", "OTHER"],
              defaultMethod: "CHECK",
              lastMethod: cfg?.params?.customerId === "paid-cash" ? "CASH" : null,
            },
          }
        : { data: { data: [], meta: {} } },
    ),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));

const open: FakeOpenInvoice[] = [
  { id: "a", invoiceNumber: "INV-A", issueDate: "2026-08-01T00:00:00.000Z", balanceDue: 100 },
];

beforeEach(() => {
  jest.clearAllMocks();
  clearPaymentKeyRegistry();
  mockRecord.mockResolvedValue({
    data: { payments: [{ id: "p1" }], paymentGroupId: "g1", excess: 0 },
  });
  mockPost.mockImplementation(postWithPreview(() => open, mockRecord));
});

describe("CustomerRecordPaymentModal method picker (W-1474 R4w)", () => {
  it("opens on the default, lists only enabled methods, and sends the check fields", async () => {
    renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
    const select = screen.getByLabelText("Payment method *") as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("CHECK"));
    expect(Array.from(select.options).map((o) => o.text)).toEqual(["Cash", "Check", "Other"]);

    fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText("Check number"), { target: { value: "1042" } });
    fireEvent.change(screen.getByLabelText("Bank"), { target: { value: "First Bank" } });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /save as paid/i })).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: /save as paid/i }));
    await waitFor(() => expect(mockRecord).toHaveBeenCalled());
    const body = mockRecord.mock.calls[0][1];
    expect(body).toMatchObject({ method: "CHECK", checkNumber: "1042", bankName: "First Bank" });
    expect(body.reference).toBeUndefined();
    expect(screen.queryByText("Reference #")).toBeNull();
  });

  it("W-2957: opens on the customer's last method; a method carried from another form stays", async () => {
    const start = { method: "OTHER", amount: "5", paidAt: "2026-11-01", settledAt: "" } as const;
    const { unmount } = renderWithProviders(
      <CustomerRecordPaymentModal customerId="paid-cash" onClose={jest.fn()} />,
    );
    const value = () => (screen.getByLabelText("Payment method *") as HTMLSelectElement).value;
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));
    await waitFor(() => expect(value()).toBe("CASH"));
    unmount();
    renderWithProviders(
      <CustomerRecordPaymentModal
        customerId="paid-cash"
        start={{ ...start, reference: "", notes: "" }}
        onClose={jest.fn()}
      />,
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(value()).toBe("OTHER");
  });
});
