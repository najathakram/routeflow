import * as React from "react";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import {
  acquirePaymentKeyHolder,
  clearPaymentKeyRegistry,
  PAYMENT_STATUS_COPY,
} from "@routeflow/types/payment-submit-key";
import { CustomerRecordPaymentModal } from "@/components/CustomerRecordPaymentModal";
import { planReady, previewRoute } from "@/test-utils/payment-preview-fake";
import FinancePaymentsPage from "./page";
import { pickPaymentCustomer } from "./pick-customer.helper";

/**
 * SA-824 (lead ruling, MUST 2): the holder scope is WRITER + TARGET, never the surface name. The Payments page
 * dialog and the customer's Record payment dialog hit the same writer (POST /invoices/payments/record) for the
 * same customer, so an unknown outcome on one blocks a new key on the other, in both directions. The Payments
 * page resolves its scope when the customer is chosen, and cannot change the customer mid-attempt.
 */
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/payments",
  useSearchParams: () => new URLSearchParams(),
}));
const mockPost = jest.fn();
const mockGet = jest.fn();
const mockResolve = jest.fn();
const mockPreview = jest.fn(previewRoute(() => [])); // W-1503 A5: the customer dialog's plan
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    post: (url: string, ...a: unknown[]) =>
      url.includes("/payments/by-key/")
        ? mockResolve(url, ...a)
        : url === "/invoices/payments/preview"
          ? mockPreview(url, ...a)
          : mockPost(url, ...a),
  },
}));

const httpErr = (status: number) =>
  Object.assign(new Error("RAW SERVER TEXT"), { response: { status, data: {} } });
const list = { data: { data: [], meta: { total: 0, page: 1, limit: 25, totalPages: 1 } } };
const routes = async (url: string) => {
  if (url.startsWith("/customers")) {
    return {
      data: {
        data: [
          { id: "cust-1", businessName: "Acme Foods" },
          { id: "cust-2", businessName: "Beta Foods" },
        ],
        meta: {},
      },
    };
  }
  return list;
};
const save = () => fireEvent.click(screen.getByRole("button", { name: /^Save as paid$/i }));
const checkBtn = () => screen.queryByRole("button", { name: "Check payment status" });
const amountField = () => screen.getAllByPlaceholderText("0.00")[0];

async function openPaymentsPage(customer = "cust-1", { planned = true } = {}) {
  const view = renderWithProviders(<FinancePaymentsPage />);
  fireEvent.click(screen.getAllByRole("button", { name: /Record payment/i })[0]);
  await pickPaymentCustomer(customer === "cust-2" ? "Beta Foods" : "Acme Foods");
  fireEvent.change(amountField(), { target: { value: "50" } });
  if (planned) await planReady(); // W-1503 A5c: the page's dialog saves only the plan of what is typed
  return view;
}

describe("one payment target, one holder, whichever dialog is open (SA-824)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearPaymentKeyRegistry();
    mockGet.mockImplementation(routes);
    mockResolve.mockResolvedValue({ data: {} });
  });

  it("unknown on the Payments page blocks a new key in the customer's dialog for the same customer", async () => {
    mockPost.mockRejectedValueOnce(httpErr(503));
    const page = await openPaymentsPage();
    save();
    await screen.findByRole("button", { name: "Check payment status" });
    expect(mockPost).toHaveBeenCalledTimes(1);
    page.unmount();
    renderWithProviders(<CustomerRecordPaymentModal customerId="cust-1" onClose={jest.fn()} />);
    fireEvent.change(amountField(), { target: { value: "50" } });
    expect(checkBtn()).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Save as paid$/i })).toBeDisabled();
    save();
    await Promise.resolve();
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it("unknown in the customer's dialog blocks a new key on the Payments page for the same customer", async () => {
    mockPost.mockRejectedValueOnce(httpErr(503));
    const modal = renderWithProviders(
      <CustomerRecordPaymentModal customerId="cust-1" onClose={jest.fn()} />,
    );
    fireEvent.change(amountField(), { target: { value: "50" } });
    await planReady();
    save();
    await screen.findByRole("button", { name: "Check payment status" });
    modal.unmount();
    await openPaymentsPage("cust-1", { planned: false }); // Save stays off: no plan wait
    expect(checkBtn()).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Save as paid$/i })).toBeDisabled();
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it("a different customer is an independent target", async () => {
    mockPost.mockRejectedValueOnce(httpErr(503));
    const page = await openPaymentsPage("cust-1");
    save();
    await screen.findByRole("button", { name: "Check payment status" });
    page.unmount();
    renderWithProviders(<CustomerRecordPaymentModal customerId="cust-2" onClose={jest.fn()} />);
    expect(checkBtn()).toBeNull();
  });

  it("no holder is minted before a customer is chosen: Save without one sends nothing", async () => {
    renderWithProviders(<FinancePaymentsPage />);
    fireEvent.click(screen.getAllByRole("button", { name: /Record payment/i })[0]);
    await screen.findByLabelText("Search customers");
    fireEvent.change(amountField(), { target: { value: "50" } });
    save();
    await Promise.resolve();
    expect(mockPost).not.toHaveBeenCalled();
    expect(acquirePaymentKeyHolder("standalone:cust-1").peek()).toBeNull();
    expect(acquirePaymentKeyHolder("standalone:payments-page").peek()).toBeNull();
  });

  it("changing the customer while the outcome is unknown is blocked, with a fixed reason", async () => {
    mockPost.mockRejectedValueOnce(httpErr(503));
    await openPaymentsPage("cust-1");
    save();
    await screen.findByRole("button", { name: "Check payment status" });
    const change = screen.getByRole("button", { name: "Change customer" });
    expect(change).toBeDisabled();
    expect(screen.getByText(PAYMENT_STATUS_COPY.customerLocked)).toBeTruthy();
    fireEvent.click(change);
    expect(screen.getByText("Acme Foods")).toBeTruthy();
    expect(screen.queryByLabelText("Search customers")).toBeNull();
    expect(checkBtn()).toBeTruthy();
  });

  it("changing the customer while a request is in flight is blocked", async () => {
    let finish!: (v: unknown) => void;
    mockPost.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    await openPaymentsPage("cust-1");
    save();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "Change customer" })).toBeDisabled();
    await act(async () => {
      finish({ data: { payments: [{ id: "p1" }] } });
    });
  });

  it("after the check resolves (released), the customer can be changed again", async () => {
    mockPost.mockRejectedValueOnce(httpErr(503));
    await openPaymentsPage("cust-1");
    save();
    await screen.findByRole("button", { name: "Check payment status" });
    mockResolve.mockResolvedValue({ data: { state: "tombstoned" } });
    fireEvent.click(checkBtn()!);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Change customer" })).not.toBeDisabled(),
    );
  });
});
