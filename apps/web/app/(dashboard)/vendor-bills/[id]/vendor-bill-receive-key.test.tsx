import * as React from "react";
import { createTestQueryClient, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { handleMutationError } from "@/lib/mutation-error-toast";
import userEvent from "@testing-library/user-event";
import VendorBillDetailPage from "./page";

/** W-2018: receiving again after a lost answer books the stock once (one Idempotency-Key per bill). */
let mockId = "rbill-0";
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: mockId }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));
const mockToast = jest.fn((o: { title: string }) => `t-${o.title}`);
const mockDismiss = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast, dismiss: mockDismiss }),
}));

const reads = jest.fn();
let qtyReceived: number | null = null;
let receivedDate: string | null = null;
let hangReads = false;
/** A second line (null = the bill has one), and the order a re-read may list the two in. */
let second: { qty: number; qtyReceived: number | null } | null = null;
let reversed = false;
let firstQty = 10;
const line = (id: string, name: string, qty: number, got: number | null) => ({
  id,
  productId: `p-${id}`,
  product: { id: `p-${id}`, name },
  description: name,
  qty,
  qtyReceived: got,
  unitCost: 10,
  lineTotal: qty * 10,
});
const lines = () => {
  const all = [line("item-1", "Widget", firstQty, qtyReceived)];
  if (second) all.push(line("item-2", "Gadget", second.qty, second.qtyReceived));
  return reversed ? all.reverse() : all;
};
const bill = () => ({
  id: mockId,
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: receivedDate ? "PARTIAL" : "DRAFT",
  receivedDate,
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 100,
  totalPaid: 0,
  items: lines(),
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
      if (hangReads) return new Promise(() => {});
      return Promise.resolve({ data: bill() });
    },
    post: (url: string, body?: unknown, config?: Config) => mockPost(url, body, config),
    patch: () => Promise.resolve({ data: {} }),
    delete: jest.fn(),
  },
}));

const lost = () => Promise.reject({ request: {}, message: "Network Error" });
const refused = (status: number, code: string) => () =>
  Promise.reject({ response: { status, data: { code } } });
const answer = (data: object) => () => Promise.resolve({ data: { status: "PARTIAL", ...data } });

const receipts = () => mockPost.mock.calls.filter(([url]) => url.endsWith("/receive"));
const keys = () => receipts().map(([, , config]) => config?.headers?.["Idempotency-Key"]);
/** The server's answer to a repeat: the bill as it stands, `inStock` of 10 received. */
const repeat = (inStock: number) => () => {
  qtyReceived = inStock;
  receivedDate = "2026-12-20T10:00:00.000Z";
  return Promise.resolve({
    data: { ...bill(), status: inStock < 10 ? "PARTIAL" : "RECEIVED", replayed: true },
  });
};
const box = () => screen.queryByLabelText("Quantity to receive for Widget");

let n = 0;
beforeEach(() => {
  mockId = `rbill-${++n}`; // the key is held per bill for the whole session
  qtyReceived = null;
  receivedDate = null;
  hangReads = false;
  second = null;
  reversed = false;
  firstQty = 10;
  jest.clearAllMocks();
  mockPost.mockReset(); // a failed test must not leave its queued answers to the next
  mockPost.mockImplementation(answer({}));
});

async function page(queryClient: QueryClient = createTestQueryClient()) {
  const user = userEvent.setup();
  const view = renderWithProviders(<VendorBillDetailPage />, { queryClient });
  const open = async () => {
    const [button] = await screen.findAllByRole("button", { name: "Mark received" });
    await user.click(button);
  };
  const type = async (value: string) => {
    await user.clear(box() as HTMLElement);
    await user.type(box() as HTMLElement, value);
  };
  const press = () => user.click(screen.getByTestId("receive-confirm"));
  const sent = async (count: number) => {
    await waitFor(() => expect(receipts()).toHaveLength(count));
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(count));
  };
  await open();
  return { user, open, type, press, sent, leave: view.unmount };
}

describe("VendorBillDetailPage: a delivery sent again is received once (W-2018)", () => {
  it("lost answer, same press: same key, 'Already received', re-read, old message gone", async () => {
    mockPost.mockImplementationOnce(lost).mockImplementationOnce(repeat(4));
    const f = await page();
    await f.type("4");
    const before = reads.mock.calls.length;
    await f.press();
    await f.sent(1);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "We don't know if the goods on BILL-000001 were received",
      description: "Press the button again to find out. The same delivery is not counted twice.",
      variant: "error",
    });
    // Not re-read yet: the window keeps what was typed, so the same press sends the same delivery.
    expect(reads.mock.calls.length).toBe(before);
    expect(box()).toHaveValue(4);
    await f.press();
    await f.sent(2);
    expect(keys()[0]).toEqual(expect.any(String));
    expect(keys()[1]).toBe(keys()[0]);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Already received on BILL-000001: 4 of 10",
      description:
        "Nothing was added again. If this is a new delivery, press Receive remaining and enter what arrived.",
      variant: "success",
    });
    expect(mockDismiss).toHaveBeenCalledWith(
      "t-We don't know if the goods on BILL-000001 were received",
    );
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(box()).not.toBeInTheDocument());
    // The way the message names: a new delivery, a new key.
    await f.user.click(screen.getAllByRole("button", { name: "Receive remaining" })[0]);
    await f.type("4");
    await f.press();
    await f.sent(3);
    expect(keys()[2]).not.toBe(keys()[0]);
  });

  it("a re-read that hangs: the page still shows what the answer says is in", async () => {
    mockPost.mockImplementationOnce(lost).mockImplementationOnce(() => {
      hangReads = true;
      return repeat(4)();
    });
    const f = await page();
    await f.type("4");
    await f.press();
    await f.sent(1);
    await f.press();
    await f.sent(2);
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Receive remaining" }).length).toBeGreaterThan(
        0,
      ),
    );
  });

  it.each([7, 10])(
    "%i of 10 saved, answer lost, page re-read: the same delivery can still be sent",
    async (qty) => {
      mockPost.mockImplementationOnce(lost).mockImplementationOnce(repeat(qty));
      const client = createTestQueryClient();
      const f = await page(client);
      await f.type(String(qty));
      await f.press();
      await f.sent(1);
      qtyReceived = qty; // it was saved
      await reread(client, qty);
      expect(screen.getByTestId("receive-confirm")).toBeEnabled();
      expect(box()).not.toHaveAttribute("max");
      expect(box()).not.toHaveClass("border-red-400");
      await f.press();
      await f.sent(2);
      expect(keys()[1]).toBe(keys()[0]);
      expect(receipts()[1][1]).toEqual(receipts()[0][1]);
    },
  );

  const other = () => screen.getByLabelText("Quantity to receive for Gadget");

  it.each([7, 3])(
    "two lines re-read in another order: %i and 2 are the same delivery as sent",
    async (qty) => {
      second = { qty: 10, qtyReceived: null };
      mockPost.mockImplementationOnce(lost).mockImplementationOnce(repeat(qty));
      const client = createTestQueryClient();
      const f = await page(client);
      await f.type(String(qty));
      await f.user.clear(other());
      await f.user.type(other(), "2");
      await f.press();
      await f.sent(1);
      qtyReceived = qty; // it was saved
      second = { qty: 10, qtyReceived: 2 };
      reversed = true;
      await reread(client, qty);
      expect(screen.getByTestId("receive-confirm")).toBeEnabled();
      await f.press();
      await f.sent(2);
      expect(receipts()[1][1]).toEqual(receipts()[0][1]);
    },
  );

  it.each([
    ["a 429", refused(429, "ANY")],
    ["too much", refused(400, "RECEIVE_EXCEEDS_OUTSTANDING")],
  ])("lost, then %s: what was sent stays pressable, under the same key", async (_, refusal) => {
    mockPost.mockImplementationOnce(lost).mockImplementationOnce(refusal);
    const client = createTestQueryClient();
    const f = await page(client);
    await f.type("7");
    await f.press();
    await f.sent(1);
    qtyReceived = 7;
    await reread(client, 7);
    await f.press();
    await f.sent(2);
    expect(mockToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Failed to mark BILL-000001 received" }),
    );
    expect(screen.getByTestId("receive-confirm")).toBeEnabled();
    await f.press();
    await f.sent(3);
    expect(keys()[2]).toBe(keys()[0]);
  });

  it("another quantity than was sent is still held to what is outstanding", async () => {
    mockPost.mockImplementationOnce(lost);
    const client = createTestQueryClient();
    const f = await page(client);
    await f.type("4");
    await f.press();
    await f.sent(1);
    qtyReceived = 4;
    await reread(client);
    await f.type("9");
    expect(screen.getByTestId("receive-confirm")).toBeDisabled();
  });

  it("an answer that is not a repeat leaves the page's counts to the re-read", async () => {
    mockPost.mockImplementationOnce(() => {
      hangReads = true;
      return answer({})();
    });
    const client = createTestQueryClient();
    const f = await page(client);
    await f.press();
    await f.sent(1);
    expect(client.getQueryData(["vendor-bills", mockId])).toMatchObject({ status: "DRAFT" });
  });

  it("the count in 'Already received' is rounded", async () => {
    firstQty = 0.1;
    second = { qty: 0.2, qtyReceived: null };
    mockPost.mockImplementationOnce(() => {
      qtyReceived = 0.1;
      receivedDate = "2026-12-20T10:00:00.000Z";
      return Promise.resolve({ data: { ...bill(), status: "PARTIAL", replayed: true } });
    });
    const f = await page();
    await f.press();
    await f.sent(1);
    expect(mockToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Already received on BILL-000001: 0.1 of 0.3" }),
    );
  });

  it("closed and opened again, an edited window follows the bill again", async () => {
    const client = createTestQueryClient();
    const f = await page(client);
    await f.type("4");
    await f.user.click(screen.getByRole("button", { name: "Cancel" }));
    qtyReceived = 4;
    await client.invalidateQueries({ queryKey: ["vendor-bills"] });
    await f.open();
    await waitFor(() => expect(box()).toHaveValue(6));
  });

  it("with nothing left, and a re-read that hangs, the repeat is still told", async () => {
    mockPost.mockImplementationOnce(lost).mockImplementationOnce(() => {
      hangReads = true;
      return repeat(10)();
    });
    const f = await page();
    await f.press();
    await f.sent(1);
    await f.press();
    await f.sent(2);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Already received on BILL-000001",
      description: "All goods on this bill are in. Nothing was added again.",
      variant: "success",
    });
  });

  it("a press after a lost answer that the server did NOT save says the usual words", async () => {
    mockPost.mockImplementationOnce(lost);
    const f = await page();
    await f.type("4");
    await f.press();
    await f.sent(1);
    await f.press();
    await f.sent(2);
    expect(keys()[1]).toBe(keys()[0]);
    expect(mockToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Partial delivery received" }),
    );
  });

  it.each([
    [409, "VENDOR_BILL_RECEIVE_KEY_CONFLICT", "enter only what's missing"],
    [409, "VENDOR_BILL_ALREADY_RECEIVED", "The goods on this bill are already in"],
  ])("%i %s: told as already received, closes and re-reads", async (status, code, words) => {
    mockPost.mockImplementationOnce(lost).mockImplementationOnce(refused(status, code));
    const f = await page();
    await f.type("4");
    await f.press();
    await f.sent(1);
    await f.type("6");
    const before = reads.mock.calls.length;
    await f.press();
    await f.sent(2);
    expect(keys()[1]).toBe(keys()[0]);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Already received on BILL-000001",
      description: expect.stringContaining(words),
      variant: "warning",
    });
    expect(receipts()).toHaveLength(2);
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(box()).not.toBeInTheDocument());
  });

  const undone = refused(410, "VENDOR_BILL_RECEIVE_REPLAY_TARGET_REMOVED");

  it("undone since: the same press books it", async () => {
    mockPost.mockImplementationOnce(lost).mockImplementationOnce(undone);
    const f = await page();
    await f.type("4");
    await f.press();
    await f.sent(1);
    await f.press();
    await waitFor(() => expect(receipts()).toHaveLength(3));
    expect(receipts()[2][1]).toEqual(receipts()[1][1]);
    expect(keys()[2]).not.toBe(keys()[1]);
    await waitFor(() =>
      expect(mockToast).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Partial delivery received" }),
      ),
    );
    await waitFor(() => expect(box()).not.toBeInTheDocument());
  });

  it("undone, the second post lost: we don't know, and the next press sends its key", async () => {
    mockPost
      .mockImplementationOnce(lost)
      .mockImplementationOnce(undone)
      .mockImplementationOnce(lost);
    const f = await page();
    await f.type("4");
    await f.press();
    await f.sent(1);
    await f.press();
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(2));
    expect(receipts()).toHaveLength(3);
    expect(mockToast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "We don't know if the goods on BILL-000001 were received",
      }),
    );
    await f.press();
    await waitFor(() => expect(receipts()).toHaveLength(4));
    expect(keys()[3]).toBe(keys()[2]);
  });

  it("undone, the second post asks about unlinked lines: the usual question opens", async () => {
    mockPost.mockImplementationOnce(undone).mockImplementationOnce(() =>
      Promise.reject({
        response: {
          status: 409,
          data: { code: "UNLINKED_ITEMS", message: "Some line items", unlinkedItems: [] },
        },
      }),
    );
    const f = await page();
    await f.press();
    expect(await screen.findByRole("button", { name: /receive anyway/i })).toBeInTheDocument();
    expect(receipts()).toHaveLength(2);
  });

  it.each(["the left page's", "this page's"])(
    "two late 410s, %s first: booked once, check the bill",
    async (who) => {
      let release = () => {};
      let late = () => {};
      const held = (set: (go: () => void) => void) => () =>
        new Promise<{ data: unknown }>((_, reject) => set(() => void undone().catch(reject)));
      mockPost
        .mockImplementationOnce(lost)
        .mockImplementationOnce(held((go) => (release = go)))
        .mockImplementationOnce(held((go) => (late = go)));
      const client = createTestQueryClient();
      const f = await page(client);
      await f.type("4");
      await f.press();
      await f.sent(1);
      await f.press(); // still out when the page is left
      await waitFor(() => expect(receipts()).toHaveLength(2));
      f.leave();
      const again = await page(client);
      await again.type("4");
      await again.press();
      await waitFor(() => expect(receipts()).toHaveLength(3));
      expect(new Set(keys()).size).toBe(1);
      const [first, second] = who === "this page's" ? [late, release] : [release, late];
      first(); // its resend books
      await waitFor(() => expect(receipts()).toHaveLength(4));
      await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(2));
      const before = reads.mock.calls.length;
      second(); // the other answers afterwards
      await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(3));
      expect(receipts()).toHaveLength(4);
      expect(mockToast).toHaveBeenLastCalledWith({
        title: "Check what's received on BILL-000001",
        description: "Your first try was undone. Check the bill, then enter only what's missing.",
        variant: "warning",
      });
      await waitFor(() => expect(box()).not.toBeInTheDocument());
      await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    },
  );

  it("undone, the resend still out, another count after coming back: one of them books", async () => {
    let stock = 0;
    const booked = new Map<string, number>();
    /** The server: a key books once; with another count it is refused. */
    const book = (key: string, qty: number) => {
      if (booked.has(key) && booked.get(key) !== qty)
        return refused(409, "VENDOR_BILL_RECEIVE_KEY_CONFLICT")();
      if (!booked.has(key)) stock += qty;
      booked.set(key, qty);
      return answer({})();
    };
    let release = () => {};
    mockPost
      .mockImplementationOnce(lost)
      .mockImplementationOnce(undone)
      .mockImplementationOnce(
        (_url, _body, config) =>
          new Promise((resolve, reject) => {
            release = () => void book(config!.headers!["Idempotency-Key"], 4).then(resolve, reject);
          }),
      )
      .mockImplementationOnce((_url, _body, config) =>
        book(config!.headers!["Idempotency-Key"], 5),
      );
    const f = await page();
    await f.type("4");
    await f.press();
    await f.sent(1);
    await f.press();
    await waitFor(() => expect(receipts()).toHaveLength(3)); // the resend is out
    f.leave();
    const again = await page();
    await again.type("5");
    await again.press();
    await waitFor(() => expect(receipts()).toHaveLength(4));
    release();
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(3));
    expect(stock).toBe(5);
    expect(keys()[3]).toBe(keys()[2]);
  });

  it("the unlinked-lines acknowledge retry goes through with a new key", async () => {
    mockPost.mockImplementationOnce(() =>
      Promise.reject({
        response: {
          status: 409,
          data: { code: "UNLINKED_ITEMS", message: "Some line items", unlinkedItems: [] },
        },
      }),
    );
    const f = await page();
    await f.press();
    await f.user.click(await screen.findByRole("button", { name: /receive anyway/i }));
    await waitFor(() => expect(receipts()).toHaveLength(2));
    expect(receipts()[1][1]).toMatchObject({ acknowledgeUnlinked: true });
    expect(keys()[1]).not.toBe(keys()[0]);
  });

  it.each([
    ["a lost answer", lost, "We don't know if the goods on BILL-000001 were received"],
    ["a refusal", refused(409, "VENDOR_BILL_ALREADY_RECEIVED"), "Already received on BILL-000001"],
    [
      "an unlinked-lines refusal",
      refused(409, "UNLINKED_ITEMS"),
      "Failed to mark BILL-000001 received",
    ],
    ["a repeat", repeat(4), "Already received on BILL-000001: 4 of 10"],
    [
      "a case-size refusal",
      refused(409, "PACK_SIZE_UNKNOWN"),
      "Failed to mark BILL-000001 received",
    ],
  ])("%s after the page is left is still told once, with the bill", async (_, reply, title) => {
    let finish = () => {};
    mockPost.mockImplementationOnce(
      () => new Promise((resolve, reject) => (finish = () => void reply().then(resolve, reject))),
    );
    const f = await page(appClient());
    await f.press();
    await waitFor(() => expect(receipts()).toHaveLength(1));
    f.leave();
    finish();
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(mockToast.mock.calls).toEqual([[expect.objectContaining({ title })]]);
  });

  it("after a refusal the window keeps what was typed, though less is outstanding", async () => {
    mockPost.mockImplementationOnce(refused(400, "SOMETHING_ELSE"));
    const f = await page(appClient());
    await f.type("4");
    qtyReceived = 3; // someone else
    const before = reads.mock.calls.length;
    await f.press();
    await f.sent(1);
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    await new Promise((r) => setTimeout(r, 0));
    expect(box()).toHaveValue(4);
  });

  it.each([
    ["a window nobody has typed in takes the new outstanding quantity", "", 6],
    ["a typed quantity stays when a new bill arrives", "4", 4],
  ])("%s", async (_, typed, shown) => {
    const client = createTestQueryClient();
    const f = await page(client);
    if (typed) await f.type(typed);
    expect(box()).toHaveValue(typed ? Number(typed) : 10);
    qtyReceived = 4; // received elsewhere
    const before = reads.mock.calls.length;
    await client.invalidateQueries({ queryKey: ["vendor-bills"] });
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    await new Promise((r) => setTimeout(r, 0));
    await waitFor(() => expect(box()).toHaveValue(shown));
  });

  const reread = async (client: QueryClient, inStock = 4) => {
    await client.invalidateQueries({ queryKey: ["vendor-bills"] });
    await waitFor(() =>
      expect(screen.getByText(new RegExp(`${inStock} of 10 already received`))).toBeInTheDocument(),
    );
  };
  /** A press whose answer the test hands back when it chooses, so a re-read can come first. */
  const held = (reply: () => Promise<unknown>) => {
    const answerNow = { run: () => {} };
    mockPost.mockImplementationOnce(
      () =>
        new Promise(
          (resolve, reject) =>
            (answerNow.run = () => void (reply() as Promise<never>).then(resolve, reject)),
        ),
    );
    return answerNow;
  };

  it.each([
    ["before", true],
    ["after", false],
  ])("an untouched window refused, re-read %s the refusal, follows", async (_, first) => {
    const answerIt = held(refused(400, "SOMETHING_ELSE"));
    const client = createTestQueryClient();
    const f = await page(client);
    qtyReceived = 4; // someone else
    await f.press();
    await waitFor(() => expect(receipts()).toHaveLength(1));
    if (first) await reread(client);
    answerIt.run();
    await f.sent(1);
    await waitFor(() => expect(box()).toHaveValue(6));
    await f.press();
    await f.sent(2);
    expect(receipts()[1][1]).toMatchObject({ items: [{ itemId: "item-1", qty: 6 }] });
  });

  it("a lost press keeps the window as sent, though the bill was re-read while it was out", async () => {
    const answerIt = held(lost);
    const client = createTestQueryClient();
    const f = await page(client);
    qtyReceived = 4;
    await f.press();
    await waitFor(() => expect(receipts()).toHaveLength(1));
    await reread(client);
    answerIt.run();
    await f.sent(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(box()).toHaveValue(10);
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
