import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { previewRoute } from "@/test-utils/payment-preview-fake";
import { CustomerRecordPaymentModal } from "./CustomerRecordPaymentModal";

/**
 * Row 661 (Ask 1): `focusInvoiceId`. "Mark paid" on the New order Account strip opens this dialog with the amount at ONE
 * invoice's balance. W-1503 A5: a focus is a pinned row ("Set by you"), never a sort key, so the rows stay oldest first
 * and a larger amount spreads around the pin; without SPLIT_PAYMENT_BY_HAND the form pays that one invoice. With no
 * prop the dialog is as before (empty amount, oldest first).
 */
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

const numbers = () =>
  screen
    .getAllByRole("row")
    .slice(1)
    .map((r) => within(r).getAllByRole("cell")[0].textContent);
const applyInputs = () =>
  screen
    .getAllByRole("row")
    .slice(1)
    .map((r) => (within(r).getByRole("spinbutton") as HTMLInputElement).value);

describe("CustomerRecordPaymentModal: focusInvoiceId (row 661)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearPaymentKeyRegistry();
    mockDenied = [];
  });

  it("pins the focused invoice at its balance and starts the amount there; rows stay oldest first", async () => {
    renderWithProviders(
      <CustomerRecordPaymentModal customerId="c1" focusInvoiceId="b" onClose={jest.fn()} />,
    );
    await waitFor(() => expect(applyInputs()).toEqual(["", "200", ""]));
    expect(numbers()).toEqual(["INV-A", "INV-B", "INV-C"]);
    expect((screen.getAllByPlaceholderText("0.00")[0] as HTMLInputElement).value).toBe("200");
    expect(within(screen.getAllByRole("row")[2]).getByText(/set by you/i)).toBeInTheDocument();
  });

  it("the other rows stay editable, and a new amount spreads oldest first (W-2134: the focus only suggested the first amount)", async () => {
    renderWithProviders(
      <CustomerRecordPaymentModal customerId="c1" focusInvoiceId="b" onClose={jest.fn()} />,
    );
    await waitFor(() => expect(applyInputs()).toEqual(["", "200", ""]));
    fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "250" } });
    await waitFor(() => expect(applyInputs()).toEqual(["100", "150", ""]));
    const rows = screen.getAllByRole("row").slice(1);
    fireEvent.change(within(rows[2]).getByRole("spinbutton"), { target: { value: "10" } });
    await waitFor(() => expect(applyInputs()).toEqual(["100", "140", "10"]));
  });

  it("without SPLIT_PAYMENT_BY_HAND a focus pays that one invoice (a scope of one)", async () => {
    mockDenied = ["FINANCE"];
    renderWithProviders(
      <CustomerRecordPaymentModal customerId="c1" focusInvoiceId="b" onClose={jest.fn()} />,
    );
    await waitFor(() => expect(numbers()).toEqual(["INV-B"]));
    await waitFor(() =>
      expect((screen.getAllByPlaceholderText("0.00")[0] as HTMLInputElement).value).toBe("200"),
    );
    expect(mockPreview.mock.calls.at(-1)?.[1]).toMatchObject({ scopeInvoiceIds: ["b"] });
  });

  it("with no focus the dialog is unchanged: oldest first and an empty amount", async () => {
    renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
    await waitFor(() => expect(numbers()).toEqual(["INV-A", "INV-B", "INV-C"]));
    expect((screen.getAllByPlaceholderText("0.00")[0] as HTMLInputElement).value).toBe("");
  });

  it("an unknown focus id is ignored (no amount invented)", async () => {
    renderWithProviders(
      <CustomerRecordPaymentModal customerId="c1" focusInvoiceId="zzz" onClose={jest.fn()} />,
    );
    await waitFor(() => expect(numbers()).toEqual(["INV-A", "INV-B", "INV-C"]));
    expect((screen.getAllByPlaceholderText("0.00")[0] as HTMLInputElement).value).toBe("");
  });

  it("P-30 invoiceIds: only the ticked invoices are offered, oldest first", async () => {
    renderWithProviders(
      <CustomerRecordPaymentModal customerId="c1" invoiceIds={["c", "a"]} onClose={jest.fn()} />,
    );
    await waitFor(() => expect(numbers()).toEqual(["INV-A", "INV-C"]));
    expect(mockPreview.mock.calls.at(-1)?.[1]).toMatchObject({ scopeInvoiceIds: ["c", "a"] });
  });
});
