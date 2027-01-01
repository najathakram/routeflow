import * as React from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import BuyerOrderDetailPage from "./page";

/**
 * W-2968: the edit preview of a Case line used the PRODUCT's pack: 8 loose of a $24.00 Case of 12 showed $192.00 or
 * $32.00, 3 Cases $864.00 or $144.00. It reads the line's own pack, and shows the price the save will use.
 * Fixtures are placeholders (`Sample ...`, `acme`).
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

/** The page shows the server's answer (W-3129); this one gives the amount the case expects. */
let mockAmount = 0;
let mockFree = 0;
let mockPrice: number | undefined;
const answered = async (row: HTMLElement, amount: number, freeUnits = 0, unitPrice?: number) => {
  [mockAmount, mockFree, mockPrice] = [amount, freeUnits, unitPrice];
  await waitFor(() => expect(subtotal(row)).toBe(`$${amount.toFixed(2)}`));
};
jest.mock("@/lib/buyer-api-client", () => ({
  ...jest.requireActual("@/lib/buyer-api-client"),
  buyerApiClient: {
    post: async () => ({
      data: {
        ...{ subtotal: 0, tax: 0, categoryTax: 0, shippingFee: 0, discount: 0, total: 0 },
        lines: [
          {
            ...{ id: "new", productId: "p-1", qty: 1 },
            ...{ subtotal: mockAmount, freeUnits: mockFree, unitPrice: mockPrice },
          },
        ],
      },
    }),
  },
}));

let mockOrder: unknown;
const mockUpdateItems = jest.fn().mockResolvedValue({});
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
  useBuyerCancelOrder: () => ({ mutateAsync: jest.fn(), mutate: jest.fn(), isPending: false }),
  useBuyerUpdateOrderItems: () => ({
    mutateAsync: mockUpdateItems,
    mutate: jest.fn(),
    isPending: false,
  }),
  useBuyerProducts: () => ({ data: undefined }),
  useBuyerCreateChangeRequest: () => ({
    mutateAsync: jest.fn(),
    mutate: jest.fn(),
    isPending: false,
  }),
}));

/** A stored Case line: 12 to the Case, $24.00 a Case; the product's own pack is another size. */
function caseLine(cases: number, loose: number, livePack: number | null, over = {}) {
  const qty = cases * 12 + loose;
  return {
    id: "li-1",
    productId: "p-1",
    qty,
    unitPrice: 24,
    subtotal: qty * 2,
    priceType: "STANDARD",
    originalPrice: null,
    notes: null,
    status: "PENDING",
    deliveredQty: 0,
    boxes: cases,
    pieces: loose,
    unitsPerBox: 12,
    unitLabel: "Case",
    product: { id: "p-1", name: "Sample Cola 12oz", unit: "each", unitsPerBox: livePack },
    ...over,
  };
}

function order(lineItems: unknown[]) {
  return {
    id: "ord-1",
    orderNumber: "ORD-00001",
    status: "PENDING",
    total: 54,
    subtotal: 54,
    taxAmount: 0,
    createdAt: "2026-09-10T12:00:00Z",
    requestedDeliveryDate: null,
    customer: { id: "c-1", businessName: "Sample Buyer Co" },
    lineItems,
    invoices: [],
    changeRequests: [],
    editWindow: { editable: true, editableUntil: null, closedReason: null },
    routeRun: null,
    revisionNumber: 3,
  };
}

function open(lines: unknown[]) {
  mockOrder = order(lines);
  renderWithProviders(<BuyerOrderDetailPage />);
  fireEvent.click(screen.getByRole("button", { name: /edit items/i }));
}

/** The qty box, its [-] and [+] of the Nth edit row. */
function controls(n = 0) {
  const box = screen.getAllByRole("spinbutton")[n] as HTMLInputElement;
  const [minus, plus] = Array.from(box.parentElement!.querySelectorAll("button"));
  return { box, minus, plus, row: box.closest("tr") as HTMLElement };
}

async function saved() {
  fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(mockUpdateItems).toHaveBeenCalledTimes(1));
  return mockUpdateItems.mock.calls[0][0].items;
}

const subtotal = (row: HTMLElement) => within(row).getAllByRole("cell").slice(-1)[0].textContent;

beforeEach(() => jest.clearAllMocks());

describe("buyer edit preview of a Case line (W-2968)", () => {
  it.each([
    ["8 loose, product with no pack", 0, 8, null, "0", "$16.00"],
    ["8 loose, product pack 6", 0, 8, 6, "0", "$16.00"],
    ["3 Cases, product with no pack", 3, 0, null, "3", "$72.00"],
    ["3 Cases, product pack 6", 3, 0, 6, "3", "$72.00"],
  ])("%s: the line's own pack prices it", async (_n, cases, loose, livePack, count, amount) => {
    open([caseLine(cases, loose, livePack)]);
    const c = controls();
    expect(c.box.value).toBe(count);
    expect(subtotal(c.row)).toBe(amount);
    expect(await saved()).toEqual([
      { productId: "p-1", qty: cases * 12 + loose, orderItemId: "li-1" },
    ]);
  });

  it("a new count shows the price the save will use, and keeps the loose pieces", async () => {
    open([caseLine(3, 8, 6, { changedUnitPrice: 30 })]);
    const c = controls();
    expect(subtotal(c.row)).toBe("$88.00");
    fireEvent.click(c.plus);
    expect(c.box.value).toBe("4");
    await answered(c.row, 140, 0, 30);
    expect(within(c.row).getByText("$30.00")).toBeInTheDocument();
    expect(within(c.row).getByText("Case + 8 pcs")).toBeInTheDocument();
    expect(await saved()).toEqual([{ productId: "p-1", qty: 56, orderItemId: "li-1" }]);
  });

  it("back at the stored count, the stored price shows again", () => {
    open([caseLine(3, 0, 6, { changedUnitPrice: 30 })]);
    const c = controls();
    fireEvent.click(c.plus);
    fireEvent.click(c.minus);
    expect(subtotal(c.row)).toBe("$72.00");
  });

  it('"-" on "1 Case + 8 pcs" stays at 1: the Remove button takes the line off', async () => {
    open([caseLine(1, 8, 6, { changedUnitPrice: 30 })]);
    const c = controls();
    fireEvent.click(c.minus);
    expect(c.box.value).toBe("1");
    expect(subtotal(c.row)).toBe("$40.00");
    expect(await saved()).toEqual([{ productId: "p-1", qty: 20, orderItemId: "li-1" }]);
  });

  it('"-" on "0 Cases + 8 pcs" stays at 0 and never adds a Case', async () => {
    open([caseLine(0, 8, 6, { changedUnitPrice: 30 })]);
    const c = controls();
    fireEvent.click(c.minus);
    expect(c.box.value).toBe("0");
    expect(subtotal(c.row)).toBe("$16.00");
    fireEvent.click(c.plus);
    await answered(c.row, 50, 0, 30);
    fireEvent.click(c.minus);
    expect(subtotal(c.row)).toBe("$16.00");
    expect(await saved()).toEqual([{ productId: "p-1", qty: 8, orderItemId: "li-1" }]);
  });
});
