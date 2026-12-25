import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import FinanceReportsPage from "./page";

/** W-2937: an old "Possible duplicate payment" message never records the money a second time. */
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("report=ledger"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/reports",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: true, loading: false }),
}));
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: jest.fn((url: string) =>
      Promise.resolve({
        data:
          url === "/bookkeeping/transactions"
            ? {
                data: [
                  {
                    id: "tx-1",
                    customerId: "c-1",
                    customer: { id: "c-1", businessName: "Acme Foods" },
                    status: "UNPAID",
                    totalOwed: 100,
                    totalPaid: 0,
                    createdAt: "2026-10-01T00:00:00.000Z",
                  },
                ],
                meta: { total: 1, page: 1, limit: 20, totalPages: 1 },
              }
            : url === "/invoices/payments/methods"
              ? { lastMethod: "CHECK" }
              : [],
      }),
    ),
    post: (...a: unknown[]) => mockPost(...a),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

const dupError = () =>
  Object.assign(new Error("x"), {
    response: {
      status: 409,
      data: {
        code: "DUPLICATE_PAYMENT_REF",
        existingPayment: { id: "p1", paidAt: "2026-10-01T12:00:00.000Z", amount: 40 },
      },
    },
  });
const messageButtons = () =>
  screen.queryAllByRole("button", { name: "Record anyway", hidden: true });
const reference = () => screen.getByPlaceholderText("Check #, transaction ID...");
const record = () => fireEvent.click(screen.getByRole("button", { name: "Record" }));
const settle = () => new Promise((r) => setTimeout(r, 200));
const pressAll = async () => {
  messageButtons().forEach((b) => fireEvent.click(b));
  await settle();
};

async function fillAndRefuse() {
  fireEvent.click(await screen.findByRole("button", { name: "Record payment" }));
  fireEvent.change(screen.getByDisplayValue("100.00"), { target: { value: "40" } });
  fireEvent.change(reference(), { target: { value: "R-1" } });
  const sent = mockPost.mock.calls.length;
  mockPost.mockRejectedValueOnce(dupError());
  record();
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(sent + 1));
  await waitFor(() => expect(messageButtons().length).toBeGreaterThan(0));
}

async function refused() {
  renderWithProviders(<FinanceReportsPage />);
  await fillAndRefuse();
}

describe("finance/reports Ledger: the old duplicate message (W-2937)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPost.mockReset();
    seedSession("OPERATOR");
  });
  afterEach(() => seedSession(null));

  it("W-2957: the form starts on the customer's last method and sends it", async () => {
    renderWithProviders(<FinanceReportsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Record payment" }));
    await waitFor(() => expect(screen.getByDisplayValue("Check")).toBeInTheDocument());
    mockPost.mockResolvedValue({ data: {} });
    record();
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect(mockPost.mock.calls[0]![1]).toMatchObject({ method: "CHECK" });
  });

  it("Cancel, refused again, press every button left: one payment", async () => {
    await refused();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await fillAndRefuse();
    mockPost.mockResolvedValue({ data: {} });
    await pressAll();
    expect(mockPost).toHaveBeenCalledTimes(3);
    expect(mockPost.mock.calls[2]![1]).toEqual({
      ...mockPost.mock.calls[1]![1],
      recordAnyway: true,
    });
  });

  it("a new reference saved: the old message records nothing", async () => {
    await refused();
    mockPost.mockResolvedValue({ data: {} });
    fireEvent.change(reference(), { target: { value: "R-2" } });
    record();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Record" })).toBeNull());
    await pressAll();
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it("after Cancel the message's button still records once", async () => {
    await refused();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    mockPost.mockResolvedValue({ data: {} });
    const old = messageButtons()[0]!;
    fireEvent.click(old);
    fireEvent.click(old);
    await settle();
    expect(mockPost).toHaveBeenCalledTimes(2);
  });
});
