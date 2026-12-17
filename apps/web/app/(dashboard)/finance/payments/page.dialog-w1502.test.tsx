import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { previewRoute } from "@/test-utils/payment-preview-fake";
import FinancePaymentsPage from "./page";
import { pickPaymentCustomer } from "./pick-customer.helper";

// W-2084 + W-2088: Record payment is a real dialog, the customer is found by search, and the optional fields sit
// under "More details".

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/payments",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoicePayments: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 25, totalPages: 1 } },
    isLoading: false,
  }),
  useVoidPayment: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useExportPayments: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useRecordPaymentStandalone: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useUploadPaymentImage: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
const mockPreview = jest.fn(previewRoute(() => []));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: { data: [], meta: {} } })),
    post: (...a: [string, unknown]) => mockPreview(...a),
  },
}));
const mockUseCustomers = jest.fn();
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: (...a: unknown[]) => mockUseCustomers(...a),
}));

const open = () => {
  renderWithProviders(<FinancePaymentsPage />);
  fireEvent.click(screen.getAllByRole("button", { name: /Record payment/i })[0]);
};

describe("Record payment dialog (W-1502)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearPaymentKeyRegistry();
    mockUseCustomers.mockReturnValue({
      data: { data: [{ id: "cust-1", businessName: "Acme Foods" }] },
      isFetching: false,
    });
  });

  it("W-2088: opens as a named dialog", () => {
    open();
    expect(screen.getByRole("dialog", { name: "Record payment" })).toBeInTheDocument();
  });

  it("Escape with the customer list open closes only the list; a second Escape closes the dialog", () => {
    open();
    fireEvent.change(screen.getByLabelText("Search customers"), { target: { value: "Acme" } });
    expect(screen.getByRole("option", { name: /Acme Foods/ })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByLabelText("Search customers"), { key: "Escape" });
    expect(screen.queryByRole("option", { name: /Acme Foods/ })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Record payment" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens with the customer search focused (no scroll jump) and More details does not move focus", () => {
    open();
    expect(screen.getByLabelText("Search customers")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "More details" }));
    expect(screen.getByLabelText("Search customers")).toHaveFocus(); // the toggle moves no focus
  });

  it("a click outside the dialog keeps a half-filled payment open", () => {
    open();
    fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "42" } });
    fireEvent.pointerDown(document.body);
    fireEvent.click(document.body);
    expect(screen.getByRole("dialog", { name: "Record payment" })).toBeInTheDocument();
    expect(screen.getAllByPlaceholderText("0.00")[0]).toHaveValue(42);
  });

  it("W-2084: the optional fields are under More details, closed by default", () => {
    open();
    const toggle = screen.getByRole("button", { name: "More details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const notes = () => screen.getByPlaceholderText("Internal notes…");
    expect(notes()).not.toBeVisible();
    expect(screen.getAllByPlaceholderText("0.00")[1]).not.toBeVisible(); // bank charges
    expect(screen.getAllByPlaceholderText("0.00")[0]).toBeVisible(); // amount received
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(notes()).toBeVisible();
    expect(screen.getAllByPlaceholderText("0.00")[1]).toBeVisible();
  });

  it("W-2084: the customer is found by typing, and the search goes to the server", async () => {
    open();
    expect(screen.queryByRole("option", { name: "Acme Foods" })).toBeNull(); // no list of every customer up front
    await pickPaymentCustomer("Acme");
    await waitFor(() =>
      expect(mockUseCustomers.mock.calls.some(([p]) => p?.search === "Acme")).toBe(true),
    );
    expect(screen.getByText("Acme Foods")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Change customer" }));
    expect(screen.getByLabelText("Search customers")).toBeInTheDocument();
  });
});
