import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { previewRoute } from "@/test-utils/payment-preview-fake";
import { CustomerRecordPaymentModal } from "./CustomerRecordPaymentModal";

/** W-2858: `start` is what was already typed on the invoice's own form; the rest of that one invoice is credit. */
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

const start = {
  amount: "250.00",
  method: "CHECK" as const,
  paidAt: "2026-10-05",
  settledAt: "2026-10-07",
  reference: "",
  notes: "Paid at the door",
  check: { checkNumber: "4411", bankName: "Acme Bank", checkDate: "2026-10-04" },
  file: new File(["x"], "check.png", { type: "image/png" }),
};
const render = (from: object = start) =>
  renderWithProviders(
    <CustomerRecordPaymentModal
      customerId="c1"
      focusInvoiceId="b"
      invoiceIds={["b"]}
      start={from as typeof start}
      onClose={jest.fn()}
    />,
  );

describe("CustomerRecordPaymentModal: starting values (W-2858)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearPaymentKeyRegistry();
    mockDenied = [];
  });

  it.each([[[] as string[]], [["FINANCE"]]])(
    "keeps the typed amount, pays only that invoice and leaves the rest as credit (denied %p)",
    async (denied) => {
      mockDenied = denied;
      render();
      await waitFor(() => expect(screen.getAllByRole("row")).toHaveLength(2));
      await waitFor(() => expect(last()).toMatchObject({ totalAmount: 250 }));
      expect(amount()).toBe("250.00");
      expect(last()).toMatchObject({ scopeInvoiceIds: ["b"] });
      const plan = (await mockPreview.mock.results.at(-1)!.value).data;
      expect(plan.excess).toBe(50);
    },
  );

  it("nothing is typed twice: every value and the photo are on the form and in the save", async () => {
    mockPost.mockResolvedValue({ data: { payments: [] } });
    render();
    for (const value of ["2026-10-05", "2026-10-07", "Paid at the door", "4411", "Acme Bank"])
      expect(screen.getByDisplayValue(value)).toBeInTheDocument();
    expect(screen.getByDisplayValue("2026-10-04")).toBeInTheDocument();
    expect(screen.getByLabelText("Payment method *")).toHaveValue("CHECK");
    expect(screen.getByText("check.png")).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save as paid" });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect(mockPost.mock.calls[0][0]).toBe("/invoices/payments/record");
    expect(mockPost.mock.calls[0][1]).toMatchObject({
      customerId: "c1",
      totalAmount: 250,
      method: "CHECK",
      paidAt: "2026-10-05",
      settledAt: "2026-10-07",
      checkNumber: "4411",
      bankName: "Acme Bank",
      checkDate: "2026-10-04",
      notes: "Paid at the door",
      status: "PAID",
      allocations: [{ invoiceId: "b", amount: 200, seenBalance: 200 }],
      scopeInvoiceIds: ["b"],
    });
  });

  it("keeps a typed reference and a method the person picked", () => {
    render({ ...start, method: "ZELLE", reference: "Z-77", check: undefined, file: null });
    expect(screen.getByLabelText("Payment method *")).toHaveValue("ZELLE");
    expect(screen.getByDisplayValue("Z-77")).toBeInTheDocument();
  });
});
