import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import VendorBillDetailPage from "./page";

/** W-3005: a supplier payment sent again after a lost answer is recorded once (one Idempotency-Key per bill). */
let mockId = "bill-0";
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: mockId }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

let paid = 0;
let readFails = false;
const reads = jest.fn();
const bill = () => ({
  id: mockId,
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "RECEIVED",
  receivedDate: "2026-12-02",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 100,
  totalPaid: paid,
  items: [],
  payments: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
});

type Config = { headers?: Record<string, string> };
const mockPost = jest.fn((_url: string, _body?: unknown, _config?: Config) =>
  Promise.resolve({ data: {} as unknown }),
);
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => {
      if (url !== `/vendor-bills/${mockId}`) return Promise.resolve({ data: [] });
      reads();
      return readFails
        ? Promise.reject({ response: { status: 403 } })
        : Promise.resolve({ data: bill() });
    },
    post: (url: string, body?: unknown, config?: Config) => mockPost(url, body, config),
    patch: () => Promise.resolve({ data: {} }),
    delete: jest.fn(),
  },
}));

const lost = () => Promise.reject({ request: {}, message: "Network Error" });
const refused = (status: number, code?: string) => () =>
  Promise.reject({ response: { status, data: code ? { code, savedPaymentId: "p-1" } : {} } });

const payments = () => mockPost.mock.calls.filter(([url]) => url.endsWith("/payments"));
const keys = () => payments().map(([, , config]) => config?.headers?.["Idempotency-Key"]);

let n = 0;
beforeEach(() => {
  mockId = `bill-${++n}`; // the key is held per bill for the whole session
  paid = 0;
  readFails = false;
  jest.clearAllMocks();
  mockPost.mockImplementation(() => Promise.resolve({ data: {} }));
});

async function openForm() {
  const user = userEvent.setup();
  renderWithProviders(<VendorBillDetailPage />);
  const open = async () => {
    const [button] = await screen.findAllByRole("button", { name: "Record payment" });
    await user.click(button);
  };
  await open();
  const amount = () => screen.getByPlaceholderText("0.00");
  const type = async (value: string) => {
    await user.clear(amount());
    await user.type(amount(), value);
  };
  const submit = () => {
    const all = screen.getAllByRole("button", { name: "Record payment" });
    return all.find((b) => b.getAttribute("form") === "bill-payment-form") as HTMLElement;
  };
  const press = () => user.click(submit());
  const sent = async (count: number) => {
    await waitFor(() => expect(payments()).toHaveLength(count));
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(count));
  };
  return { user, open, type, press, submit, sent, amount };
}

describe("VendorBillDetailPage: a payment sent again is recorded once (W-3005)", () => {
  it("lost answer: says so, re-reads the bill, and the same press sends the same key", async () => {
    mockPost.mockImplementationOnce(lost);
    const f = await openForm();
    await f.type("40");
    const before = reads.mock.calls.length;
    await f.press();
    await f.sent(1);
    expect(mockToast).toHaveBeenCalledWith({
      title: "We don't know if this payment was saved",
      description: "Check the payments on this bill before you pay again.",
      variant: "error",
    });
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    await f.press();
    await f.sent(2);
    expect(keys()[0]).toEqual(expect.any(String));
    expect(keys()[1]).toBe(keys()[0]);
  });

  it("success on a kept key says it is already saved; the next payment has a new key, never a third", async () => {
    mockPost.mockImplementationOnce(lost);
    const f = await openForm();
    await f.type("40");
    await f.press();
    await f.sent(1);
    await f.press();
    await f.sent(2);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "This payment is already saved",
      description: "Record it again only if you paid twice.",
      variant: "success",
    });
    // The second payment's answer is lost too: its key is kept, so there is no third.
    mockPost.mockImplementationOnce(lost);
    await f.open();
    await f.type("40");
    await f.press();
    await f.sent(3);
    expect(keys()[2]).not.toBe(keys()[1]);
    await f.press();
    await f.sent(4);
    expect(keys()[3]).toBe(keys()[2]);
    // A plain first-try success keeps master's words.
    await f.open();
    await f.type("40");
    await f.press();
    await f.sent(5);
    expect(keys()[4]).not.toBe(keys()[3]);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Payment recorded",
      description: "Payment of $40.00 recorded.",
      variant: "success",
    });
  });

  it("lost answer then a changed amount: same key; the 409 says the first was saved, re-reads and closes", async () => {
    mockPost
      .mockImplementationOnce(lost)
      .mockImplementationOnce(refused(409, "SUPPLIER_PAYMENT_KEY_CONFLICT"));
    const f = await openForm();
    await f.type("40");
    await f.press();
    await f.sent(1);
    await f.type("30");
    const before = reads.mock.calls.length;
    await f.press();
    await f.sent(2);
    expect(keys()[1]).toBe(keys()[0]);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Failed to record payment",
      description: expect.stringContaining("Your first try was saved as a supplier payment"),
      variant: "error",
    });
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByPlaceholderText("0.00")).not.toBeInTheDocument());
    // The first is known to be saved, so a further payment is a new one.
    await f.open();
    await f.type("30");
    await f.press();
    await f.sent(3);
    expect(keys()[2]).not.toBe(keys()[0]);
  });

  it("410 removed payment: the next press gets a new key", async () => {
    mockPost
      .mockImplementationOnce(lost)
      .mockImplementationOnce(refused(410, "SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED"));
    const f = await openForm();
    await f.press();
    await f.sent(1);
    await f.press();
    await f.sent(2);
    await f.open();
    await f.press();
    await f.sent(3);
    expect(keys()[2]).not.toBe(keys()[0]);
  });

  it("a refusal then a change sends a new key, with the server's own reason", async () => {
    mockPost.mockImplementationOnce(refused(400, "SUPPLIER_PAYMENT_OVER_BALANCE"));
    const f = await openForm();
    await f.type("400");
    await f.press();
    await f.sent(1);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Failed to record payment",
      description: expect.stringContaining("That's more than is left to pay on this bill"),
      variant: "error",
    });
    await f.type("40");
    await f.press();
    await f.sent(2);
    expect(keys()[1]).not.toBe(keys()[0]);
  });

  it("two equal part payments on purpose: two keys", async () => {
    const f = await openForm();
    await f.type("40");
    await f.press();
    await f.sent(1);
    await f.open();
    await f.type("40");
    await f.press();
    await f.sent(2);
    expect(keys()[0]).toEqual(expect.any(String));
    expect(keys()[1]).not.toBe(keys()[0]);
  });

  it("Cancel and open again after a lost answer: same key", async () => {
    mockPost.mockImplementationOnce(lost);
    const f = await openForm();
    await f.type("40");
    await f.press();
    await f.sent(1);
    await f.user.click(screen.getByRole("button", { name: "Cancel" }));
    await f.open();
    await f.type("40");
    await f.press();
    await f.sent(2);
    expect(keys()[0]).toEqual(expect.any(String));
    expect(keys()[1]).toBe(keys()[0]);
  });

  it("a double click sends one request", async () => {
    mockPost.mockImplementation(() => new Promise(() => {}));
    const f = await openForm();
    await f.user.dblClick(f.submit());
    expect(payments()).toHaveLength(1);
  });

  it("a re-read that fails after a lost answer leaves the bill and the form on screen", async () => {
    mockPost.mockImplementationOnce(lost);
    const f = await openForm();
    const before = reads.mock.calls.length;
    readFails = true;
    await f.press();
    await f.sent(1);
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText("Supplier bill not found.")).not.toBeInTheDocument();
    expect(f.amount()).toBeInTheDocument();
  });
});
