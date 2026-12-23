import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { previewRoute } from "@/test-utils/payment-preview-fake";
import { CustomerRecordPaymentModal } from "./CustomerRecordPaymentModal";

/** W-2858: `startAmount` is the figure already typed on the invoice; the rest of that one invoice is credit. */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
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
const mockPost = jest.fn();
const open = (id: string, n: string, issued: string, balanceDue: number) => ({
  id,
  invoiceNumber: n,
  status: "SENT",
  issueDate: `${issued}T00:00:00.000Z`,
  createdAt: `${issued}T00:00:00.000Z`,
  balanceDue,
});
const mockOpen = [
  open("a", "INV-A", "2026-08-01", 100),
  open("b", "INV-B", "2026-09-01", 200),
  open("c", "INV-C", "2026-10-01", 50),
];
const mockPreview = jest.fn(previewRoute(() => mockOpen)); // W-1503 A5: the server's plan
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: { data: mockOpen, meta: {} } })),
    post: (url: string, ...a: unknown[]) =>
      url === "/invoices/payments/preview" ? mockPreview(url, ...a) : mockPost(url, ...a),
  },
}));

const amount = () => (screen.getAllByPlaceholderText("0.00")[0] as HTMLInputElement).value;
const last = () => mockPreview.mock.calls.at(-1)?.[1] as Record<string, unknown>;

describe("CustomerRecordPaymentModal: startAmount (W-2858)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearPaymentKeyRegistry();
    mockDenied = [];
  });

  it.each([[[] as string[]], [["FINANCE"]]])(
    "keeps the typed amount, pays only that invoice and leaves the rest as credit (denied %p)",
    async (denied) => {
      mockDenied = denied;
      renderWithProviders(
        <CustomerRecordPaymentModal
          customerId="c1"
          focusInvoiceId="b"
          invoiceIds={["b"]}
          startAmount="250.00"
          onClose={jest.fn()}
        />,
      );
      await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(2));
      await waitFor(() => expect(last()).toMatchObject({ totalAmount: 250 }));
      expect(amount()).toBe("250.00");
      expect(last()).toMatchObject({ scopeInvoiceIds: ["b"] });
      const plan = (await mockPreview.mock.results.at(-1)!.value).data;
      expect(plan.excess).toBe(50);
    },
  );
});
