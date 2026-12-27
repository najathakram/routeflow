import * as React from "react";
import { createTestQueryClient, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { handleMutationError } from "@/lib/mutation-error-toast";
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
let slow: Promise<void> | null = null; // holds the next reads of the bill back
let prefs: Promise<object>;
let readFails = false;
let gone = false;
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
      if (url.includes("preferences")) {
        return prefs.then((data) => ({ data }));
      }
      if (url !== `/vendor-bills/${mockId}`) return Promise.resolve({ data: [] });
      reads();
      if (gone) return Promise.reject({ response: { status: 404 } });
      return readFails
        ? Promise.reject({ response: { status: 403 } })
        : Promise.resolve(slow).then(() => ({ data: bill() }));
    },
    post: (url: string, body?: unknown, config?: Config) => mockPost(url, body, config),
    patch: () => Promise.resolve({ data: {} }),
    delete: jest.fn(),
  },
}));

const lost = () => Promise.reject({ request: {}, message: "Network Error" });
const refused = (status: number, code?: string) => () =>
  Promise.reject({ response: { status, data: code ? { code, savedPaymentId: "p-1" } : {} } });

const replayed = () => Promise.resolve({ data: { replayed: true } as unknown });
const payments = () => mockPost.mock.calls.filter(([url]) => url.endsWith("/payments"));
const keys = () => payments().map(([, , config]) => config?.headers?.["Idempotency-Key"]);

let n = 0;
beforeEach(() => {
  mockId = `bill-${++n}`; // the key is held per bill for the whole session
  paid = 0;
  readFails = false;
  gone = false;
  slow = null;
  prefs = Promise.resolve({});
  jest.clearAllMocks();
  mockPost.mockImplementation(() => Promise.resolve({ data: {} }));
});

async function openForm(
  queryClient: QueryClient = createTestQueryClient(),
  reactStrictMode = false,
) {
  const user = userEvent.setup();
  const view = renderWithProviders(<VendorBillDetailPage />, { queryClient, reactStrictMode });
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
  return { user, open, type, press, submit, sent, amount, leave: view.unmount };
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
      description: "Check the payments on bill BILL-000001 before you pay again.",
      variant: "error",
    });
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    await f.press();
    await f.sent(2);
    expect(keys()[0]).toEqual(expect.any(String));
    expect(keys()[1]).toBe(keys()[0]);
  });

  it("a replayed answer says it is already saved, with the amount; the next payment has a new key, never a third", async () => {
    mockPost.mockImplementationOnce(lost);
    const f = await openForm();
    await f.type("40");
    await f.press();
    await f.sent(1);
    mockPost.mockImplementationOnce(replayed);
    await f.press();
    await f.sent(2);
    expect(keys()[1]).toBe(keys()[0]);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "This payment is already saved",
      description: "Your tries count as one payment of $40.00.",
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

  it("lost, then a changed amount: same key; the 409 says already saved, re-reads and closes", async () => {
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
      title: "Payment already saved on BILL-000001",
      description: expect.stringContaining("Your first try was saved, so nothing was recorded"),
      variant: "warning",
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

  it("a payment since moved to credit is never sent again by itself", async () => {
    mockPost
      .mockImplementationOnce(lost)
      .mockImplementationOnce(refused(410, "SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED"));
    const f = await openForm();
    await f.press();
    await f.sent(1);
    await f.press();
    await f.sent(2);
    await new Promise((r) => setTimeout(r, 0));
    expect(payments()).toHaveLength(2); // the money guard: it is still supplier credit
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Payment already saved on BILL-000001",
      description: expect.stringContaining("moved to supplier credit"),
      variant: "warning",
    });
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
      title: "Failed to record payment on BILL-000001",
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

  it.each([
    [
      "a lost answer",
      lost,
      {
        title: "We don't know if this payment was saved",
        description: "Check the payments on bill BILL-000001 before you pay again.",
      },
    ],
    [
      "a refusal",
      refused(400, "SUPPLIER_PAYMENT_OVER_BALANCE"),
      {
        title: "Failed to record payment on BILL-000001",
        description: expect.stringContaining("That's more than is left to pay on this bill"),
      },
    ],
  ])("%s after the page is left is still told once, with the bill", async (_, answer, said) => {
    let finish = () => {};
    mockPost.mockImplementationOnce(
      () => new Promise((resolve, reject) => (finish = () => void answer().then(resolve, reject))),
    );
    const f = await openForm(appClient());
    await f.type("40");
    await f.press();
    await waitFor(() => expect(payments()).toHaveLength(1));
    f.leave();
    finish();
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    expect(mockToast.mock.calls).toEqual([[{ ...said, variant: "error" }]]);
  });

  it("a refusal with the page open is one message: the app-wide toast stays quiet", async () => {
    mockPost.mockImplementationOnce(refused(400, "SUPPLIER_PAYMENT_OVER_BALANCE"));
    const f = await openForm(appClient());
    await f.press();
    await f.sent(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockToast).toHaveBeenCalledTimes(1);
  });

  it("a read-only refusal is the app-wide toast alone", async () => {
    mockPost.mockImplementationOnce(refused(403, "READ_ONLY"));
    const f = await openForm(appClient());
    await f.press();
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(mockToast).toHaveBeenCalledTimes(1);
  });

  it("after a refusal the form keeps everything typed, though the balance changed", async () => {
    mockPost.mockImplementationOnce(refused(400, "SUPPLIER_PAYMENT_OVER_BALANCE"));
    const f = await openForm();
    const method = () => screen.getByRole("combobox") as HTMLSelectElement;
    await f.user.selectOptions(method(), "CHECK");
    await f.type("100");
    await f.user.type(screen.getByPlaceholderText("Check number, ACH ID…"), "CHK-1234");
    await f.user.type(screen.getByPlaceholderText("Additional payment notes…"), "first half");
    paid = 40; // someone else
    const before = reads.mock.calls.length;
    await f.press();
    await f.sent(1);
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.getAllByText("$60.00").length).toBeGreaterThan(0));
    expect(method().value).toBe("CHECK");
    expect(f.amount()).toHaveValue(100);
    expect(screen.getByPlaceholderText("Check number, ACH ID…")).toHaveValue("CHK-1234");
    expect(screen.getByPlaceholderText("Additional payment notes…")).toHaveValue("first half");
  });

  it("40 lost and not saved, then 25: the usual words with $25.00", async () => {
    mockPost.mockImplementationOnce(lost);
    const f = await openForm();
    await f.type("40");
    await f.press();
    await f.sent(1);
    await f.type("25");
    await f.press();
    await f.sent(2);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Payment recorded",
      description: "Payment of $25.00 recorded.",
      variant: "success",
    });
  });

  it("another bill has its own key while the first is unknown", async () => {
    mockPost.mockImplementationOnce(lost);
    const f = await openForm();
    await f.type("40");
    await f.press();
    await f.sent(1);
    f.leave();
    mockId = `${mockId}-other`;
    mockToast.mockClear();
    const g = await openForm();
    await g.type("40");
    await g.press();
    await waitFor(() => expect(payments()).toHaveLength(2));
    expect(keys()[1]).not.toBe(keys()[0]);
  });

  it("a bill that is gone on the re-read says so", async () => {
    mockPost.mockImplementationOnce(lost);
    const f = await openForm();
    gone = true;
    await f.press();
    expect(await screen.findByText("Supplier bill not found.")).toBeInTheDocument();
  });

  /** Reads of the bill wait until the returned function is called. */
  const holdReads = () => {
    let release = () => {};
    slow = new Promise((resolve) => (release = () => resolve()));
    return () => release();
  };
  const method = () => screen.getByRole("combobox") as HTMLSelectElement;

  it("a form opened before the re-read takes the new balance when it arrives", async () => {
    const f = await openForm();
    await f.type("40");
    paid = 40;
    const release = holdReads();
    await f.press();
    await f.sent(1);
    await f.open();
    expect(f.amount()).toHaveValue(100);
    release();
    await waitFor(() => expect(f.amount()).toHaveValue(60));
  });

  it("a usual method that arrives after the form is open is taken", async () => {
    let arrive = () => {};
    prefs = new Promise((resolve) => (arrive = () => resolve({ "payment.lastMethod": "CHECK" })));
    await openForm();
    expect(method().value).toBe("ACH");
    arrive();
    await waitFor(() => expect(method().value).toBe("CHECK"));
  });

  it.each([
    ["typed", false],
    ["pressed and lost", true],
  ])("an amount %s stays, with its method, when the balance changes", async (_, pressed) => {
    const client = createTestQueryClient();
    const f = await openForm(client);
    await f.user.selectOptions(method(), "CHECK");
    await f.type("25");
    if (pressed) {
      mockPost.mockImplementationOnce(lost);
      await f.press();
      await f.sent(1);
    }
    paid = 40;
    await client.invalidateQueries({ queryKey: ["vendor-bills"] });
    await waitFor(() => expect(screen.getAllByText("$60.00").length).toBeGreaterThan(0));
    expect(f.amount()).toHaveValue(25);
    expect(method().value).toBe("CHECK");
  });

  it.each([
    ["before", true],
    ["after", false],
  ])(
    "an untouched form refused, re-read %s the refusal, follows and the next press saves",
    async (_, first) => {
      let finish = () => {};
      mockPost.mockImplementationOnce(
        () =>
          new Promise(
            (resolve, reject) =>
              (finish = () =>
                void refused(400, "SUPPLIER_PAYMENT_OVER_BALANCE")().then(resolve, reject)),
          ),
      );
      const client = createTestQueryClient();
      const f = await openForm(client);
      paid = 40; // someone else
      await f.press();
      await waitFor(() => expect(payments()).toHaveLength(1));
      if (first) {
        await client.invalidateQueries({ queryKey: ["vendor-bills"] });
        await waitFor(() => expect(screen.getAllByText("$60.00").length).toBeGreaterThan(0));
      }
      finish();
      await f.sent(1);
      await waitFor(() => expect(f.amount()).toHaveValue(60));
      await f.press();
      await f.sent(2);
      expect(payments()[1][1]).toMatchObject({ amount: 60 });
    },
  );

  it("a lost press keeps the form as sent, though the bill was re-read while it was out", async () => {
    let finish = () => {};
    mockPost.mockImplementationOnce(
      () => new Promise((resolve, reject) => (finish = () => void lost().then(resolve, reject))),
    );
    const client = createTestQueryClient();
    const f = await openForm(client);
    paid = 40;
    await f.press();
    await waitFor(() => expect(payments()).toHaveLength(1));
    await client.invalidateQueries({ queryKey: ["vendor-bills"] });
    await waitFor(() => expect(screen.getAllByText("$60.00").length).toBeGreaterThan(0));
    finish();
    await f.sent(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(f.amount()).toHaveValue(100);
  });

  it("an over-payment refusal names what is still due", async () => {
    mockPost.mockImplementationOnce(() =>
      Promise.reject({
        response: {
          status: 400,
          data: { code: "SUPPLIER_PAYMENT_OVER_BALANCE", remaining: 70 },
        },
      }),
    );
    const f = await openForm();
    await f.press();
    await f.sent(1);
    expect(mockToast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        description:
          "That's more than is left to pay on this bill, so nothing was recorded. Enter $70.00 or less.",
      }),
    );
  });

  it("in strict mode a saved message read on the page does not name the bill", async () => {
    const f = await openForm(createTestQueryClient(), true);
    await f.press();
    await f.sent(1);
    expect(mockToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Payment recorded" }),
    );
  });

  it.each([
    ["a first save", {}, "Payment recorded on BILL-000001"],
    ["a replay", { replayed: true }, "This payment is already saved on BILL-000001"],
  ])("%s answered after the page is left names the bill", async (_, data, title) => {
    let finish = () => {};
    mockPost.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ data }))),
    );
    const f = await openForm();
    await f.type("40");
    await f.press();
    await waitFor(() => expect(payments()).toHaveLength(1));
    f.leave();
    finish();
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title })));
  });
});

/** The app's own wiring: the app-wide error toast, unless the mutation says it owns it. */
function appClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    mutationCache: new MutationCache({
      onError: (error, _v, _c, mutation) =>
        handleMutationError(error, mutation, mockToast, { push: jest.fn() }),
    }),
  });
}
