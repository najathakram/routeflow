import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { planReady, previewRoute } from "@/test-utils/payment-preview-fake";
import FinancePaymentsPage from "./page";
import { pickPaymentCustomer } from "./pick-customer.helper";

/** W-2937: an old "Possible duplicate payment" message never records the money a second time. */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/payments",
  useSearchParams: () => new URLSearchParams(),
}));
const mockPost = jest.fn();
const mockPreview = jest.fn(previewRoute(() => []));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async (url: string) =>
      url.startsWith("/customers")
        ? {
            data: {
              data: [
                { id: "cust-1", businessName: "Acme Foods" },
                { id: "cust-2", businessName: "Beta Foods" },
              ],
              meta: {},
            },
          }
        : { data: { data: [], meta: { total: 0, page: 1, limit: 25, totalPages: 1 } } },
    ),
    post: (url: string, ...a: unknown[]) =>
      url === "/invoices/payments/preview" ? mockPreview(url, ...a) : mockPost(url, ...a),
  },
}));

const dupError = () =>
  Object.assign(new Error("x"), {
    response: {
      status: 409,
      data: {
        code: "DUPLICATE_PAYMENT_REF",
        existingPayment: { id: "p1", paidAt: "2026-10-01T12:00:00.000Z", amount: 50 },
      },
    },
  });
const saved = { data: { payments: [], paymentGroupId: "g" } };
const messageButtons = () =>
  screen.queryAllByRole("button", { name: "Record anyway", hidden: true });
const reference = () => screen.getByPlaceholderText("Transaction ID…");
const settle = () => new Promise((r) => setTimeout(r, 200));
const pressAll = async () => {
  messageButtons().forEach((b) => fireEvent.click(b));
  await settle();
};

async function fillAndRefuse() {
  fireEvent.click(screen.getAllByRole("button", { name: /Record payment/i })[0]!);
  await pickPaymentCustomer();
  fireEvent.change(screen.getAllByPlaceholderText("0.00")[0]!, { target: { value: "50" } });
  fireEvent.change(reference(), { target: { value: "R-1" } });
  await planReady();
  const sent = mockPost.mock.calls.length;
  mockPost.mockRejectedValueOnce(dupError());
  fireEvent.click(screen.getByRole("button", { name: "Save as paid" }));
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(sent + 1));
  await waitFor(() => expect(messageButtons().length).toBeGreaterThan(0));
}

async function refused() {
  renderWithProviders(<FinancePaymentsPage />);
  await fillAndRefuse();
}

describe("finance/payments: the old duplicate message (W-2937)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPost.mockReset();
    clearPaymentKeyRegistry();
    seedSession("OPERATOR");
  });
  afterEach(() => seedSession(null));

  it("Cancel, refused again, press every button left: one payment", async () => {
    await refused();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await fillAndRefuse();
    mockPost.mockResolvedValue(saved);
    await pressAll();
    expect(mockPost).toHaveBeenCalledTimes(3); // two refused, one saved
    expect(mockPost.mock.calls[2]![1]).toEqual({
      ...mockPost.mock.calls[1]![1],
      recordAnyway: true,
    });
  });

  it("a new reference saved: the old message records nothing", async () => {
    await refused();
    mockPost.mockResolvedValue(saved);
    fireEvent.change(reference(), { target: { value: "R-2" } });
    await planReady();
    fireEvent.click(screen.getByRole("button", { name: "Save as paid" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await pressAll();
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it("after Cancel the message's button still records once", async () => {
    await refused();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    mockPost.mockResolvedValue(saved);
    const old = messageButtons()[0]!;
    fireEvent.click(old);
    fireEvent.click(old);
    await settle();
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  /** The form keeps the amount and the reference; only the customer is changed. */
  async function changeTo(name: string) {
    fireEvent.click(screen.getByRole("button", { name: "Change customer" }));
    await pickPaymentCustomer(name);
    await planReady();
  }
  const save = () => fireEvent.click(screen.getByRole("button", { name: "Save as paid" }));
  async function refuseAgain() {
    const sent = mockPost.mock.calls.length;
    mockPost.mockRejectedValueOnce(dupError());
    save();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(sent + 1));
    await settle();
  }

  it("changed to another customer and saved: the first message records nothing", async () => {
    await refused();
    await changeTo("Beta Foods");
    mockPost.mockResolvedValue(saved);
    save();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await pressAll();
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[1]![1]).toMatchObject({ customerId: "cust-2" });
  });

  it("the other customer refused too: one message, which records once, for them", async () => {
    await refused();
    await changeTo("Beta Foods");
    await refuseAgain();
    expect(messageButtons()).toHaveLength(1);
    mockPost.mockResolvedValue(saved);
    await pressAll();
    expect(mockPost).toHaveBeenCalledTimes(3);
    expect(mockPost.mock.calls[2]![1]).toMatchObject({ customerId: "cust-2", recordAnyway: true });
  });

  it("back to the first customer and saved again: the warning returns and sends once", async () => {
    await refused();
    await changeTo("Beta Foods");
    await changeTo("Acme Foods");
    await refuseAgain();
    expect(messageButtons()).toHaveLength(1);
    mockPost.mockResolvedValue(saved);
    await pressAll();
    expect(mockPost).toHaveBeenCalledTimes(3);
    expect(mockPost.mock.calls[2]![1]).toMatchObject({ customerId: "cust-1", recordAnyway: true });
  });
});
