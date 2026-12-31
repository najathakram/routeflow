import * as React from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import BuyerOrderDetailPage from "./page";

/**
 * W-3129: raising a buy 2 get 1 line from 3 to 6 boxes showed $300.00 before Save and saved $240.00. The free units of
 * a changed count now come from the deal running today, as the save's do (buyer-replace-keep.ts).
 */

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

let mockOrder: unknown;
let mockPromotions: { data?: unknown[]; isLoading: boolean; isError: boolean };
const mockIdle = { mutateAsync: jest.fn(), mutate: jest.fn(), isPending: false };
jest.mock("@/lib/api/buyer", () => ({
  ...jest.requireActual("@/lib/api/buyer"),
  useBuyerOrderTracking: () => ({
    data: { status: "PENDING", tracking: null },
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  }),
  useBuyerOrder: () => ({
    data: mockOrder,
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  }),
  useBuyerCancelOrder: () => mockIdle,
  useBuyerUpdateOrderItems: () => mockIdle,
  useBuyerCreateChangeRequest: () => mockIdle,
  useBuyerPromotions: () => mockPromotions,
  useBuyerProducts: () => ({
    data: {
      data: [
        {
          id: "p-9",
          name: "Sample Soda",
          unit: "each",
          buyerPrice: 5,
          unitsPerBox: null,
          category: "Drinks",
        },
      ],
    },
  }),
}));

type Over = Record<string, unknown>;

const deal = (n: number, over: Over = {}) => ({
  id: `buy-${n}-get-1`,
  type: "BUY_N_GET_M",
  value: 1,
  minQty: n,
  scope: "ALL",
  category: null,
  productIds: [],
  ...over,
});
const BUY2 = deal(2);
const BUY5 = deal(5);
const DRINKS = deal(2, { scope: "CATEGORY", category: "Drinks" });
const NAMED = deal(2, { scope: "PRODUCTS", productIds: ["p-1"] });
const OTHER = deal(2, { scope: "PRODUCTS", productIds: ["p-2"] });
const PERCENT = deal(2, { type: "PERCENT", value: 10, minQty: null });

/** `n` boxes of 12 at $60.00 a box, `free` of them free. */
const boxes = (n: number, free: number | null, over: Over = {}) => ({
  id: "li-1",
  productId: "p-1",
  qty: n * 12,
  boxes: n,
  pieces: 0,
  unitsPerBox: 12,
  unitPrice: 60,
  subtotal: 60 * (n - (free ?? 0)),
  priceType: free ? "PROMO" : "STANDARD",
  originalPrice: null,
  promoFreeUnits: free,
  status: "PENDING",
  deliveredQty: 0,
  notes: null,
  earnsDeals: true,
  category: "Drinks",
  product: { id: "p-1", name: "Sample Cola 12oz", unit: "each", unitsPerBox: 12 },
  ...over,
});
const single = {
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  product: { id: "p-1", name: "Sample Cup", unit: "each", unitsPerBox: null },
};
const reduced = (priceType: string) => ({ priceType, unitPrice: 50, originalPrice: 60 });
/** A price staff agreed: the read says no deal may apply, never why. */
const agreed = (priceType: string) => ({ ...reduced(priceType), earnsDeals: false });
/** Staff's 70.00 on a 60.00 product: the read hides the list price, so the line looks standard. */
const aboveList = { unitPrice: 70, earnsDeals: false };

function open(line: unknown, promotions: typeof mockPromotions) {
  mockPromotions = promotions;
  mockOrder = {
    id: "ord-1",
    orderNumber: "ORD-00001",
    status: "PENDING",
    total: 120,
    subtotal: 120,
    createdAt: "2026-09-10T12:00:00Z",
    requestedDeliveryDate: null,
    customer: { id: "c-1", businessName: "Sample Buyer Co" },
    lineItems: [line],
    invoices: [],
    changeRequests: [],
    editWindow: { editable: true, editableUntil: null, closedReason: null },
    routeRun: null,
    revisionNumber: 3,
  };
  renderWithProviders(<BuyerOrderDetailPage />);
  fireEvent.click(screen.getByRole("button", { name: /edit items/i }));
}

/** Types a count in the Nth row and reads "<free> free <subtotal>". */
function shown(count: number, n = 0) {
  const box = screen.getAllByRole("spinbutton")[n];
  fireEvent.change(box, { target: { value: String(count) } });
  const row = box.closest("tr") as HTMLElement;
  const free = within(row).queryByText(/^\d+ free$/)?.textContent ?? "0 free";
  return `${free} ${within(row).getAllByRole("cell").slice(-1)[0].textContent}`;
}

const ready = (data: unknown[]) => ({ data, isLoading: false, isError: false });

describe("W-3129: the edit row shows the free units the save gives", () => {
  // [what, the stored line, the deals running today, the new count, the row]
  it.each<[string, unknown, unknown[], number, string]>([
    ["running, boxes up", boxes(3, 1), [BUY2], 6, "2 free $240.00"],
    ["running, down below the deal", boxes(6, 2), [BUY2], 2, "0 free $120.00"],
    ["unchanged keeps the stored ones", boxes(6, 2), [BUY5], 6, "2 free $240.00"],
    ["ended, up keeps the old ones", boxes(3, 1), [], 6, "1 free $300.00"],
    ["ended, down scales the old ones", boxes(6, 2), [], 3, "1 free $120.00"],
    ["no deal ever", boxes(3, null), [], 6, "0 free $360.00"],
    ["two running, the better one", boxes(3, 1), [BUY5, BUY2], 6, "2 free $240.00"],
    ["for named products, this one", boxes(3, 1), [NAMED], 6, "2 free $240.00"],
    ["for named products, another", boxes(3, 1), [OTHER], 6, "1 free $300.00"],
    ["for this line's category", boxes(3, 1), [DRINKS], 6, "2 free $240.00"],
    ["for another category", boxes(3, 1, { category: "Snacks" }), [DRINKS], 6, "1 free $300.00"],
    ["a percent deal gives no free units", boxes(3, 1), [PERCENT], 6, "1 free $300.00"],
    ["boxes and loose pieces", boxes(3, 1, { qty: 38, pieces: 2 }), [BUY2], 74, "2 free $250.00"],
    // 6 boxes and 2 pieces, one piece more: still 6 whole boxes, but the save prices a changed line by today's deal
    ["one loose piece more", boxes(6, 2, { qty: 74, pieces: 2 }), [BUY5], 75, "1 free $315.00"],
    ["single pieces", boxes(3, 1, { ...single, qty: 3 }), [BUY2], 6, "2 free $240.00"],
    [
      "a Case line is never on a deal",
      boxes(3, null, { unitLabel: "Case", earnsDeals: false }),
      [BUY2],
      6,
      "0 free $360.00",
    ],
    ["never earned any, now reaches the deal", boxes(2, null), [BUY2], 3, "1 free $120.00"],
    ["never earned any, unchanged", boxes(2, null), [BUY2], 2, "0 free $120.00"],
    ["a discounted line", boxes(2, null, agreed("DISCOUNTED")), [BUY2], 3, "0 free $150.00"],
    ["a manual price", boxes(2, null, agreed("MANUAL")), [BUY2], 3, "0 free $150.00"],
    ["a special price staff set", boxes(2, null, agreed("SPECIAL")), [BUY2], 3, "0 free $150.00"],
    ["the customer's own tier", boxes(2, null, reduced("SPECIAL")), [BUY2], 3, "1 free $100.00"],
    ["above the list price", boxes(2, null, aboveList), [BUY2], 3, "0 free $210.00"],
    ["agreed after it earned one, up", boxes(3, 1, aboveList), [BUY2], 6, "0 free $420.00"],
    ["agreed after it earned one, unchanged", boxes(3, 1, aboveList), [BUY2], 3, "1 free $140.00"],
    [
      "already reduced by a price deal",
      boxes(2, null, reduced("PROMO")),
      [BUY2],
      3,
      "0 free $150.00",
    ],
  ])("%s", (_name, line, deals, count, row) => {
    open(line, ready(deals));
    expect(shown(count)).toBe(row);
  });

  it.each([
    ["loading", { isLoading: true, isError: false }],
    ["failed", { isLoading: false, isError: true }],
  ])("promotions %s: today's figure, and Save stays free", (_name, promotions) => {
    open(boxes(3, 1), promotions);
    expect(shown(6)).toBe("1 free $300.00");
    expect(screen.getByRole("button", { name: /save changes/i })).toBeEnabled();
  });

  it("a product added in this edit earns the deal, its category known", async () => {
    open(boxes(1, null), ready([DRINKS]));
    fireEvent.change(screen.getByPlaceholderText(/search products to add/i), {
      target: { value: "soda" },
    });
    fireEvent.click(await screen.findByRole("button", { name: /Sample Soda/ }));
    expect(shown(3, 1)).toBe("1 free $10.00");
  });

  it("on a phone the row says the price each under the name", () => {
    open(boxes(3, 1), ready([BUY2]));
    expect(screen.getByText("$60.00 each")).toHaveClass("sm:hidden");
  });
});
