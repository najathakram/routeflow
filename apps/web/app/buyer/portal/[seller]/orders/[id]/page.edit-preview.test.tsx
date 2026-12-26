import * as React from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import BuyerOrderDetailPage from "./page";

/**
 * W-3129: the customer's edit page asks `POST items/preview` what the save will store and shows that; a slow, failed or
 * late answer is never shown as current, and Save never waits. Fixtures are placeholders.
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
const mockRefetch = jest.fn();
const mockUpdateItems = jest.fn().mockResolvedValue({});
const mockPost = jest.fn();
const mockToast = jest.fn();
jest.mock("@/lib/buyer-api-client", () => ({
  buyerApiClient: { post: (...a: unknown[]) => mockPost(...a), get: jest.fn() },
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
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
    refetch: mockRefetch,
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

const LISTED = {
  id: "li-1",
  productId: "p-1",
  qty: 2,
  unitPrice: 10,
  subtotal: 20,
  priceType: "STANDARD",
  originalPrice: null,
  notes: null,
  status: "PENDING",
  deliveredQty: 0,
  boxes: null,
  pieces: null,
  product: { id: "p-1", name: "Sample Cola 12oz", unit: "each", unitsPerBox: null },
};

const order = (revisionNumber: number | undefined) => ({
  id: "ord-1",
  orderNumber: "ORD-00001",
  status: "PENDING",
  total: 20,
  subtotal: 20,
  taxAmount: 0,
  createdAt: "2026-09-10T12:00:00Z",
  requestedDeliveryDate: null,
  customer: { id: "c-1", businessName: "Sample Buyer Co" },
  lineItems: [LISTED],
  invoices: [],
  changeRequests: [],
  editWindow: { editable: true, editableUntil: null, closedReason: null },
  routeRun: null,
  revisionNumber,
});

beforeEach(() => jest.clearAllMocks());

/** The server's answer for `qty` of the one line at `price`. */
const answer = (qty: number, price: number, over: Record<string, unknown> = {}) => ({
  data: {
    estimate: false,
    lines: [
      {
        orderItemId: "li-1",
        productId: "p-1",
        qty,
        unitPrice: price,
        subtotal: qty * price,
        promoFreeUnits: null,
      },
    ],
    subtotal: qty * price,
    tax: 1,
    categoryTax: 0,
    shippingFee: 0,
    discountAmount: 0,
    total: qty * price + 1,
    ...over,
  },
});
const summary = () => screen.getByTestId("order-summary");
const edit = () => {
  renderWithProviders(<BuyerOrderDetailPage />);
  fireEvent.click(screen.getByRole("button", { name: /edit items/i }));
};
const save = () => fireEvent.click(screen.getByRole("button", { name: /save changes/i }));

beforeEach(() => {
  jest.clearAllMocks();
  mockOrder = order(4);
});

describe("W-3129: the edit page shows what the server says the save will store", () => {
  it("line amounts, price and totals come from the answer, not the page's own formula", async () => {
    mockPost.mockResolvedValue(answer(2, 15));
    edit();
    await waitFor(() => expect(summary()).toHaveTextContent("Total$31.00"));
    expect(screen.getAllByText("$30.00").length).toBeGreaterThan(0);
    expect(screen.queryByText(/estimates/)).toBeNull();
    expect(mockPost).toHaveBeenCalledWith("/buyer/orders/ord-1/items/preview", {
      items: [{ productId: "p-1", qty: 2, orderItemId: "li-1" }],
      namesLines: true,
      expectedRevisionNumber: 4,
    });
  });

  it("a staff shipping fee is its own row; none when 0", async () => {
    mockPost.mockResolvedValue(answer(2, 10, { shippingFee: 7.5, total: 28.5 }));
    edit();
    await waitFor(() => expect(summary()).toHaveTextContent("Shipping$7.50"));
    expect(summary()).toHaveTextContent("Total$28.50");
  });

  it("a slow answer: nothing old is shown as current, and Save does not wait", async () => {
    mockPost.mockReturnValue(new Promise(() => undefined));
    edit();
    expect(summary()).toHaveTextContent("Working out the total…");
    expect(summary()).not.toHaveTextContent("$20.00");
    expect(summary()).toHaveTextContent("Line amounts are estimates");
    save();
    await waitFor(() => expect(mockUpdateItems).toHaveBeenCalledTimes(1));
  });

  it.each([403, 409, 500])(
    "a preview refused or failed (%s): own figure as an estimate, no message, Save as before",
    async (status) => {
      mockPost.mockRejectedValue({ response: { status } });
      edit();
      await waitFor(() => expect(summary()).toHaveTextContent("couldn't be worked out"));
      expect(screen.getAllByText("$20.00").length).toBeGreaterThan(0);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(mockToast).not.toHaveBeenCalled();
      save();
      await waitFor(() => expect(mockUpdateItems).toHaveBeenCalledTimes(1));
      expect(mockUpdateItems).toHaveBeenCalledWith({
        orderId: "ord-1",
        items: [{ productId: "p-1", qty: 2, orderItemId: "li-1" }],
        expectedRevisionNumber: 4,
      });
    },
  );

  it("no figures (a credit or return on the order): the estimate wording, no error, Save works", async () => {
    mockPost.mockResolvedValue({ data: { estimate: true } });
    edit();
    await waitFor(() => expect(summary()).toHaveTextContent("priced when you save"));
    expect(summary()).toHaveTextContent("Line amounts are estimates");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mockToast).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /save changes/i })).toBeEnabled();
    save();
    await waitFor(() => expect(mockUpdateItems).toHaveBeenCalledTimes(1));
  });

  it("an answer for an older list, arriving last, is never shown", async () => {
    let old!: (v: unknown) => void;
    mockPost.mockImplementationOnce(() => new Promise((r) => (old = r)));
    mockPost.mockResolvedValue(answer(3, 10));
    edit();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("spinbutton").nextElementSibling!);
    await waitFor(() => expect(summary()).toHaveTextContent("Total$31.00"));
    await act(async () => old(answer(2, 99)));
    expect(summary()).toHaveTextContent("Total$31.00");
  });

  it.each([
    ["differs: one plain line says so", 22, true],
    ["same: no line", 20, false],
  ])("the first answer's total %s", async (_name, total, shown) => {
    mockPost.mockResolvedValue(answer(2, 10, { total }));
    edit();
    await waitFor(() => expect(summary()).not.toHaveTextContent("Working out"));
    await waitFor(() => expect(summary()).toHaveTextContent(`$${total}.00`));
    expect(screen.queryByText(/total differs from the one before/) !== null).toBe(shown);
  });

  it("opening Edit again asks again: the earlier opening's total is never shown", async () => {
    mockPost.mockResolvedValue(answer(2, 10));
    edit();
    await waitFor(() => expect(summary()).toHaveTextContent("Total$21.00"));
    expect(mockPost).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    mockPost.mockResolvedValue(answer(2, 13));
    fireEvent.click(screen.getByRole("button", { name: /edit items/i }));
    expect(summary()).not.toHaveTextContent("$21.00");
    await waitFor(() => expect(summary()).toHaveTextContent("Total$27.00"));
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it("discard while the first ask is on its way, open again: that ask is not this opening's", async () => {
    let old!: (v: unknown) => void;
    mockPost.mockImplementationOnce(() => new Promise((r) => (old = r)));
    mockPost.mockResolvedValue(answer(2, 13));
    edit();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /discard changes/i }));
    fireEvent.click(screen.getByRole("button", { name: /edit items/i }));
    await act(async () => old(answer(2, 10)));
    await waitFor(() => expect(summary()).toHaveTextContent("Total$27.00"));
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["earned", 1, null, "Includes 1 free unit."],
    ["lost", null, 1, "Includes no free units."],
  ])(
    "a free unit %s by the answer is said in the card; the row's badge stays the page's own",
    async (_name, answered, stored, said) => {
      mockOrder = { ...order(4), lineItems: [{ ...LISTED, promoFreeUnits: stored }] };
      const a = answer(2, 10);
      a.data.lines[0].promoFreeUnits = answered as never;
      mockPost.mockResolvedValue(a);
      edit();
      await waitFor(() => expect(summary()).toHaveTextContent(said));
      expect(screen.queryByText("1 free") !== null).toBe(stored === 1);
    },
  );

  // jsdom cannot scroll; the browser sweep is the proof, this keeps the class
  it("the summary card is no scroll anchor", () => {
    renderWithProviders(<BuyerOrderDetailPage />);
    expect(summary()).toHaveClass("[overflow-anchor:none]");
  });

  it("a total that moved between showing and saving is said plainly", async () => {
    mockPost.mockResolvedValue(answer(2, 10));
    mockUpdateItems.mockResolvedValueOnce({ total: 26 });
    edit();
    await waitFor(() => expect(summary()).toHaveTextContent("Total$21.00"));
    save();
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ description: "Your total is now $26.00." }),
      ),
    );
  });
});
