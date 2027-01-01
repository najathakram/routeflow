import * as React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { ReceivePurchaseOrder } from "./ReceivePurchaseOrder";

const push = jest.fn();
const replace = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push, replace }) }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const toast = jest.fn();
jest.mock("@routeflow/ui/web", () => {
  const actual = jest.requireActual("@routeflow/ui/web");
  return { ...actual, useToast: () => ({ toast }) };
});

const leaveArgs: any[] = [];
const leaveWithoutAsking = jest.fn((go: () => void) => go());
jest.mock("@/components/record-kit/record-leave-guard", () => ({
  useRecordLeaveGuard: (a: unknown) => {
    leaveArgs.push(a);
    return { dirty: false, dialog: <div data-testid="leave-dialog" />, leaveWithoutAsking };
  },
}));

let getFailed = false;
const refetch = jest.fn();
const post = jest.fn();
const get = jest.fn();
let realRead = false; // true: the order comes through the real query, so an added cost or a reconnect re-reads it
jest.mock("@/lib/api-client", () => ({
  apiClient: { post: (...a: unknown[]) => post(...a), get: (...a: unknown[]) => get(...a) },
}));

let po: any = {
  id: "po1",
  poNumber: "PO-0007",
  status: "SENT",
  supplier: { id: "s1", name: "Acme Supply" },
  items: [
    {
      id: "i1",
      productId: "p1",
      product: { id: "p1", name: "Widget", unit: "ea" },
      qtyOrdered: "10",
      qtyReceived: "0",
      unitCost: "2",
      totalCost: "20",
    },
  ],
};
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  usePurchaseOrder: (id: string) =>
    realRead
      ? jest.requireActual("@/lib/api/inventory").usePurchaseOrder(id)
      : { data: po, isLoading: false, isError: getFailed, refetch },
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [{ id: "p1", name: "Widget", sku: "W-1" }] }),
  useProducts: () => ({ data: { data: [] }, isFetching: false }),
}));
// The bar is mocked only at its prop boundary: a "scan" calls onAdd as the real bar does, and the hint shows.
// `scanResults` is what onAdd answered (the real bar plays the success cue only for an added scan).
const scanResults: any[] = [];
jest.mock("../../../inventory/_components/PurchaseOrderScanBar", () => ({
  PurchaseOrderScanBar: ({ onAdd, hint }: any) => (
    <div>
      <button
        type="button"
        onClick={() => scanResults.push(onAdd({ id: "p1", name: "Widget" }, "UNIT"))}
      >
        scan on order
      </button>
      {/* three scans inside one event: the bar's queue calls onAdd from a closure that has not re-rendered */}
      <button
        type="button"
        onClick={() => {
          for (let i = 0; i < 3; i++) scanResults.push(onAdd({ id: "p1", name: "Widget" }, "UNIT"));
        }}
      >
        scan on order x3
      </button>
      <button
        type="button"
        onClick={() => scanResults.push(onAdd({ id: "p9", name: "Gizmo" }, "UNIT"))}
      >
        scan off order
      </button>
      {hint && <p role="status">{hint}</p>}
    </div>
  ),
}));

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ReceivePurchaseOrder id="po1" />
    </QueryClientProvider>,
  );

const plainPo = po;
/** The sentence that names the lines whose count was reset; it stays on the page. */
const resetNote = () => screen.queryByText(/received goods on this order just now/i);
/** After a press: an answer was said, as a toast or as that sentence. */
const answered = () =>
  waitFor(() => expect(toast.mock.calls.length + (resetNote() ? 1 : 0)).toBeGreaterThan(0));
beforeEach(() => {
  jest.clearAllMocks();
  post.mockReset(); // clearAllMocks keeps queued once-values from an earlier test
  refetch.mockReset();
  po = plainPo;
  getFailed = false;
  realRead = false;
  refetch.mockImplementation(async () => ({ data: po }));
});

describe("ReceivePurchaseOrder", () => {
  it("follows the shared cost rule: no damaged value and no extra-cost form without cost rights", () => {
    po = {
      ...plainPo,
      costVisible: false,
      totalAmount: null,
      items: [{ ...plainPo.items[0], unitCost: null, totalCost: null }],
      charges: [
        {
          id: "c1",
          poId: "po1",
          kind: "ESTIMATE",
          basis: "VALUE",
          label: "Freight",
          amount: null,
          taxAmount: null,
        },
      ],
    };
    show();
    fireEvent.change(screen.getByLabelText("Damaged Widget"), { target: { value: "2" } });
    expect(screen.getByTestId("accepted-i1")).toHaveTextContent("8");
    expect(document.body.textContent).not.toMatch(/Damaged value|\$|Expected extra costs/);
    expect(screen.queryByRole("button", { name: "Add cost" })).toBeNull();
  });

  it("with costs visible the damaged value and the extra-cost form are unchanged", () => {
    show();
    fireEvent.change(screen.getByLabelText("Damaged Widget"), { target: { value: "2" } });
    expect(document.body.textContent).toMatch(/Damaged value \$4\.00/);
    expect(screen.getByRole("button", { name: "Add cost" })).toBeInTheDocument();
  });

  it("posts notes, supplier ref, damaged and one Idempotency-Key per page open", async () => {
    post.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ data: {} });
    show();
    fireEvent.change(screen.getByLabelText("Damaged Widget"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Pallet 2 crushed" } });
    fireEvent.change(screen.getByLabelText("Supplier reference"), { target: { value: "DN-77" } });
    expect(screen.getByTestId("accepted-i1")).toHaveTextContent("8");

    fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled());
    // The first try was lost; Retry sends the same receipt under the SAME key, so the server applies it once.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));

    const [url, body, cfg] = post.mock.calls[0];
    expect(url).toBe("/inventory/purchase-orders/po1/receive");
    expect(body).toEqual({
      items: [{ id: "i1", receivedQty: 10, damagedQty: 2 }],
      notes: "Pallet 2 crushed",
      vendorReference: "DN-77",
    });
    const key = cfg.headers["Idempotency-Key"];
    expect(key).toMatch(/^[\x21-\x7e]{8,128}$/);
    expect(post.mock.calls[1][2].headers["Idempotency-Key"]).toBe(key);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/purchase-orders/po1?received=1"));
  });

  it("holds Confirm while damaged is above arriving", () => {
    show();
    fireEvent.change(screen.getByLabelText("Damaged Widget"), { target: { value: "11" } });
    expect(screen.getByRole("button", { name: "Confirm receipt" })).toBeDisabled();
  });

  it("B1479 (moved from the old modal): 48 boxes of 3 ordered shows pieces and says how many more", async () => {
    po = {
      ...plainPo,
      items: [{ ...plainPo.items[0], qtyOrdered: "72", packSize: 24, unitCost: "0.5" }],
    };
    show();
    expect(screen.getByTestId("receive-line-total")).toHaveTextContent("= 72 pcs");
    fireEvent.change(screen.getByLabelText("Arriving boxes Widget"), { target: { value: "48" } });
    expect(screen.getByTestId("receive-line-total")).toHaveTextContent("= 1,152 pcs");
    // W-3632: said in boxes and pieces on the line; Confirm stays open and tells the server what was received so far
    expect(screen.getByText("45 boxes more than ordered")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toEqual({
      items: [{ id: "i1", receivedQty: 1152, receivedBefore: 0 }],
    });
  });

  it("W-3632: a draft opens the receive page and sends no received figure for what was ordered", async () => {
    po = { ...plainPo, status: "DRAFT" };
    show();
    fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toEqual({ items: [{ id: "i1", receivedQty: 10 }] });
  });

  it("W-3632: a fully received order says so, starts at 0 and takes 2 more", async () => {
    po = {
      ...plainPo,
      status: "RECEIVED",
      items: [{ ...plainPo.items[0], qtyReceived: "10" }],
    };
    show();
    expect(screen.getByText("This order is already fully received.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm receipt" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Arriving Widget"), { target: { value: "2" } });
    expect(screen.getByText("2 more than ordered")).toBeInTheDocument();
    // said again, with the product's name, right above Confirm
    const again = screen.getByText("Widget: 2 more than ordered.");
    const confirm = screen.getByRole("button", { name: "Confirm receipt" });
    expect(again.nextElementSibling).toContainElement(confirm);
    fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).toEqual({
      items: [{ id: "i1", receivedQty: 2, receivedBefore: 10 }],
    });
  });

  it("W-3632: a line the server takes no more on holds Confirm above the order, and more is not offered", () => {
    const item = { ...plainPo.items[0], unitUnknown: true };
    po = { ...plainPo, items: [item] };
    const { unmount } = show();
    expect(screen.getByRole("button", { name: "Confirm receipt" })).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Arriving Widget"), { target: { value: "120" } });
    expect(screen.getByRole("button", { name: "Confirm receipt" })).toBeDisabled();
    expect(screen.getByTestId("confirm-reason")).toHaveTextContent(/is more than the 10 .*ordered/);
    unmount();
    po = { ...plainPo, status: "RECEIVED", items: [{ ...item, qtyReceived: "10" }] };
    show();
    expect(screen.getByText("This order is already fully received.")).toBeInTheDocument();
    expect(screen.queryByText(/added on top/)).toBeNull();
    expect(
      screen.getByText("These lines take no more than was ordered. Put the rest on a new order."),
    ).toBeInTheDocument();
  });

  it("scan: the first scan of an untouched prefilled line counts from 0, then adds 1", () => {
    show();
    const arriving = () => screen.getByLabelText("Arriving Widget") as HTMLInputElement;
    expect(arriving().value).toBe("10");
    fireEvent.click(screen.getByText("scan on order"));
    expect(arriving().value).toBe("1");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Confirm receipt" })).toBeEnabled();
    fireEvent.click(screen.getByText("scan on order"));
    expect(arriving().value).toBe("2");
  });

  it("scan: a line the clerk typed into keeps adding to what was typed", () => {
    show();
    fireEvent.change(screen.getByLabelText("Arriving Widget"), { target: { value: "4" } });
    fireEvent.click(screen.getByText("scan on order"));
    expect((screen.getByLabelText("Arriving Widget") as HTMLInputElement).value).toBe("5");
  });

  it("scan: 3 quick scans of the same code give arriving 3", () => {
    show();
    fireEvent.click(screen.getByText("scan on order x3"));
    expect((screen.getByLabelText("Arriving Widget") as HTMLInputElement).value).toBe("3");
  });

  it("scan: a code off the order adds nothing and answers missed (the bar's miss cue, not success)", () => {
    scanResults.length = 0;
    show();
    fireEvent.click(screen.getByText("scan off order"));
    expect(screen.getByRole("status")).toHaveTextContent("Not on this order: Gizmo");
    expect(screen.queryByLabelText("Arriving Gizmo")).toBeNull();
    expect((screen.getByLabelText("Arriving Widget") as HTMLInputElement).value).toBe("10");
    expect(scanResults[0]).toMatchObject({ created: false, missed: true });
  });

  it("damaged follows the line's unit: a part piece on a non-boxed line is kept", () => {
    show();
    fireEvent.change(screen.getByLabelText("Damaged Widget"), { target: { value: "1.5" } });
    expect(screen.getByTestId("accepted-i1")).toHaveTextContent("8.5");
  });

  it("Confirm is held while every line is at 0", () => {
    show();
    fireEvent.change(screen.getByLabelText("Arriving Widget"), { target: { value: "0" } });
    expect(screen.getByRole("button", { name: "Confirm receipt" })).toBeDisabled();
  });

  it("leave guard: unsaved entries ask before leaving; a saved receipt leaves without asking", async () => {
    leaveArgs.length = 0;
    post.mockResolvedValueOnce({ data: {} });
    show();
    expect(screen.getByTestId("leave-dialog")).toBeInTheDocument();
    const first = JSON.stringify(leaveArgs.at(-1).value);
    expect(leaveArgs.at(-1)).toMatchObject({ what: "receipt", ready: true });
    fireEvent.change(screen.getByLabelText("Damaged Widget"), { target: { value: "1" } });
    expect(JSON.stringify(leaveArgs.at(-1).value)).not.toBe(first);
    fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
    await waitFor(() => expect(leaveWithoutAsking).toHaveBeenCalled());
    expect(replace).toHaveBeenCalledWith("/purchase-orders/po1?received=1");
  });

  it("a 409 or 400 refusal says what to do and refetches the order", async () => {
    post.mockRejectedValueOnce({
      response: { status: 409, data: { message: "only 3 outstanding" } },
    });
    show();
    fireEvent.change(screen.getByLabelText("Arriving Widget"), { target: { value: "7" } });
    fireEvent.change(screen.getByLabelText("Damaged Widget"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
    await waitFor(() => expect(refetch).toHaveBeenCalled());
    // the typed values survive the refusal and the refetch
    expect((screen.getByLabelText("Arriving Widget") as HTMLInputElement).value).toBe("7");
    expect((screen.getByLabelText("Damaged Widget") as HTMLInputElement).value).toBe("2");
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringMatching(/refreshed/i), variant: "error" }),
    );
  });

  it("D3: after a lost response a failing order GET keeps the locked form and Retry, never the load error", async () => {
    post.mockRejectedValueOnce(new Error("timeout"));
    show();
    fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
    await screen.findByRole("button", { name: "Retry" });
    getFailed = true;
    refetch.mockResolvedValue({ isError: true, status: "error", data: po });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/Couldn't load this purchase order/)).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("D3: while the receipt is unconfirmed Cancel stays (it leaves through the guard's warning)", async () => {
    post.mockRejectedValueOnce(new Error("timeout"));
    show();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
    await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  describe("D3: 403/404 are definitive refusals (fixed copy, no lock)", () => {
    for (const status of [403, 404]) {
      it(`a ${status} shows fixed copy, never the server string, and does not lock`, async () => {
        post.mockRejectedValueOnce({
          response: { status, data: { message: "SECRET server text" } },
        });
        show();
        fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
        await waitFor(() =>
          expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" })),
        );
        const title = toast.mock.calls.find((c) => c[0].variant === "error")![0].title;
        expect(title).not.toMatch(/SECRET/);
        expect(title).toMatch(/Ask an admin/);
        expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
        expect(screen.getByRole("button", { name: "Confirm receipt" })).toBeEnabled();
        expect(screen.getByLabelText("Arriving Widget")).toBeEnabled();
        // Confirm again: nothing was frozen, so a NEW key goes out
        fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
        await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
        expect(post.mock.calls[1][2].headers["Idempotency-Key"]).not.toBe(
          post.mock.calls[0][2].headers["Idempotency-Key"],
        );
      });
    }

    for (const status of [401, 429, 500]) {
      it(`a ${status} keeps the lock (Retry, same key)`, async () => {
        post.mockRejectedValueOnce({ response: { status } });
        show();
        fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
        expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
        expect(screen.getByLabelText("Arriving Widget")).toBeDisabled();
      });
    }
  });

  it("Enter in a quantity field does not submit the receipt", async () => {
    show();
    await userEvent.type(screen.getByLabelText("Arriving Widget"), "{Enter}");
    await userEvent.type(screen.getByLabelText("Notes"), "x{Enter}");
    expect(post).not.toHaveBeenCalled();
  });

  it("says why Confirm is off", () => {
    show();
    fireEvent.change(screen.getByLabelText("Damaged Widget"), { target: { value: "11" } });
    expect(screen.getByTestId("confirm-reason")).toHaveTextContent(/damaged/i);
    fireEvent.change(screen.getByLabelText("Damaged Widget"), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText("Arriving Widget"), { target: { value: "0" } });
    expect(screen.getByTestId("confirm-reason")).toHaveTextContent(/at least one/i);
  });

  describe("scan mode (unscanned lines receive 0)", () => {
    const threeLines = () => {
      const base = plainPo.items[0];
      po = {
        ...plainPo,
        items: [
          base,
          { ...base, id: "i2", productId: "p2", product: { id: "p2", name: "Gadget", unit: "ea" } },
          {
            ...base,
            id: "i3",
            productId: "p3",
            product: { id: "p3", name: "Doohickey", unit: "ea" },
          },
        ],
      };
    };
    const val = (name: string) => (screen.getByLabelText(name) as HTMLInputElement).value;

    it("scanning 1 of 3 lines posts the scanned count and 0 for the other two", async () => {
      threeLines();
      post.mockResolvedValueOnce({ data: {} });
      show();
      expect(screen.queryByTestId("scan-mode")).toBeNull();
      fireEvent.click(screen.getByText("scan on order"));
      expect(screen.getByTestId("scan-mode")).toHaveTextContent(
        "Scan mode: unscanned lines receive 0",
      );
      fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
      expect(post.mock.calls[0][1].items).toEqual([
        { id: "i1", receivedQty: 1 },
        { id: "i2", receivedQty: 0 },
        { id: "i3", receivedQty: 0 },
      ]);
    });

    it("a line typed into before or after the first scan keeps its typed value", () => {
      threeLines();
      show();
      fireEvent.change(screen.getByLabelText("Arriving Gadget"), { target: { value: "4" } });
      fireEvent.click(screen.getByText("scan on order"));
      expect(val("Arriving Gadget")).toBe("4"); // typed before
      expect(val("Arriving Doohickey")).toBe("0"); // untouched, zeroed
      fireEvent.change(screen.getByLabelText("Arriving Doohickey"), { target: { value: "6" } });
      fireEvent.click(screen.getByText("scan on order"));
      expect(val("Arriving Doohickey")).toBe("6"); // typed after
      expect(val("Arriving Widget")).toBe("2");
    });

    it("the scan-mode notice is a status message", () => {
      threeLines();
      show();
      fireEvent.click(screen.getByText("scan on order"));
      expect(screen.getByTestId("scan-mode")).toHaveAttribute("role", "status");
    });

    it("a line with only damaged entered receives 0 once scanning starts", () => {
      threeLines();
      show();
      fireEvent.change(screen.getByLabelText("Damaged Gadget"), { target: { value: "3" } });
      fireEvent.click(screen.getByText("scan on order"));
      expect(val("Arriving Gadget")).toBe("0");
      expect(val("Damaged Gadget")).toBe("3");
    });

    it("a line that appears after a refetch in scan mode starts at 0", () => {
      threeLines();
      const ui = () => (
        <QueryClientProvider client={qcShared}>
          <ReceivePurchaseOrder id="po1" />
        </QueryClientProvider>
      );
      const qcShared = new QueryClient();
      const view = render(ui());
      fireEvent.click(screen.getByText("scan on order"));
      const base = po.items[0];
      po = {
        ...po,
        items: [
          ...po.items,
          {
            ...base,
            id: "i4",
            productId: "p4",
            product: { id: "p4", name: "Newcomer", unit: "ea" },
          },
        ],
      };
      view.rerender(ui());
      expect(val("Arriving Newcomer")).toBe("0");
    });
  });

  describe("a receipt that may or may not have been saved (Idempotency-Key)", () => {
    const LOCKED =
      "We couldn't confirm this receipt. Retry sends the same receipt and never posts it twice.";
    const keyOf = (n: number) => post.mock.calls[n][2].headers["Idempotency-Key"];
    const click = async (name: string, n: number) => {
      fireEvent.click(screen.getByRole("button", { name }));
      await waitFor(() => expect(post).toHaveBeenCalledTimes(n));
    };
    const confirm = (n: number) => click("Confirm receipt", n);
    const retry = (n: number) => click("Retry", n);
    const retryReady = () =>
      waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled());
    const landed = () => ({
      ...plainPo,
      status: "RECEIVED",
      items: [{ ...plainPo.items[0], qtyReceived: "10" }],
    });

    it("lost response, refetch shows it saved: locked with the fixed line, then redirect, no second POST", async () => {
      post.mockRejectedValueOnce(new Error("timeout"));
      let release: (v: unknown) => void = () => {};
      refetch.mockImplementationOnce(() => new Promise((r) => (release = r)));
      show();
      await confirm(1);
      expect(await screen.findByText(LOCKED)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Checking…" })).toBeDisabled();
      expect(screen.getByLabelText("Arriving Widget")).toBeDisabled();
      release({ data: landed() });
      await waitFor(() => expect(replace).toHaveBeenCalledWith("/purchase-orders/po1?received=1"));
      expect(post).toHaveBeenCalledTimes(1);
    });

    it("CQ-29: offline, Confirm tries the request and locks with Retry instead of pausing forever", async () => {
      onlineManager.setOnline(false);
      try {
        post.mockRejectedValueOnce(new Error("Network Error"));
        refetch.mockImplementationOnce(async () => ({
          isError: true,
          status: "error",
          data: landed(),
        }));
        show();
        await confirm(1);
        expect(await screen.findByText(LOCKED)).toBeInTheDocument();
        await retryReady();
        expect(screen.getByLabelText("Arriving Widget")).toBeDisabled();
      } finally {
        onlineManager.setOnline(true);
      }
    });

    it("(a) lost response, the refetch fails, then Retry: the identical body under the same key", async () => {
      post.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce({ data: {} });
      refetch.mockImplementationOnce(async () => ({
        isError: true,
        status: "error",
        data: landed(),
      }));
      show();
      fireEvent.change(screen.getByLabelText("Damaged Widget"), { target: { value: "2" } });
      await confirm(1);
      await retryReady();
      // a failed refetch hands back cached data: it must not read as "saved" nor unlock
      expect(screen.getByText(LOCKED)).toBeInTheDocument();
      expect(push).not.toHaveBeenCalled();
      await retry(2);
      expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);
      expect(keyOf(1)).toBe(keyOf(0));
    });

    it("a refetch that works and shows nothing saved still only offers Retry, same body and key", async () => {
      post.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce({ data: {} });
      show();
      await confirm(1);
      await retryReady();
      expect(screen.queryByRole("button", { name: "Confirm receipt" })).toBeNull();
      await retry(2);
      expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);
      expect(keyOf(1)).toBe(keyOf(0));
    });

    it("(b) lost response, then an edit attempt: every input is disabled and the value stays", async () => {
      post.mockRejectedValueOnce(new Error("timeout"));
      show();
      await confirm(1);
      await retryReady();
      for (const label of ["Arriving Widget", "Damaged Widget", "Notes", "Supplier reference"]) {
        expect(screen.getByLabelText(label)).toBeDisabled();
      }
      await userEvent.type(screen.getByLabelText("Arriving Widget"), "6"); // a disabled input takes no typing
      expect((screen.getByLabelText("Arriving Widget") as HTMLInputElement).value).toBe("10");
    });

    it("a 5xx is treated like a lost response", async () => {
      post.mockRejectedValueOnce({ response: { status: 503 } });
      show();
      await confirm(1);
      expect(await screen.findByText(LOCKED)).toBeInTheDocument();
    });

    it.each([400, 403, 404, 409])(
      "D3: a %i answering a Retry keeps the lock and the same key (the first send may have saved)",
      async (status) => {
        post
          .mockRejectedValueOnce(new Error("timeout"))
          .mockRejectedValueOnce({ response: { status, data: { message: "x" } } })
          .mockResolvedValueOnce({ data: {} });
        show();
        await confirm(1);
        await retryReady();
        await retry(2);
        await retryReady();
        expect(screen.queryByRole("button", { name: "Confirm receipt" })).toBeNull();
        expect(screen.getByLabelText("Arriving Widget")).toBeDisabled();
        await retry(3);
        expect(keyOf(1)).toBe(keyOf(0));
        expect(keyOf(2)).toBe(keyOf(0));
        expect(post.mock.calls[2][1]).toEqual(post.mock.calls[0][1]);
      },
    );

    it("IDEMPOTENCY_KEY_CONFLICT: says it was already saved, links to the order, never re-posts", async () => {
      post.mockRejectedValueOnce({
        response: { status: 409, data: { code: "IDEMPOTENCY_KEY_CONFLICT" } },
      });
      show();
      await confirm(1);
      expect(await screen.findByText("This receipt was already saved.")).toBeInTheDocument();
      expect(refetch).toHaveBeenCalled();
      expect(screen.getByRole("link", { name: "Back to the order" })).toHaveAttribute(
        "href",
        "/purchase-orders/po1",
      );
      expect(screen.getByRole("button", { name: "Confirm receipt" })).toBeDisabled();
      expect(post).toHaveBeenCalledTimes(1);
    });

    it("a plain 409, then Confirm: a new key (nothing was committed)", async () => {
      post
        .mockRejectedValueOnce({ response: { status: 409, data: { message: "changed" } } })
        .mockResolvedValueOnce({ data: {} });
      show();
      await confirm(1);
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Confirm receipt" })).toBeEnabled(),
      );
      await confirm(2);
      expect(keyOf(1)).not.toBe(keyOf(0));
    });
  });

  it("a double-click on Confirm posts once", async () => {
    let finish: (v: unknown) => void = () => {};
    post.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    show();
    const form = screen.getByRole("button", { name: "Confirm receipt" }).closest("form")!;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(post).toHaveBeenCalledTimes(1);
    finish({ data: {} });
    await waitFor(() => expect(replace).toHaveBeenCalled());
  });

  it.each(["CLOSED", "CANCELLED"])("W-3632: a %s order names Reopen, which it offers", (status) => {
    po = { ...plainPo, status };
    show();
    expect(
      screen.getByText(
        `PO-0007 is ${status.toLowerCase()}; open the order and press Reopen first.`,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to the order" })).toBeInTheDocument();
  });

  it("W-3632: a closed, fully received order names Reopen too: once reopened it takes more", () => {
    po = { ...plainPo, status: "CLOSED", items: [{ ...plainPo.items[0], qtyReceived: "10" }] };
    show();
    expect(
      screen.getByText("PO-0007 is closed; open the order and press Reopen first."),
    ).toBeInTheDocument();
  });

  it("the page heading is the only h1-level title (the top bar owns h1) and inputs are 44px tall", () => {
    const { container } = show();
    expect(container.querySelector("h1")).toBeNull();
    expect(screen.getByRole("heading", { level: 2, name: "Receive PO-0007" })).toBeInTheDocument();
    expect(screen.getByLabelText("Arriving Widget").className).toContain("min-h-[44px]");
  });

  it("after a refusal, a refetch showing nothing left says the order is already fully received", async () => {
    post.mockRejectedValueOnce({ response: { status: 409, data: { message: "x" } } });
    show();
    fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
    await waitFor(() => expect(refetch).toHaveBeenCalled());
    po = {
      ...plainPo,
      status: "RECEIVED",
      items: [{ ...plainPo.items[0], qtyReceived: "10" }],
    };
    refetch.mockClear();
    fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "n" } }); // re-render with the new order
    expect(await screen.findByText("This order is already fully received.")).toBeInTheDocument();
  });

  describe("W-3632: refused because someone else received the delivery meanwhile", () => {
    const received = (...qty: string[]) => {
      const base = plainPo.items[0];
      const second = {
        ...base,
        id: "i2",
        productId: "p2",
        product: { id: "p2", name: "Gadget", unit: "ea" },
      };
      return {
        ...plainPo,
        status: "PARTIAL",
        items: [base, second].map((i, n) => ({ ...i, qtyReceived: qty[n] })),
      };
    };
    const val = (name: string) => (screen.getByLabelText(name) as HTMLInputElement).value;
    const type = (name: string, value: string) =>
      fireEvent.change(screen.getByLabelText(name), { target: { value } });
    const confirmButton = () => screen.getByRole("button", { name: "Confirm receipt" });
    /** The first person's receipt is in; this page still shows nothing received and is refused (409). */
    const refused = (fresh: unknown, status = 409) => {
      po = received("0", "0");
      post.mockRejectedValueOnce({ response: { status, data: { message: "only 0 outstanding" } } });
      refetch.mockImplementationOnce(async () => ({ data: (po = fresh) }));
    };

    it("12 and 10 of 10 and 10 typed by two people: the second press books nothing more", async () => {
      refused(received("12", "10"));
      show();
      type("Arriving Widget", "12");
      type("Damaged Widget", "1");
      type("Arriving Gadget", "10");
      type("Notes", "Pallet 2");
      type("Supplier reference", "DN-77");
      fireEvent.click(screen.getByRole("button", { name: "Add cost" }));
      type("Cost amount", "5");
      fireEvent.click(confirmButton());
      fireEvent.click(await screen.findByRole("button", { name: "Confirm without it" }));
      await answered();
      expect([val("Arriving Widget"), val("Damaged Widget"), val("Arriving Gadget")]).toEqual([
        "0",
        "0",
        "0",
      ]);
      expect([val("Notes"), val("Supplier reference"), val("Cost amount")]).toEqual([
        "Pallet 2",
        "DN-77",
        "5",
      ]);
      expect(confirmButton()).toBeDisabled();
      fireEvent.submit(confirmButton().closest("form")!);
      expect(post).toHaveBeenCalledTimes(1);
      expect(resetNote()).toHaveTextContent("Widget, Gadget");
    });

    it("2 more typed on purpose after the refusal still go in, on top of what is there now", async () => {
      refused(received("12", "10"));
      post.mockResolvedValueOnce({ data: {} });
      show();
      type("Arriving Widget", "12");
      fireEvent.click(confirmButton());
      await answered();
      type("Arriving Widget", "2");
      fireEvent.click(confirmButton());
      await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
      expect(post.mock.calls[1][1].items).toEqual([
        { id: "i1", receivedQty: 2, receivedBefore: 12 },
        { id: "i2", receivedQty: 0 },
      ]);
    });

    it("partly received meanwhile: that count goes to what is still to come, the other stays", async () => {
      refused(received("4", "0"), 400);
      show();
      type("Arriving Widget", "12");
      type("Arriving Gadget", "3");
      fireEvent.click(confirmButton());
      await answered();
      expect([val("Arriving Widget"), val("Arriving Gadget")]).toEqual(["6", "3"]);
    });

    it("a line counted as 0 stays 0, also when somebody received some of it", async () => {
      refused(received("12", "4"));
      show();
      type("Arriving Widget", "12");
      type("Arriving Gadget", "0");
      fireEvent.click(confirmButton());
      await answered();
      expect([val("Arriving Widget"), val("Arriving Gadget")]).toEqual(["0", "0"]);
      expect(resetNote()).not.toHaveTextContent("Gadget");
    });

    it("scanned counts go to 0, and the next scan counts from 0", async () => {
      refused(received("4", "0"));
      show();
      fireEvent.click(screen.getByText("scan on order x3"));
      fireEvent.click(confirmButton());
      await answered();
      expect([val("Arriving Widget"), val("Arriving Gadget")]).toEqual(["0", "0"]);
      fireEvent.click(screen.getByText("scan on order"));
      expect(val("Arriving Widget")).toBe("1");
    });

    it("scans on a pallet: only the line somebody received goes back, the others keep their count", async () => {
      refused(received("0", "4"));
      show();
      fireEvent.click(screen.getByText("scan on order x3"));
      type("Arriving Gadget", "10");
      fireEvent.click(confirmButton());
      await answered();
      expect([val("Arriving Widget"), val("Arriving Gadget")]).toEqual(["3", "0"]);
      fireEvent.click(screen.getByText("scan on order"));
      expect(val("Arriving Widget")).toBe("4");
    });

    it("a press while the page reads the order again sends nothing", async () => {
      refused(received("12", "10"));
      let release: () => void = () => {};
      refetch.mockReset();
      refetch.mockImplementationOnce(
        () => new Promise((r) => (release = () => r({ data: (po = received("12", "10")) }))),
      );
      show();
      type("Arriving Widget", "12");
      fireEvent.click(confirmButton());
      await waitFor(() => expect(refetch).toHaveBeenCalled());
      fireEvent.submit(screen.getByLabelText("Notes").closest("form")!);
      await act(async () => release());
      await answered();
      expect(post).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["nothing was received meanwhile", () => ({ data: received("0", "0") })],
      ["the order could not be read again", () => ({ isError: true, data: received("12", "10") })],
    ])("%s: everything typed stays", async (_name, answer) => {
      refused(null);
      refetch.mockReset();
      refetch.mockImplementationOnce(async () => answer());
      show();
      type("Arriving Widget", "12");
      fireEvent.click(confirmButton());
      await answered();
      expect(toast.mock.calls[0][0].title).toMatch(/refreshed/i);
      expect(val("Arriving Widget")).toBe("12");
    });
  });

  describe("W-3632: the page reads the order again between the count and Confirm", () => {
    let stock: number[] = []; // accepted pieces, per line
    /** The server's rule: more than is still to come goes in only on the received figure it has now. */
    const receiveAtServer = (items: any[]) => {
      const over = (i: any, n: number) =>
        i.receivedQty > Math.max(0, 10 - Number(po.items[n].qtyReceived)) &&
        i.receivedBefore !== Number(po.items[n].qtyReceived);
      if (items.some(over)) throw { response: { status: 400, data: { message: "only 0" } } };
      const now = (i: any, n: number) => Number(po.items[n].qtyReceived) + i.receivedQty;
      stock = items.map((i, n) => (stock[n] ?? 0) + i.receivedQty - (i.damagedQty ?? 0));
      po = {
        ...po,
        items: po.items.map((i: any, n: number) => ({ ...i, qtyReceived: `${now(items[n], n)}` })),
      };
    };
    const colleague = (...qty: number[]) =>
      receiveAtServer(qty.map((receivedQty) => ({ receivedQty, receivedBefore: 0 })));
    const val = (name: string) => (screen.getByLabelText(name) as HTMLInputElement).value;
    const type = (name: string, value: string) =>
      fireEvent.change(screen.getByLabelText(name), { target: { value } });
    const press = async () => {
      toast.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
      await answered();
    };
    const receipts = () => post.mock.calls.filter(([url]) => !/charges/.test(url));
    const open = async (pack?: number, ...others: string[]) => {
      const item = { ...plainPo.items[0], packSize: pack ?? null };
      const more = others.map((name) => ({
        ...item,
        id: name,
        productId: name,
        product: { ...item.product, id: name, name },
      }));
      po = { ...plainPo, status: "PARTIAL", items: [item, ...more] };
      show();
      await screen.findByText("Receive PO-0007");
    };
    const addCost = async () => {
      const reads = get.mock.calls.length;
      fireEvent.click(screen.getByRole("button", { name: "Add cost" }));
      type("Cost label", "Freight");
      type("Cost amount", "5");
      fireEvent.click(screen.getByRole("button", { name: /^Add/ }));
      await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(reads));
      await waitFor(() => expect(screen.queryByLabelText("Cost amount")).toBeNull());
      toast.mockClear();
    };
    const reconnect = async () => {
      const reads = get.mock.calls.length;
      act(() => onlineManager.setOnline(false));
      act(() => onlineManager.setOnline(true));
      await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(reads));
    };
    const left = (text: RegExp) => screen.findByText(text);

    beforeEach(() => {
      realRead = true;
      stock = [];
      get.mockReset();
      get.mockImplementation(async () => ({ data: po }));
      post.mockImplementation(async (url: string, body: any) => {
        if (!/charges/.test(url)) receiveAtServer(body.items);
        return { data: {} };
      });
    });
    afterEach(() => act(() => onlineManager.setOnline(true)));

    it.each([
      ["an extra cost is added", addCost],
      ["the connection comes back", reconnect],
    ])("12 typed, a colleague confirms 12, %s: Confirm books nothing", async (_n, reRead) => {
      await open();
      type("Arriving Widget", "12");
      colleague(12);
      await reRead();
      await left(/, 0 left/);
      await press();
      expect(stock).toEqual([12]);
      expect(val("Arriving Widget")).toBe("0");
      expect(resetNote()).toHaveTextContent("Widget");
    });

    it("only damaged typed before the order is read again: the count beside it is as old", async () => {
      await open();
      type("Damaged Widget", "1");
      colleague(10);
      await reconnect();
      await left(/, 0 left/);
      await press();
      expect(stock).toEqual([10]);
    });

    it("scans before and after it make one count, which is as old as its first scan", async () => {
      await open();
      fireEvent.click(screen.getByText("scan on order x3"));
      colleague(10);
      await reconnect();
      await left(/, 0 left/);
      fireEvent.click(screen.getByText("scan on order"));
      await press();
      expect(stock).toEqual([10]);
      expect(val("Arriving Widget")).toBe("0");
    });

    it("boxes typed before it stay old when only the pieces change", async () => {
      await open(2);
      type("Arriving boxes Widget", "6");
      colleague(12);
      await reconnect();
      await left(/, 0 .*left/);
      type("Arriving pieces Widget", "1");
      await press();
      expect(stock).toEqual([12]);
    });

    it.each([
      ["12 corrected to 13", undefined, "Arriving Widget", "12", "13", "1", 13],
      ["a 1 typed before, the 2 of 12 after", undefined, "Arriving Widget", "1", "12", "1", 13],
      ["6 before, 2 after", undefined, "Arriving Widget", "6", "2", "2", 14],
      ["6 boxes corrected to 7", 2, "Arriving boxes Widget", "6", "7", "1", 14],
    ])(
      "%s: a count started before it is refused once, then goes in on purpose",
      async (_n, pack, field, before, after, onPurpose, inAll) => {
        await open(pack);
        type(field, before);
        colleague(12);
        await reconnect();
        await left(/, 0 .*left/);
        type(field, after);
        await press();
        expect(stock).toEqual([12]);
        expect(val(field)).toBe("0");
        type(field, onPurpose);
        await press();
        expect(stock).toEqual([inAll]);
      },
    );

    it.each([
      ["a piece line", undefined, "Arriving Widget", "2"],
      ["a box line", 2, "Arriving boxes Widget", "1"],
    ])("%s: a count started after it goes in with one press", async (_n, pack, field, value) => {
      await open(pack);
      colleague(12);
      await reconnect();
      await left(/, 0 .*left/);
      type(field, value);
      await press();
      expect(receipts()).toHaveLength(1);
      expect(stock).toEqual([14]);
    });

    it.each([
      ["0", 3],
      ["1", 2],
    ])(
      "a colleague receives the Widget, 3 Gadget counted with %s damaged: they stay and book %i",
      async (damaged, accepted) => {
        await open(undefined, "Gadget");
        type("Arriving Gadget", "3");
        type("Damaged Gadget", damaged);
        colleague(10, 0);
        await press();
        expect(stock).toEqual([10, 0]);
        expect([val("Arriving Widget"), val("Arriving Gadget"), val("Damaged Gadget")]).toEqual([
          "0",
          "3",
          damaged,
        ]);
        expect(resetNote()).toHaveTextContent("Widget");
        expect(resetNote()).not.toHaveTextContent("Gadget");
        await press();
        expect(stock).toEqual([10, accepted]);
      },
    );

    it("the sentence about a reset drops a line when its count changes, and all of it on a press", async () => {
      await open(undefined, "Gadget");
      type("Arriving Widget", "12");
      type("Arriving Gadget", "3");
      colleague(4, 2);
      await press();
      type("Notes", "Pallet 2");
      expect(resetNote()).toHaveAttribute("role", "alert");
      expect(resetNote()).toHaveTextContent("Widget, Gadget");
      type("Arriving Widget", "5");
      expect(resetNote()).toHaveTextContent("Gadget");
      expect(resetNote()).not.toHaveTextContent("Widget");
      await press();
      expect(resetNote()).toBeNull();
    });

    it("damaged typed before it, the pieces scanned after it: one count, as old as the damaged", async () => {
      await open();
      type("Damaged Widget", "1");
      colleague(12);
      await reconnect();
      await left(/, 0 left/);
      fireEvent.click(screen.getByText("scan on order x3"));
      await press();
      expect(stock).toEqual([12]);
      expect(val("Arriving Widget")).toBe("0");
    });

    // Typing 6 over a 6 fires `input` but no change: the value is the same.
    const typeOver = (name: string) => fireEvent.input(screen.getByLabelText(name));

    it.each([
      ["a piece line", undefined, "Arriving Widget", "11"],
      ["the boxes of a box line", 2, "Arriving boxes Widget", "6"],
      ["the loose pieces of a box line", 2, "Arriving pieces Widget", "1"],
    ])(
      "%s: the figure on screen typed over with itself before it is a count",
      async (_n, pack, field, after) => {
        await open(pack);
        typeOver(field);
        colleague(10);
        await reconnect();
        await left(/, 0 .*left/);
        type(field, after);
        await press();
        expect(stock).toEqual([10]);
        expect(val(field)).toBe("0");
      },
    );

    it("the same figure typed over, nobody else received: goes in with one press", async () => {
      await open();
      typeOver("Arriving Widget");
      await reconnect();
      await press();
      expect(receipts()).toHaveLength(1);
      expect(stock).toEqual([10]);
    });

    it("real key presses: the new figure wins, on a piece line and in both box fields", async () => {
      await open();
      await userEvent.clear(screen.getByLabelText("Arriving Widget"));
      await userEvent.type(screen.getByLabelText("Arriving Widget"), "12");
      expect(Number(val("Arriving Widget"))).toBe(12);
      cleanup();
      await open(2);
      await userEvent.clear(screen.getByLabelText("Arriving boxes Widget"));
      await userEvent.type(screen.getByLabelText("Arriving boxes Widget"), "6");
      await userEvent.type(screen.getByLabelText("Arriving pieces Widget"), "1");
      await press();
      expect(stock).toEqual([13]);
    });

    it("only passing through the field is no count: the line follows the order, one press", async () => {
      await open();
      fireEvent.focus(screen.getByLabelText("Arriving Widget"));
      fireEvent.blur(screen.getByLabelText("Arriving Widget"));
      colleague(10);
      await reconnect();
      await left(/, 0 left/);
      expect(val("Arriving Widget")).toBe("0");
      type("Arriving Widget", "2");
      await press();
      expect(receipts()).toHaveLength(1);
      expect(stock).toEqual([12]);
    });

    it("a lost answer never reads the colleague's receipt as this one", async () => {
      await open();
      type("Arriving Widget", "12");
      colleague(12);
      await reconnect();
      await left(/, 0 left/);
      post.mockRejectedValueOnce(new Error("timeout"));
      fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled());
      expect(replace).not.toHaveBeenCalled();
    });

    it("nobody else received: an extra cost, then Confirm, goes in with one press", async () => {
      await open();
      type("Arriving Widget", "12");
      await addCost();
      await press();
      expect(receipts()).toHaveLength(1);
      expect(stock).toEqual([12]);
    });
  });

  describe("D2 minors", () => {
    const LOCKED =
      "We couldn't confirm this receipt. Retry sends the same receipt and never posts it twice.";
    const keyOf = (n: number) => post.mock.calls[n][2].headers["Idempotency-Key"];

    it.each([401, 429])(
      "a %i keeps the lock and the key (only 400/409 rotate it)",
      async (status) => {
        post.mockRejectedValueOnce({ response: { status } }).mockResolvedValueOnce({ data: {} });
        show();
        fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
        expect(await screen.findByText(LOCKED)).toBeInTheDocument();
        await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled());
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
        expect(keyOf(1)).toBe(keyOf(0));
        expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);
      },
    );

    it("while locked the leave guard warns the receipt may already be saved (fixed copy)", async () => {
      leaveArgs.length = 0;
      post.mockRejectedValueOnce(new Error("timeout"));
      show();
      expect(leaveArgs.at(-1).warning).toBeUndefined();
      fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
      await screen.findByText(LOCKED);
      const last = leaveArgs.at(-1);
      expect(last.warning.description).toMatch(/may already be saved/i);
      // held even if nothing was typed: the guard value changes when the lock starts
      expect(JSON.stringify(last.value)).not.toBe(JSON.stringify(leaveArgs[0].value));
    });

    it("while the post-failure refetch runs, Retry reads Checking…", async () => {
      post.mockRejectedValueOnce(new Error("timeout"));
      let release: (v: unknown) => void = () => {};
      refetch.mockImplementationOnce(() => new Promise((r) => (release = r)));
      show();
      fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
      const busy = await screen.findByRole("button", { name: "Checking…" });
      expect(busy).toBeDisabled();
      release({ data: po });
      expect(await screen.findByRole("button", { name: "Retry" })).toBeEnabled();
    });
  });
});
