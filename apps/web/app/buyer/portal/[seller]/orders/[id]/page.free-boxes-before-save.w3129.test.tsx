import * as React from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import BuyerOrderDetailPage from "./page";

/** W-3129: buy 2 get 1, a box line at $60 raised to 6 boxes, showed $300 before Save and saved $240. */

jest.mock("next/navigation", () => ({
  useParams: () => ({ seller: "acme", id: "ord-1" }),
  useRouter: () => ({ push: jest.fn() }),
}));

jest.mock("@/lib/buyer-auth-context", () => ({
  ...jest.requireActual("@/lib/buyer-auth-context"),
  useBuyerAuth: () => ({
    isLoading: false,
    activeSeller: {
      tenant: { slug: "acme", name: "Acme Wholesale" },
      customer: { businessName: "Sample Buyer Co" },
    },
  }),
}));

jest.mock("@/lib/api/buyer-capabilities", () => ({
  useBuyerSellerCapabilities: () => ({
    data: { portalMethods: [], portalDefault: null, fleet: true },
    isLoading: false,
    isError: false,
  }),
}));

const DEAL = {
  id: "promo-1",
  type: "BUY_N_GET_M",
  value: 1,
  minQty: 2,
  scope: "CATEGORY",
  category: "Drinks",
  productIds: [],
};
let mockDeals: unknown[] | undefined;
let mockOrder: unknown;
const idle = { mutateAsync: jest.fn(), mutate: jest.fn(), isPending: false };
jest.mock("@/lib/api/buyer", () => ({
  ...jest.requireActual("@/lib/api/buyer"),
  useBuyerOrderTracking: () => ({
    data: { status: "PENDING", tracking: null },
    refetch: jest.fn(),
  }),
  useBuyerOrder: () => ({ data: mockOrder, isLoading: false, refetch: jest.fn() }),
  useBuyerCancelOrder: () => idle,
  useBuyerUpdateOrderItems: () => idle,
  useBuyerCreateChangeRequest: () => idle,
  useBuyerPromotions: () => ({ data: mockDeals }),
  useBuyerProducts: () => ({ data: { data: [{ id: "p-1", category: "Drinks" }] } }),
}));

function open(over: Record<string, unknown> = {}) {
  mockOrder = {
    id: "ord-1",
    orderNumber: "ORD-00001",
    status: "PENDING",
    total: 120,
    subtotal: 120,
    createdAt: "2026-09-10T12:00:00Z",
    customer: { id: "c-1", businessName: "Sample Buyer Co" },
    invoices: [],
    changeRequests: [],
    editWindow: { editable: true, editableUntil: null, closedReason: null },
    revisionNumber: 3,
    lineItems: [
      {
        id: "li-1",
        productId: "p-1",
        qty: 36,
        unitPrice: 60,
        subtotal: 120,
        priceType: "STANDARD",
        originalPrice: null,
        status: "PENDING",
        deliveredQty: 0,
        boxes: 3,
        pieces: 0,
        unitsPerBox: 12,
        promoFreeUnits: 1,
        product: { id: "p-1", name: "Sample Cola 12oz", unit: "each", unitsPerBox: 12 },
        ...over,
      },
    ],
  };
  renderWithProviders(<BuyerOrderDetailPage />);
  fireEvent.click(screen.getByRole("button", { name: /edit items/i }));
  const box = screen.getByRole("spinbutton");
  fireEvent.change(box, { target: { value: "6" } });
  return box.closest("tr") as HTMLElement;
}

describe("W-3129: buyer order edit, free boxes before Save", () => {
  it("counts the free boxes of the new quantity: 6 boxes are $240.00", () => {
    mockDeals = [DEAL];
    const row = open();
    expect(within(row).getByText("2 free")).toBeInTheDocument();
    expect(within(row).getByText("$240.00")).toBeInTheDocument();
  });

  it("keeps the page's own figure while the deals are not loaded", () => {
    mockDeals = undefined;
    expect(within(open()).getByText("$300.00")).toBeInTheDocument();
  });

  it("gives an agreed price no deal", () => {
    mockDeals = [DEAL];
    const row = open({ priceType: "DISCOUNTED", originalPrice: 70, promoFreeUnits: null });
    expect(within(row).getByText("$360.00")).toBeInTheDocument();
  });
});
