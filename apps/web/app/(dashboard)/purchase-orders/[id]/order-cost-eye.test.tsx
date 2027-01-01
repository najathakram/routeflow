import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { CostPage } from "@/test-utils/cost-page";
import { PurchaseOrderDetail } from "./PurchaseOrderDetail";

/** W-3786: every cost on a purchase order's page, its reconciliation and its freight card follows the one eye. */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/components/record-kit/record-leave-guard", () => ({
  useRecordLeaveGuard: () => ({ dirty: false, dialog: null }),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  getStoredUser: () => ({ role: "TENANT_ADMIN" }),
}));
jest.mock("@/lib/read-only-gate", () => ({
  WriteButton: jest.requireActual("@routeflow/ui/web").Button,
}));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => true }));
jest.mock("@/lib/api/plan-flags", () => ({
  usePlanFlag: () => ({ enabled: true, resolved: true, failed: false }),
}));
const qv = (qty: number, value: number) => ({ qty, value });
const mockRecon = {
  bill: { id: "b1", billNumber: "INV-9", status: "APPROVED" },
  rows: [
    {
      ...{ productId: "p1", ordered: qv(10, 173.81), received: qv(8, 139.04) },
      ...{ billed: qv(8, 144.04) },
      variance: { ...qv(0, 5.01), valueWithinCent: false, qtyMatched: true },
    },
  ],
  notOnPo: [{ productId: null, qty: 1, value: 15.51 }],
  totals: {
    ...{ ordered: 173.82, received: 139.05, billed: 159.55 },
    ...{ variance: 20.52, roundingCents: 3 },
  },
};
jest.mock("@/lib/api/vendor-bills", () => ({
  usePoReconciliation: () => ({ data: mockRecon, isError: false }),
  useVendorBills: () => ({
    data: { data: [{ id: "b2", billNumber: "FRT-1", status: "OPEN", totalOwed: 151.17 }] },
  }),
}));
let mockCostVisible = true;
const mockPo = () => ({
  ...{ id: "po1", poNumber: "PO-0007", status: "SENT", totalAmount: "173.80" },
  costVisible: mockCostVisible,
  supplier: { id: "s1", name: "Acme Supply", isActive: true },
  items: [{ id: "i1", productId: "p1", qtyOrdered: "10", qtyReceived: "8", unitCost: "17.38" }],
  receipts: [
    {
      ...{ id: "r1", at: "2026-10-01T00:00:00Z", productId: "p1", productName: "Acme Soda" },
      ...{ kind: "RECEIPT", quantity: 8, unitCost: 17.39 },
    },
  ],
  charges: [
    {
      ...{ id: "c1", poId: "po1", kind: "ACTUAL", vendorBillId: "b2", vendorBillNumber: "FRT-1" },
      ...{ basis: "VALUE", label: "Freight", amount: 12.57, voidedAt: null },
    },
  ],
});
const mockMutation = () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false });
jest.mock("@/lib/api/inventory", () => ({
  usePurchaseOrder: () => ({ data: mockPo(), isLoading: false, isError: false }),
  useSendPurchaseOrder: () => mockMutation(),
  useClosePurchaseOrder: () => mockMutation(),
  useCancelPurchaseOrder: () => mockMutation(),
  useReopenPurchaseOrder: () => mockMutation(),
  usePurchaseOrderPdf: () => mockMutation(),
  useUpdatePurchaseOrder: () => mockMutation(),
  useAddPoCharge: () => mockMutation(),
  usePoChargeAction: () => mockMutation(),
  useSuppliers: () => ({ data: [] }),
  useStockPositions: () => ({ data: new Map(), isLoading: false, isError: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: { data: [] } }),
  useProductsByIds: () => ({ data: [{ id: "p1", name: "Acme Soda" }], isLoading: false }),
}));

// Total, line cost, receipt cost, freight, each value of the reconciliation, the bill a charge comes from
const COSTS = [
  ...["$173.80", "$17.38", "$17.39", "$12.57", "$173.81", "$139.04", "$144.04", "+$5.01"],
  ...["$15.51", "$173.82", "$139.05", "$159.55", "+$20.52", "+$0.03", "$151.17"],
];
const seen = () => COSTS.filter((c) => document.body.innerHTML.includes(c));
const open = (page: { start?: "hidden" | "shown"; mayShow?: boolean } = {}) => {
  render(
    <CostPage {...page}>
      <PurchaseOrderDetail id="po1" />
    </CostPage>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Add charge" }));
};
const eyes = () => screen.queryAllByRole("button", { name: /^(show|hide) cost$/i });
beforeEach(() => (mockCostVisible = true));

it("hidden: no cost anywhere, quantities and warnings stay, one eye shows everything", () => {
  open();
  expect(seen()).toEqual([]);
  expect(screen.getByText("Over-billed")).toBeInTheDocument();
  expect(screen.getByRole("row", { name: /^Totals/ }).lastElementChild).not.toHaveClass(
    "text-danger",
  );
  expect(eyes()).toHaveLength(1);
  fireEvent.click(eyes()[0]!);
  expect(seen()).toEqual(COSTS);
  expect(screen.getByRole("row", { name: /^Totals/ }).lastElementChild).toHaveClass("text-danger");
});

it.each([
  ["starts shown", { start: "shown" as const }, COSTS],
  ["no right to see costs", { mayShow: false }, []],
])("%s", (_, page, expected) => {
  open(page);
  expect(seen()).toEqual(expected);
  expect(eyes()).toHaveLength(expected.length ? 1 : 0);
});

it("the server kept the order's costs back: the comparison it did send has the eye", () => {
  mockCostVisible = false;
  render(
    <CostPage>
      <PurchaseOrderDetail id="po1" />
    </CostPage>,
  );
  expect(seen()).toEqual([]);
  expect(eyes()).toHaveLength(1);
  fireEvent.click(within(screen.getByTestId("po-reconciliation")).getByText("Show cost"));
  // Every value of the comparison, none of the order's own
  expect(seen()).toEqual(COSTS.slice(4, -1));
});

it("posting a charge asks without the amount while hidden", () => {
  open();
  fireEvent.click(screen.getByRole("button", { name: "Post" }));
  expect(screen.getByText(/^Add this charge from bill FRT-1/)).toBeInTheDocument();
  expect(seen()).toEqual([]);
  // The window covers the page's eye, so it has it too: nobody posts an amount they can't check
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Show cost" }));
  expect(screen.getByText(/^Add \$12\.57 from bill FRT-1/)).toBeInTheDocument();
});

it("editing on the page keeps the page's one eye", () => {
  open();
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByRole("button", { name: "Cost, line 1: hidden. Show cost" })).toBeVisible();
  expect(eyes()).toHaveLength(1);
  expect(document.body.innerHTML).not.toMatch(/17\.38|173\.80/);
});
