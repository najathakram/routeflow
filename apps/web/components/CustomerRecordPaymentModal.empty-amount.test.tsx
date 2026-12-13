import * as React from "react";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { planReady, previewRoute } from "@/test-utils/payment-preview-fake";
import { CustomerRecordPaymentModal } from "./CustomerRecordPaymentModal";

/**
 * W-1987: Save as paid / Save as draft stay disabled until the amount is a number above 0.
 * W-1988: the bank-date help text sits under its field, not squeezed into a half-width column.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
const mockRecord = jest.fn(async (_dto: unknown) => ({ id: "p1" }));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useRecordPaymentStandalone: () => ({ mutateAsync: mockRecord, isPending: false }),
}));
const mockPost = jest.fn(
  previewRoute(() => [
    { id: "a", invoiceNumber: "INV-A", issueDate: "2026-08-01T00:00:00.000Z", balanceDue: 100 },
  ]),
);
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({
      data: {
        data: [
          {
            id: "a",
            invoiceNumber: "INV-A",
            status: "SENT",
            issueDate: "2026-08-01T00:00:00.000Z",
            createdAt: "2026-08-01T00:00:00.000Z",
            balanceDue: 100,
          },
        ],
        meta: {},
      },
    })),
    post: (...a: [string, unknown]) => mockPost(...a),
  },
}));

// The 250 ms debounce and the preview answer have landed, so a disabled button is the guard, not a plan still loading.
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 700))));
const buttons = () => ({
  draft: screen.getByRole("button", { name: "Save as draft" }),
  paid: screen.getByRole("button", { name: "Save as paid" }),
});

describe("CustomerRecordPaymentModal: amount guard (W-1987)", () => {
  beforeEach(() => {
    clearPaymentKeyRegistry();
    mockPost.mockClear();
  });

  it("empty amount disables both save buttons", async () => {
    renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
    await waitFor(() => expect(screen.getAllByRole("row").length).toBeGreaterThan(1));
    const { draft, paid } = buttons();
    expect(draft).toBeDisabled();
    expect(paid).toBeDisabled();
  });

  it.each(["0", "0.001", "0.004", "-5", "abc"])(
    "amount %p keeps both save buttons disabled",
    async (value) => {
      renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
      await waitFor(() => expect(screen.getAllByRole("row").length).toBeGreaterThan(1));
      fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value } });
      await settle();
      const { draft, paid } = buttons();
      expect(draft).toBeDisabled();
      expect(paid).toBeDisabled();
    },
  );

  it("a valid amount enables both", async () => {
    renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
    await waitFor(() => expect(screen.getAllByRole("row").length).toBeGreaterThan(1));
    fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "100" } });
    await planReady();
    const { draft, paid } = buttons();
    expect(draft).toBeEnabled();
    expect(paid).toBeEnabled();
  });
});

describe("CustomerRecordPaymentModal: amount that rounds to cents (W-2077)", () => {
  it.each(["0.005", "0.01"])(
    "amount %p (rounds to 0.01 or more) enables Save as paid",
    async (value) => {
      renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
      await waitFor(() => expect(screen.getAllByRole("row").length).toBeGreaterThan(1));
      fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value } });
      await planReady();
      expect(buttons().paid).toBeEnabled();
    },
  );

  it("saving 0.005 sends the rounded 0.01, never the raw amount", async () => {
    renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
    await waitFor(() => expect(screen.getAllByRole("row").length).toBeGreaterThan(1));
    fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "0.005" } });
    await planReady();
    fireEvent.click(buttons().paid);
    await waitFor(() => expect(mockRecord).toHaveBeenCalled());
    expect(mockRecord.mock.calls[0][0]).toMatchObject({ totalAmount: 0.01 });
  });

  it("a credit overpay (150 on a 100 invoice) still saves as paid", async () => {
    renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
    await waitFor(() => expect(screen.getAllByRole("row").length).toBeGreaterThan(1));
    fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "150" } });
    await planReady();
    expect(buttons().paid).toBeEnabled();
  });
});

describe("CustomerRecordPaymentModal: bank-date help layout (W-1988)", () => {
  it("the help text is not inside the two-column grid cell", () => {
    renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
    const help = screen.getByText(/When the funds actually landed/);
    expect(help.closest(".grid")?.className).not.toMatch(/(^|\s)grid-cols-2(\s|$)/);
  });
});
