import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReceivePurchaseOrder } from "./ReceivePurchaseOrder";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/components/record-kit/record-leave-guard", () => ({
  useRecordLeaveGuard: () => ({
    dirty: false,
    dialog: null,
    leaveWithoutAsking: (go: () => void) => go(),
  }),
}));
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  getStoredUser: () => ({ role: "TENANT_ADMIN" }),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
const post = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { post: (...a: unknown[]) => post(...a), get: jest.fn() },
}));
const po = {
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
  charges: [
    { id: "c1", poId: "po1", kind: "ESTIMATE", basis: "VALUE", label: "Freight", amount: 12.5 },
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
jest.mock("../../../inventory/_components/PurchaseOrderScanBar", () => ({
  PurchaseOrderScanBar: () => null,
}));

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ReceivePurchaseOrder id="po1" />
    </QueryClientProvider>,
  );

beforeEach(() => post.mockReset().mockResolvedValue({ data: {} }));

describe("ReceivePurchaseOrder: expected extra costs (W-1482 E1)", () => {
  it("shows the order's charges as Expected, between the lines and Confirm", () => {
    show();
    const section = screen.getByRole("heading", { name: "Expected extra costs" });
    const confirm = screen.getByRole("button", { name: "Confirm receipt" });
    expect(screen.getByText("Freight")).toBeTruthy();
    expect(screen.getByText("Expected")).toBeTruthy();
    expect(
      section.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByLabelText("Damaged Widget").compareDocumentPosition(section)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("adding a cost posts to the charges route and never posts a receipt", async () => {
    show();
    fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "Add expected cost" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const [url, body, cfg] = post.mock.calls[0];
    expect(url).toBe("/inventory/purchase-orders/po1/charges");
    expect(body).toEqual({ amount: 5, basis: "VALUE" });
    expect(cfg.headers["Idempotency-Key"]).toEqual(expect.any(String));
  });
});
