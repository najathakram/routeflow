import * as React from "react";
import { createTestQueryClient, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { MutationCache, QueryClient } from "@tanstack/react-query";
import { handleMutationError } from "@/lib/mutation-error-toast";
import userEvent from "@testing-library/user-event";
import { RecordSupplierPaymentModal } from "./RecordSupplierPaymentModal";

/** W-3005: the supplier payment window keeps one Idempotency-Key per supplier until the outcome is known. */
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZone: () => "America/Chicago",
  tenantTodayIso: () => "2026-12-03",
  useResyncOnZone: () => {},
}));

type Config = { headers?: Record<string, string> };
const mockPost = jest.fn((_url: string, _body?: unknown, _config?: Config) =>
  Promise.resolve({ data: {} as unknown }),
);
const reads = jest.fn();
let openBills: [string, string][] = [];
let slow: Promise<void> | null = null; // holds the next reads of the bills back
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: () => {
      reads();
      return Promise.resolve(slow).then(() => ({
        data: {
          data: openBills.map(([letter, totalPaid], i) => ({
            id: `b-${i + 1}`,
            billNumber: `BILL-${letter}`,
            billDate: `2026-11-0${i + 1}`,
            createdAt: `2026-11-0${i + 1}T09:00:00.000Z`,
            totalOwed: "100.00",
            totalPaid,
            status: "OPEN",
          })),
        },
      }));
    },
    post: (url: string, body?: unknown, config?: Config) => mockPost(url, body, config),
  },
}));

const lost = () => Promise.reject({ request: {}, message: "Network Error" });
const conflict = () =>
  Promise.reject({
    response: { status: 409, data: { code: "SUPPLIER_PAYMENT_KEY_CONFLICT" } },
  });
const replayed = () => Promise.resolve({ data: { replayed: true } as unknown });
const keys = () => mockPost.mock.calls.map(([, , config]) => config?.headers?.["Idempotency-Key"]);

let n = 0;
beforeEach(() => {
  n++;
  openBills = [["A", "0.00"]];
  slow = null;
  jest.clearAllMocks();
  mockPost.mockImplementation(() => Promise.resolve({ data: {} }));
});

async function openWindow(queryClient: QueryClient = createTestQueryClient()) {
  const user = userEvent.setup();
  const onClose = jest.fn();
  const supplierId = `sup-${n}`;
  const mount = () =>
    renderWithProviders(<RecordSupplierPaymentModal supplierId={supplierId} onClose={onClose} />, {
      queryClient,
    });
  let view = mount();
  const fill = async (value: string) => {
    await screen.findByText("BILL-A");
    const total = screen.getByPlaceholderText("0.00");
    await user.clear(total);
    await user.type(total, value);
  };
  const button = () => screen.getByRole("button", { name: "Record payment" });
  const press = () => user.click(button());
  const sent = async (count: number) => {
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(count));
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(count));
  };
  const reopen = () => {
    view.unmount(); // the supplier page mounts the window per open
    view = mount();
  };
  return { user, onClose, fill, button, press, sent, reopen, leave: () => view.unmount() };
}

describe("RecordSupplierPaymentModal: a payment sent again is recorded once (W-3005)", () => {
  it("lost answer, closed and opened again: same key, a plain sentence, and a re-read", async () => {
    mockPost.mockImplementationOnce(lost);
    const w = await openWindow();
    await w.fill("40");
    const before = reads.mock.calls.length;
    await w.press();
    await w.sent(1);
    expect(mockToast).toHaveBeenCalledWith({
      title: "We don't know if this payment was saved",
      description: "Check this supplier's account activity before you pay again.",
      variant: "error",
    });
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    w.reopen();
    await w.fill("40");
    await w.press();
    await w.sent(2);
    expect(keys()[0]).toEqual(expect.any(String));
    expect(keys()[1]).toBe(keys()[0]);
  });

  it("a replayed answer says it is already saved, with the amount; the next payment has a new key, never a third", async () => {
    mockPost.mockImplementationOnce(lost);
    const w = await openWindow();
    await w.fill("140");
    await w.press();
    await w.sent(1);
    mockPost.mockImplementationOnce(replayed);
    await w.press();
    await w.sent(2);
    expect(keys()[1]).toBe(keys()[0]);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "This payment is already saved",
      description: "Your tries count as one payment of $140.00. $40.00 left as account credit.",
      variant: "success",
    });
    // The second payment's answer is lost too: its key is kept, so there is no third.
    mockPost.mockImplementationOnce(lost);
    w.reopen();
    await w.fill("140");
    await w.press();
    await w.sent(3);
    expect(keys()[2]).not.toBe(keys()[1]);
    await w.press();
    await w.sent(4);
    expect(keys()[3]).toBe(keys()[2]);
    w.reopen();
    await w.fill("140");
    await w.press();
    await w.sent(5);
    expect(keys()[4]).not.toBe(keys()[3]);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Payment recorded",
      description: "$40.00 left as account credit.",
      variant: "success",
    });
  });

  it("changed allocation after a lost answer: same key; the 409 closes the window", async () => {
    mockPost.mockImplementationOnce(lost).mockImplementationOnce(conflict);
    const w = await openWindow();
    await w.fill("40");
    await w.press();
    await w.sent(1);
    const [, row] = screen.getAllByRole("spinbutton");
    await w.user.clear(row);
    await w.user.type(row, "15");
    await w.press();
    await w.sent(2);
    expect(keys()[1]).toBe(keys()[0]);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Payment already saved",
      description: expect.stringContaining("Your first try was saved, so nothing was recorded"),
      variant: "warning",
    });
    expect(w.onClose).toHaveBeenCalled();
  });

  it("410 after a lost answer: already saved, moved to credit, never sent again", async () => {
    mockPost.mockImplementationOnce(lost).mockImplementationOnce(() =>
      Promise.reject({
        response: { status: 410, data: { code: "SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED" } },
      }),
    );
    const w = await openWindow();
    await w.fill("40");
    await w.press();
    await w.sent(1);
    await w.press();
    await w.sent(2);
    await new Promise((r) => setTimeout(r, 0));
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Payment already saved",
      description: expect.stringContaining("moved to supplier credit"),
      variant: "warning",
    });
    expect(w.onClose).toHaveBeenCalled();
  });

  it("two equal payments on purpose: two keys", async () => {
    const w = await openWindow();
    await w.fill("40");
    await w.press();
    await w.sent(1);
    w.reopen();
    await w.fill("40");
    await w.press();
    await w.sent(2);
    expect(keys()[0]).toEqual(expect.any(String));
    expect(keys()[1]).not.toBe(keys()[0]);
  });

  it("a double click sends one request", async () => {
    mockPost.mockImplementation(() => new Promise(() => {}));
    const w = await openWindow();
    await w.fill("40");
    await w.user.dblClick(w.button());
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a lost answer", lost, "We don't know if this payment was saved"],
    ["a refusal", conflict, "Payment already saved"],
  ])("%s after the window is left is still told once", async (_, answer, title) => {
    let finish = () => {};
    mockPost.mockImplementationOnce(
      () => new Promise((resolve, reject) => (finish = () => void answer().then(resolve, reject))),
    );
    const w = await openWindow(appClient());
    await w.fill("40");
    await w.press();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    w.leave();
    finish();
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(mockToast.mock.calls).toEqual([[expect.objectContaining({ title })]]);
  });

  it("a read-only refusal is the app-wide toast alone", async () => {
    mockPost.mockImplementationOnce(() =>
      Promise.reject({ response: { status: 403, data: { code: "READ_ONLY" } } }),
    );
    const w = await openWindow(appClient());
    await w.fill("40");
    await w.press();
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(mockToast).toHaveBeenCalledTimes(1);
  });

  it("after a refusal the split stays as typed; only what is still due is new", async () => {
    openBills = [
      ["A", "0.00"],
      ["B", "0.00"],
      ["C", "0.00"],
    ];
    mockPost.mockImplementationOnce(() =>
      Promise.reject({
        response: { status: 400, data: { code: "SUPPLIER_PAYMENT_OVER_BALANCE" } },
      }),
    );
    const w = await openWindow();
    await w.fill("100");
    const boxes = () => screen.getAllByRole("spinbutton").slice(1) as HTMLInputElement[];
    await w.user.clear(boxes()[0]);
    await w.user.type(boxes()[1], "50");
    await w.user.type(boxes()[2], "50");
    await w.user.type(screen.getByPlaceholderText("Check #, transaction ID…"), "CHK-1234");
    openBills = [
      ["A", "0.00"],
      ["B", "0.00"],
      ["C", "100.00"],
    ]; // someone else paid C
    const before = reads.mock.calls.length;
    await w.press();
    await w.sent(1);
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    await new Promise((r) => setTimeout(r, 0));
    expect(boxes().map((b) => b.value)).toEqual(["", "50", "50"]);
    expect(screen.getByText("BILL-C")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Check #, transaction ID…")).toHaveValue("CHK-1234");
    // A total the person changes still replans, over what is open now.
    await w.fill("150");
    await waitFor(() => expect(boxes().map((b) => b.value)).toEqual(["100", "50"]));
  });

  it("another supplier has its own key while the first is unknown", async () => {
    mockPost.mockImplementationOnce(lost);
    const w = await openWindow();
    await w.fill("40");
    await w.press();
    await w.sent(1);
    w.leave();
    n++;
    const other = await openWindow();
    await other.fill("40");
    await other.press();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    expect(keys()[1]).not.toBe(keys()[0]);
  });

  const boxes = () => screen.getAllByRole("spinbutton").slice(1) as HTMLInputElement[];
  const split = () => boxes().map((b) => b.value);
  const rowOf = (bill: string) => screen.getByText(bill).closest("tr") as HTMLElement;
  const two = () =>
    (openBills = [
      ["A", "0.00"],
      ["B", "0.00"],
    ]);
  /** The bills are read again, as after a payment or on coming back to the tab. */
  const reread = async (client: QueryClient) => {
    const before = reads.mock.calls.length;
    await client.invalidateQueries({ queryKey: ["vendor-bills"] });
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
  };

  it("a total typed before the re-read is planned over what arrives", async () => {
    two();
    let release = () => {};
    const client = createTestQueryClient();
    client.setDefaultOptions({ queries: { retry: false, staleTime: 0, gcTime: 60_000 } });
    const w = await openWindow(client);
    await screen.findByText("BILL-A");
    openBills = [
      ["A", "100.00"],
      ["B", "0.00"],
    ];
    slow = new Promise((resolve) => (release = () => resolve()));
    w.reopen();
    await w.fill("80");
    expect(split()).toEqual(["80", ""]);
    release();
    await waitFor(() => expect(split()).toEqual(["80"]));
    expect(screen.queryByText("BILL-A")).not.toBeInTheDocument();
  });

  it("an untouched split is planned again when what is owed changes", async () => {
    two();
    const client = createTestQueryClient();
    const w = await openWindow(client);
    await w.fill("150");
    expect(split()).toEqual(["100", "50"]);
    openBills = [
      ["A", "30.00"],
      ["B", "0.00"],
    ];
    await reread(client);
    await waitFor(() => expect(split()).toEqual(["70", "80"]));
  });

  it("a split sent once without an edit stays when the bills change", async () => {
    two();
    mockPost.mockImplementationOnce(lost);
    const client = createTestQueryClient();
    const w = await openWindow(client);
    await w.fill("150");
    openBills = [
      ["A", "30.00"],
      ["B", "0.00"],
    ];
    await w.press();
    await w.sent(1);
    await waitFor(() => expect(rowOf("BILL-A")).toHaveTextContent("$70.00"));
    expect(split()).toEqual(["100", "50"]);
  });

  it("a total changed after an edit is planned afresh, and follows the bills again", async () => {
    two();
    const client = createTestQueryClient();
    const w = await openWindow(client);
    await w.fill("150");
    await w.user.clear(boxes()[1]);
    await w.user.type(boxes()[1], "20");
    await w.fill("80");
    expect(split()).toEqual(["80", ""]);
    openBills = [
      ["A", "100.00"],
      ["B", "0.00"],
    ];
    await reread(client);
    await waitFor(() => expect(split()).toEqual(["80"]));
  });

  const overBalance = () =>
    Promise.reject({ response: { status: 400, data: { code: "SUPPLIER_PAYMENT_OVER_BALANCE" } } });

  it("an untouched split refused before the re-read moves to the open bill, and saves", async () => {
    two();
    let release = () => {};
    const client = createTestQueryClient();
    client.setDefaultOptions({ queries: { retry: false, staleTime: 0, gcTime: 60_000 } });
    const w = await openWindow(client);
    await screen.findByText("BILL-A");
    openBills = [
      ["A", "100.00"],
      ["B", "0.00"],
    ];
    slow = new Promise((resolve) => (release = () => resolve()));
    w.reopen();
    await w.fill("80");
    mockPost.mockImplementationOnce(overBalance);
    await w.press();
    await w.sent(1);
    release();
    await waitFor(() => expect(split()).toEqual(["80"]));
    await w.press();
    await w.sent(2);
    expect(mockPost.mock.calls[1][1]).toMatchObject({
      allocations: [{ vendorBillId: "b-2", amount: 80 }],
    });
  });

  it("a total refused before any bill has loaded is planned when they arrive", async () => {
    let release = () => {};
    slow = new Promise((resolve) => (release = () => resolve()));
    mockPost.mockImplementationOnce(overBalance);
    const w = await openWindow();
    await w.user.type(screen.getByPlaceholderText("0.00"), "40");
    await w.press();
    await w.sent(1);
    release();
    await waitFor(() => expect(split()).toEqual(["40"]));
  });

  it("a lost press keeps the split as sent, though the bills were re-read while it was out", async () => {
    two();
    let finish = () => {};
    mockPost.mockImplementationOnce(
      () => new Promise((resolve, reject) => (finish = () => void lost().then(resolve, reject))),
    );
    const client = createTestQueryClient();
    const w = await openWindow(client);
    await w.fill("150");
    openBills = [
      ["A", "30.00"],
      ["B", "0.00"],
    ];
    await w.press();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    await reread(client);
    await waitFor(() => expect(rowOf("BILL-A")).toHaveTextContent("$70.00"));
    finish();
    await w.sent(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(split()).toEqual(["100", "50"]);
  });

  it("an untouched split moves on a refusal that comes after the re-read, and saves", async () => {
    two();
    let finish = () => {};
    mockPost.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => (finish = () => void overBalance().then(resolve, reject))),
    );
    const client = createTestQueryClient();
    const w = await openWindow(client);
    await w.fill("80");
    openBills = [
      ["A", "100.00"],
      ["B", "0.00"],
    ];
    await w.press();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    await reread(client);
    await new Promise((r) => setTimeout(r, 0)); // the new bills are in hand, the press still out
    finish();
    await w.sent(1);
    await w.press();
    await w.sent(2);
    expect(mockPost.mock.calls[1][1]).toMatchObject({
      allocations: [{ vendorBillId: "b-2", amount: 80 }],
    });
  });

  it("an over-payment refusal names the bill and what is still due", async () => {
    mockPost.mockImplementationOnce(() =>
      Promise.reject({
        response: {
          status: 400,
          data: {
            code: "SUPPLIER_ALLOCATION_OVER_BALANCE",
            billNumber: "BILL-A",
            amount: 80,
            remaining: 70,
          },
        },
      }),
    );
    const w = await openWindow();
    await w.fill("80");
    await w.press();
    await w.sent(1);
    expect(mockToast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        description:
          "Bill BILL-A has less left to pay than you entered, so nothing was recorded. Enter $70.00 or less for it.",
      }),
    );
  });

  it("bills that arrive after the total was typed are planned", async () => {
    let release = () => {};
    slow = new Promise((resolve) => (release = () => resolve()));
    const w = await openWindow();
    await w.user.type(screen.getByPlaceholderText("0.00"), "40");
    release();
    await waitFor(() => expect(split()).toEqual(["40"]));
  });

  it("an edited split stays; amounts due are renewed and a new bill is added empty", async () => {
    two();
    const client = createTestQueryClient();
    const w = await openWindow(client);
    await w.fill("150");
    await w.user.clear(boxes()[1]);
    await w.user.type(boxes()[1], "20");
    openBills = [
      ["A", "30.00"],
      ["B", "100.00"],
      ["C", "0.00"],
    ];
    await reread(client);
    await screen.findByText("BILL-C");
    expect(split()).toEqual(["100", "20", ""]);
    expect(rowOf("BILL-A")).toHaveTextContent("$70.00"); // renewed
    expect(rowOf("BILL-B")).toHaveTextContent("$0.00"); // no longer open
  });

  it("an edited split is still on screen when its only bill has been paid off", async () => {
    const client = createTestQueryClient();
    const w = await openWindow(client);
    await w.fill("40");
    await w.user.click(screen.getByRole("button", { name: "Clear" }));
    openBills = [["A", "100.00"]];
    await reread(client);
    await waitFor(() => expect(rowOf("BILL-A")).toHaveTextContent("$0.00"));
    expect(split()).toEqual([""]);
    expect(screen.queryByText("No outstanding bills for this supplier.")).not.toBeInTheDocument();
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
