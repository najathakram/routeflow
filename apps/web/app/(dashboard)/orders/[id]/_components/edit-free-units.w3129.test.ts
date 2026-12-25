import { renderHook } from "@testing-library/react";
import { buildEditItemFromLine, editLineSubtotal } from "./order-line-edit";
import { useSavedFreeUnits } from "./edit-free-units";

/** W-3129: buy 2 get 1, a box line at $60 raised to 6 boxes, showed $300 before Save and saved $240. */

const DEAL = {
  id: "promo-1",
  type: "BUY_N_GET_M",
  value: "1",
  minQty: 2,
  scope: "ALL",
  isActive: true,
  startsAt: "2000-01-01T00:00:00Z",
  endsAt: "2999-01-01T00:00:00Z",
};
let mockDeals: unknown[] | undefined;
jest.mock("@tanstack/react-query", () => ({
  ...jest.requireActual("@tanstack/react-query"),
  useQuery: () => ({ data: mockDeals }),
}));
jest.mock("@/lib/tenant-features", () => ({
  useTenantFeatures: () => ({ data: { modes: {} } }),
}));

const LINE = {
  id: "li-1",
  productId: "p-1",
  qty: 36,
  unitPrice: 60,
  subtotal: 120,
  status: "PENDING",
  boxes: 3,
  pieces: 0,
  unitsPerBox: 12,
  promoFreeUnits: 1,
  product: { id: "p-1", name: "Sample Cola 12oz", unit: "each", unitsPerBox: 12 },
} as never;

function subtotalAt(over: Record<string, unknown>, lines = [LINE]) {
  const items = [{ ...buildEditItemFromLine(LINE), ...over }];
  const { result } = renderHook(() => useSavedFreeUnits(items, lines, true, jest.fn()));
  return editLineSubtotal(result.current[0][0]);
}

describe("W-3129: staff order edit, free boxes before Save", () => {
  beforeEach(() => (mockDeals = [DEAL]));

  it("counts the free boxes of the new quantity: 6 boxes are $240.00", () => {
    expect(subtotalAt({ qty: 72 })).toBe(240);
  });
  it("a deal that has ended keeps what was earned, pro rata", () => {
    mockDeals = [{ ...DEAL, endsAt: "2001-01-01T00:00:00Z" }];
    expect(subtotalAt({ qty: 72 })).toBe(300);
  });
  it("a new price takes no free box", () => {
    expect(subtotalAt({ qty: 72, unitPrice: 50 })).toBe(300);
  });
  it("keeps the page's own figure until the deals are loaded", () => {
    mockDeals = undefined;
    expect(subtotalAt({ qty: 72 })).toBe(300);
  });
});
