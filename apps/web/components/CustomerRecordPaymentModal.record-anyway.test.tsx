import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { planReady, previewRoute } from "@/test-utils/payment-preview-fake";
import { CustomerRecordPaymentModal } from "./CustomerRecordPaymentModal";

/**
 * W-2931: the form keeps the focus inside itself, so "Record anyway" must be in the form as well as on the message.
 */
const mockToast = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
let mockRole: string | undefined = "OPERATOR";
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: mockRole } }),
}));
const mockPost = jest.fn();
const mockPreview = jest.fn(previewRoute(() => [])); // W-1503 A5: the form's plan, kept apart from the save
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: { data: [], meta: {} } })),
    post: (url: string, ...a: unknown[]) =>
      url === "/invoices/payments/preview" ? mockPreview(url, ...a) : mockPost(url, ...a),
  },
}));

const SENTENCE =
  "A payment with this reference was already recorded on Oct 1, 2026 for $150.00 (INV-0042).";
const dupError = () =>
  Object.assign(new Error("RAW SERVER TEXT"), {
    response: {
      status: 409,
      data: {
        code: "DUPLICATE_PAYMENT_REF",
        message: "RAW SERVER TEXT",
        existingPayment: {
          id: "pay-1",
          paymentNumber: "PAY-A-0001",
          paidAt: "2026-10-01T12:00:00.000Z",
          amount: 150,
          invoiceId: "inv-1",
          invoiceNumber: "INV-0042",
        },
      },
    },
  });

async function open() {
  renderWithProviders(<CustomerRecordPaymentModal customerId="cust-1" onClose={jest.fn()} />);
  fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "150" } });
  await planReady();
}
const bodyOf = (i: number) => mockPost.mock.calls[i][1] as Record<string, unknown>;
const anyway = () => screen.queryByRole("button", { name: "Record anyway" });

async function tabTo(user: ReturnType<typeof userEvent.setup>, name: string) {
  for (let i = 0; i < 30; i++) {
    await user.tab();
    if (document.activeElement?.textContent === name) return;
  }
  throw new Error(`Tab never reached ${name}`);
}

async function refused() {
  const user = userEvent.setup();
  await open();
  fireEvent.change(screen.getByPlaceholderText("Internal notes…"), {
    target: { value: "at the door" },
  });
  await planReady();
  fireEvent.click(screen.getByRole("button", { name: "Save as paid" }));
  await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
  return user;
}

describe("CustomerRecordPaymentModal: Record anyway from the keyboard (W-2931)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearPaymentKeyRegistry();
    mockRole = "OPERATOR";
  });

  it("Tab reaches it, Enter records once, and what was typed stays", async () => {
    mockPost.mockRejectedValueOnce(dupError()).mockRejectedValueOnce(dupError());
    mockPost.mockReturnValue(new Promise(() => {}));
    const user = await refused();
    await tabTo(user, "Record anyway");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(2)); // one message per refusal
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(bodyOf(1)).toMatchObject({ recordAnyway: true, totalAmount: 150, notes: "at the door" });
    await tabTo(user, "Record anyway");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(3));
    mockToast.mock.calls[0][0].action.onClick(); // the message's own button, pressed while it records
    await new Promise((r) => setTimeout(r, 0));
    expect(mockPost).toHaveBeenCalledTimes(3); // nothing more is sent
    expect(anyway()).toBeNull(); // gone while it records, so a second Enter adds nothing
    expect(screen.getAllByPlaceholderText("0.00")[0]).toHaveValue(150);
  });

  it("is not offered to a role that may not", async () => {
    mockRole = "CUSTOMER";
    mockPost.mockRejectedValueOnce(dupError());
    await refused();
    expect(anyway()).toBeNull();
  });
});
