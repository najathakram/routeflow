import * as React from "react";
import { fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/** W-2858: the invoice form swaps to the customer payment form, carrying the amount. */
const mockCustomerForm = jest.fn();
jest.mock("@/components/CustomerRecordPaymentModal", () => ({
  CustomerRecordPaymentModal: (props: Record<string, unknown>) => {
    mockCustomerForm(props);
    return <div data-testid="customer-payment-form" />;
  },
}));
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

describe("invoices/[id]: paying more than is owed (W-2858)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStatus = "SENT";
    mockReadOnly = false;
    mockWalkIn = false;
    mockPaid = "0.00";
    mockCredit = 0;
    mockAdvance = 0;
    seedSession("OPERATOR");
  });
  afterEach(() => seedSession(null));

  it("swaps to the customer form on this invoice, with what was typed", () => {
    typeMore();
    fireEvent.click(screen.getByRole("button", { name: KEEP }));
    expect(screen.getByTestId("customer-payment-form")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockCustomerForm.mock.calls.at(-1)[0]).toMatchObject({
      customerId: "c1",
      customerName: "Acme Foods",
      focusInvoiceId: "inv-1",
      invoiceIds: ["inv-1"],
      start: { amount: "100", method: "ACH", file: null },
    });
  });

  it("offers no button for a walk-in: the server keeps no credit there", () => {
    mockWalkIn = true;
    typeMore();
    expect(screen.getByText("This is more than the $69.00 owed.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: KEEP })).not.toBeInTheDocument();
  });
});

describe("invoices/[id]: the banner after credit (W-2861)", () => {
  beforeEach(() => {
    mockStatus = "PARTIAL";
    mockPaid = "0.00";
    mockCredit = 0;
    mockAdvance = 0;
    seedSession("OPERATOR");
  });
  afterEach(() => seedSession(null));
  const banner = () => {
    renderWithProviders(<InvoiceDetailPage />);
    return screen.getByTestId("whats-next-banner");
  };

  it("credit alone is not a payment", () => {
    mockCredit = 38;
    expect(banner()).toHaveTextContent("Credit applied.");
  });

  it.each([
    ["money and credit", "10.00", 28, 0],
    ["an applied advance, which is money the customer paid earlier", "0.00", 18, 20],
  ])("%s keeps the payment words", (_name, paid, credit, advance) => {
    mockPaid = paid;
    mockCredit = credit;
    mockAdvance = advance;
    expect(banner()).toHaveTextContent("Partial payment received.");
  });
});
