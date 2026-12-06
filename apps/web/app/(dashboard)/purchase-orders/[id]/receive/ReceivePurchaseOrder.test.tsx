import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReceivePurchaseOrder } from "./ReceivePurchaseOrder";

const push = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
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

const refetch = jest.fn();
const post = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { post: (...a: unknown[]) => post(...a), get: jest.fn() },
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
  usePurchaseOrder: () => ({ data: po, isLoading: false, isError: false, refetch }),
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
beforeEach(() => {
  jest.clearAllMocks();
  po = plainPo;
});

describe("ReceivePurchaseOrder", () => {
  it("posts notes, supplier ref, damaged and one Idempotency-Key per page open", async () => {
    post.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ data: {} });
    show();
    fireEvent.change(screen.getByLabelText("Damaged Widget"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Pallet 2 crushed" } });
    fireEvent.change(screen.getByLabelText("Supplier reference"), { target: { value: "DN-77" } });
    expect(screen.getByTestId("accepted-i1")).toHaveTextContent("8");

    fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    // The first try failed; the clerk retries the same page: the SAME key, so the server applies it once.
    fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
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
    await waitFor(() => expect(push).toHaveBeenCalledWith("/purchase-orders/po1?received=1"));
  });

  it("holds Confirm while damaged is above arriving", () => {
    show();
    fireEvent.change(screen.getByLabelText("Damaged Widget"), { target: { value: "11" } });
    expect(screen.getByRole("button", { name: "Confirm receipt" })).toBeDisabled();
  });

  it("B1479 (moved from the old modal): 48 boxes of 3 ordered warns, shows pieces, holds Confirm", () => {
    po = {
      ...plainPo,
      items: [{ ...plainPo.items[0], qtyOrdered: "72", packSize: 24, unitCost: "0.5" }],
    };
    show();
    expect(screen.getByTestId("receive-line-total")).toHaveTextContent("= 72 pcs");
    fireEvent.change(screen.getByLabelText("Arriving boxes Widget"), { target: { value: "48" } });
    expect(screen.getByTestId("receive-line-total")).toHaveTextContent("= 1,152 pcs");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "48 boxes is more than the 3 boxes ordered.",
    );
    expect(screen.getByRole("button", { name: "Confirm receipt" })).toBeDisabled();
    expect(post).not.toHaveBeenCalled();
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

  it("scan: a code off the order adds nothing and answers refused (the miss cue, not success)", () => {
    scanResults.length = 0;
    show();
    fireEvent.click(screen.getByText("scan off order"));
    expect(screen.getByRole("status")).toHaveTextContent("Not on this order: Gizmo");
    expect(screen.queryByLabelText("Arriving Gizmo")).toBeNull();
    expect((screen.getByLabelText("Arriving Widget") as HTMLInputElement).value).toBe("10");
    expect(scanResults[0]).toMatchObject({ created: false, refused: true });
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
    expect(push).toHaveBeenCalledWith("/purchase-orders/po1?received=1");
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
  });

  describe("Idempotency-Key after a refused receipt", () => {
    const refuse = () =>
      post.mockRejectedValueOnce({ response: { status: 409, data: { message: "changed" } } });
    const keyOf = (n: number) => post.mock.calls[n][2].headers["Idempotency-Key"];
    const confirm = async (n: number) => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm receipt" }));
      await waitFor(() => expect(post).toHaveBeenCalledTimes(n));
    };

    it("an identical retry reuses the key", async () => {
      refuse();
      post.mockResolvedValueOnce({ data: {} });
      show();
      await confirm(1);
      await confirm(2);
      expect(keyOf(1)).toBe(keyOf(0));
    });

    it("a changed entry after a failed POST mints a new key", async () => {
      refuse();
      post.mockResolvedValueOnce({ data: {} });
      show();
      await confirm(1);
      fireEvent.change(screen.getByLabelText("Arriving Widget"), { target: { value: "6" } });
      await confirm(2);
      expect(keyOf(1)).not.toBe(keyOf(0));
      expect(post.mock.calls[1][1].items[0].receivedQty).toBe(6);
    });
  });
});
