import * as React from "react";
import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * B1660 PR-3c: "Give credit" on the invoice opens the New credit memo form with this customer and this invoice set.
 * A write, so a read-only workspace gets it disabled; not offered on a void or draft invoice, or when no mode is allowed.
 */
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
jest.mock("@/lib/api/tobacco", () => ({
  ...jest.requireActual("@/lib/api/tobacco"),
  useHasAddon: () => true,
}));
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
        paidAmount: "0.00",
        balanceDue: mockStatus === "PAID" ? "0.00" : "107.00",
        issueDate: "2026-09-01T00:00:00.000Z",
        customerId: "c1",
        customer: { id: "c1", businessName: "Acme Foods" },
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

describe("invoices/[id]: Give credit (B1660 PR-3c)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStatus = "SENT";
    mockReadOnly = false;
    mockModes = { products: true, amount: true };
    seedSession("OPERATOR");
  });
  afterEach(() => seedSession(null));

  it("the page's two warning dialogs do not share a key (W-3185)", () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    renderWithProviders(<InvoiceDetailPage />);
    const said = errors.mock.calls.map((c) => String(c[0]));
    errors.mockRestore();
    expect(said.filter((e) => e.includes("same key"))).toEqual([]);
  });

  it("opens the form with the customer and this invoice set", () => {
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.queryByTestId("memo-form")).not.toBeInTheDocument();
    // behind More options at every width (W-1870 r2); still mounted
    fireEvent.click(screen.getByRole("button", { name: "Give credit", hidden: true }));
    expect(screen.getByTestId("memo-form")).toBeInTheDocument();
    const props = mockFormProps.mock.calls[mockFormProps.mock.calls.length - 1][0];
    expect(props.customer).toMatchObject({ id: "c1", businessName: "Acme Foods" });
    expect(props.invoice).toEqual({
      id: "inv-1",
      invoiceNumber: "INV-0014",
      orderId: "o1",
      status: "SENT",
    });
  });

  it("offers Record return in the first menu, off while read-only (W-3140)", async () => {
    mockReadOnly = true;
    seedSession("TENANT_ADMIN"); // no permissions read; the plan read is what it waits for
    renderWithProviders(<InvoiceDetailPage />);
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    const item = await screen.findByRole("menuitem", { name: /Record return/ });
    expect(item).toHaveAttribute("data-disabled");
  });

  it("is disabled while the workspace is read-only", () => {
    mockReadOnly = true;
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByRole("button", { name: "Give credit", hidden: true })).toBeDisabled();
  });

  it("is not offered on a void, draft or written-off invoice, or when neither mode is allowed", () => {
    for (const status of ["VOID", "DRAFT", "WRITTEN_OFF"]) {
      mockStatus = status;
      const { unmount } = renderWithProviders(<InvoiceDetailPage />);
      expect(
        screen.queryByRole("button", { name: "Give credit", hidden: true }),
      ).not.toBeInTheDocument();
      unmount();
    }
    mockStatus = "SENT";
    mockModes = { products: false, amount: false };
    renderWithProviders(<InvoiceDetailPage />);
    expect(
      screen.queryByRole("button", { name: "Give credit", hidden: true }),
    ).not.toBeInTheDocument();
  });
});
