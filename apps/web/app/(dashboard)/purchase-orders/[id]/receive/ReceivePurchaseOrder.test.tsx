import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  usePurchaseOrder: () => ({ data: po, isLoading: false, isError: false, refetch: jest.fn() }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [{ id: "p1", name: "Widget", sku: "W-1" }] }),
  useProducts: () => ({ data: { data: [] }, isFetching: false }),
}));
// The bar is mocked only at its prop boundary: a "scan" calls onAdd as the real bar does, and the hint shows.
jest.mock("../../../inventory/_components/PurchaseOrderScanBar", () => ({
  PurchaseOrderScanBar: ({ onAdd, hint }: any) => (
    <div>
      <button type="button" onClick={() => onAdd({ id: "p1", name: "Widget" }, "UNIT")}>
        scan on order
      </button>
      <button type="button" onClick={() => onAdd({ id: "p9", name: "Gizmo" }, "UNIT")}>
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

  it("scan: a code on the order bumps that line's arriving; one off the order adds nothing", () => {
    show();
    const arriving = () => screen.getByLabelText("Arriving Widget") as HTMLInputElement;
    expect(arriving().value).toBe("10");
    fireEvent.click(screen.getByText("scan on order"));
    expect(arriving().value).toBe("11"); // 10 outstanding + 1 scanned
    expect(screen.getByRole("alert")).toHaveTextContent("11 is more than the 10");

    fireEvent.click(screen.getByText("scan off order"));
    expect(screen.getByRole("status")).toHaveTextContent("Not on this order: Gizmo");
    expect(screen.queryByLabelText("Arriving Gizmo")).toBeNull();
    expect(arriving().value).toBe("11"); // untouched by the off-order scan
  });
});
