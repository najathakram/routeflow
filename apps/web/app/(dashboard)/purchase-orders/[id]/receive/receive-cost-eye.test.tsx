import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { CostPage } from "@/test-utils/cost-page";
import { ReceivePurchaseOrder } from "./ReceivePurchaseOrder";

/** W-3786: the damaged value and the expected costs on the receive page follow the one eye. */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/components/record-kit/record-leave-guard", () => ({
  useRecordLeaveGuard: () => ({ dirty: false, dialog: null, leaveWithoutAsking: jest.fn() }),
}));
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  getStoredUser: () => ({ role: "TENANT_ADMIN" }),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
const mockPo = {
  ...{ id: "po1", poNumber: "PO-0007", status: "SENT" },
  supplier: { id: "s1", name: "Acme Supply" },
  items: [
    {
      ...{ id: "i1", productId: "p1", product: { id: "p1", name: "Widget", unit: "ea" } },
      ...{ qtyOrdered: "10", qtyReceived: "0", unitCost: "17.38", totalCost: "173.80" },
    },
  ],
  charges: [
    { id: "c1", poId: "po1", kind: "ESTIMATE", basis: "VALUE", label: "Freight", amount: 12.57 },
    { id: "c2", poId: "po1", kind: "ESTIMATE", basis: "VALUE", label: "Duty", amount: 1.02 },
  ],
};
const mockMutation = () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false });
jest.mock("@/lib/api/inventory", () => ({
  usePurchaseOrder: () => ({ data: mockPo, isLoading: false, isError: false }),
  useReceivePurchaseOrder: () => mockMutation(),
  useAddPoCharge: () => mockMutation(),
  useVoidPoCharge: () => mockMutation(),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [{ id: "p1", name: "Widget", sku: "W-1" }] }),
}));
jest.mock("../../../inventory/_components/PurchaseOrderScanBar", () => ({
  PurchaseOrderScanBar: () => null,
}));

const COSTS = ["$34.76", "$12.57", "$1.02", "$13.59"]; // 2 damaged at 17.38, freight, duty, their total
const seen = () => COSTS.filter((c) => document.body.innerHTML.includes(c));
const open = (page: { start?: "hidden" | "shown"; mayShow?: boolean } = {}) => {
  render(
    <CostPage {...page}>
      <ReceivePurchaseOrder id="po1" />
    </CostPage>,
  );
  fireEvent.change(screen.getByLabelText("Damaged Widget"), { target: { value: "2" } });
};
const eyes = () => screen.queryAllByRole("button", { name: /^(show|hide) cost$/i });

it("hidden: no cost, the count and what was damaged stay; one eye shows them", () => {
  open();
  expect(seen()).toEqual([]);
  expect(screen.getByText(/Damaged value/)).toBeInTheDocument();
  expect(screen.getByTestId("accepted-i1")).toHaveTextContent("8");
  fireEvent.click(eyes()[0]!);
  expect(seen()).toEqual(COSTS);
});

it.each([
  ["starts shown", { start: "shown" as const }, COSTS],
  ["no right to see costs", { mayShow: false }, []],
])("%s", (_, page, expected) => {
  open(page);
  expect(seen()).toEqual(expected);
  expect(eyes()).toHaveLength(expected.length ? 1 : 0);
});

it("a cost can be typed while hidden, and voiding one asks without its amount", () => {
  open();
  fireEvent.click(screen.getByRole("button", { name: "Add cost" }));
  fireEvent.change(screen.getByLabelText("Cost amount"), { target: { value: "5" } });
  expect(screen.getByLabelText("Cost amount")).toHaveDisplayValue(/5/);
  fireEvent.click(screen.getByRole("button", { name: "Void Freight" }));
  expect(screen.getByText(/^Freight will no longer count/)).toBeInTheDocument();
  expect(seen()).toEqual([]);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Show cost" }));
  expect(screen.getByText(/^Freight \(\$12\.57\) will no longer count/)).toBeInTheDocument();
});
