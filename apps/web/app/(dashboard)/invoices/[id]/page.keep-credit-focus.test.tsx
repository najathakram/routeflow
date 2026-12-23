import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/** W-2858 F1: the customer form takes the focus, keeps it and gives it back to the invoice's Record payment. */
let mockWalkIn = false;
let mockPaid = "0.00";
let mockCredit = 0;
let mockAdvance = 0;
const mockFormProps = jest.fn();
let mockModes = { products: true, amount: true };
jest.mock("../../credit-notes/_components/CreditMemoForm", () => ({
  CreditMemoForm: (props: { open: boolean }) => {
    mockFormProps(props);
    return props.open ? <div data-testid="memo-form" /> : null;
  },
  useCreditMemoModes: () => mockModes,
}));
const mockWriteOff = jest.fn();
let mockStatus = "SENT";
let mockReadOnly = false;
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/read-only-gate", () => ({
  ...jest.requireActual("@/lib/read-only-gate"),
  useReadOnlyGate: () => ({ readOnly: mockReadOnly, line: null, hintId: "ro-line" }),
}));
jest.mock("@/lib/api/invoices", () => {
  const actual = jest.requireActual("@/lib/api/invoices");
  const idle = () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isPending: false,
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
  });
  const hooks: Record<string, unknown> = {};
  for (const key of Object.keys(actual)) {
    if (/^use[A-Z]/.test(key)) hooks[key] = idle;
  }
  return {
    ...actual,
    ...hooks,
    useWriteOffInvoice: () => ({ mutate: mockWriteOff, isPending: false }),
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0014",
        status: mockStatus,
        total: "107.00",
        paidAmount: mockPaid,
        creditApplied: mockCredit,
        advanceApplied: mockAdvance,
        balanceDue: "69.00",
        issueDate: "2026-09-01T00:00:00.000Z",
        customerId: "c1",
        customer: { id: "c1", businessName: "Acme Foods", isWalkIn: mockWalkIn },
        items: [],
        payments: [],
        orderId: "o1",
      },
      isLoading: false,
      isError: false,
    }),
  };
});
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useUnapplyCreditNote: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomerAdvancePayments: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/use-duplicate-invoice-action", () => ({
  useDuplicateInvoiceAction: () => ({ duplicate: jest.fn() }),
}));

const KEEP = "Record it and keep the rest as credit";
function typeMore() {
  renderWithProviders(<InvoiceDetailPage />);
  fireEvent.click(screen.getAllByRole("button", { name: "Record payment" })[0]);
  const form = screen.getByRole("dialog");
  fireEvent.change(within(form).getByPlaceholderText("0.00"), { target: { value: "100" } });
}

describe("invoices/[id]: focus after keeping the rest as credit (W-2858)", () => {
  beforeEach(() => seedSession("OPERATOR"));
  afterEach(() => seedSession(null));

  it("starts in Amount Received and returns to Record payment", async () => {
    typeMore();
    fireEvent.click(screen.getByRole("button", { name: KEEP }));
    const form = screen.getByRole("dialog", { name: /^Record payment — Acme Foods/ });
    await waitFor(() => expect(within(form).getAllByPlaceholderText("0.00")[0]).toHaveFocus());
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const bar = screen.getByTestId("invoice-action-bar");
    await waitFor(() =>
      expect(within(bar).getByRole("button", { name: "Record payment" })).toHaveFocus(),
    );
  });
});
