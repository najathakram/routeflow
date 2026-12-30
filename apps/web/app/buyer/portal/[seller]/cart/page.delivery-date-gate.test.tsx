import * as React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import BuyerCartPage from "./page";

/**
 * B1164: "Requested delivery date" is a delivery-route control, so it follows the same gate as the
 * other route wording (`sellerShowsRouteWording`): hidden for a configured seller with no fleet
 * (ship-only), shown for a fleet seller and for an unset / unread capability. Fixtures are placeholders.
 */
const mutateAsync = jest.fn();
let capability: Record<string, unknown> | undefined;
/** The open order the server would add a cart for `day` to; "" is the cart with no day. */
let openFor: (day: string) => Record<string, unknown> | null = () => null;

jest.mock("next/navigation", () => ({
  useParams: () => ({ seller: "acme" }),
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/lib/buyer-auth-context", () => ({
  useBuyerAuth: () => ({
    buyer: { id: "b1" },
    activeSeller: { linkId: "l1", tenant: { slug: "acme" } },
    sellers: [{ linkId: "l1", tenant: { slug: "acme" } }],
    isLoading: false,
  }),
}));
jest.mock("@/lib/api/buyer-capabilities", () => ({
  useBuyerSellerCapabilities: () => ({ data: capability, isLoading: false, isError: false }),
}));
jest.mock("@/lib/buyer-cart", () => ({
  useBuyerCart: () => ({
    items: [{ productId: "p1", qty: 1, name: "Widget", unitPrice: 5 }],
    itemCount: 1,
    totalQty: 1,
    clearCart: jest.fn(),
  }),
}));
jest.mock("@/lib/api/buyer", () => ({
  useBuyerCartQuote: () => ({ quote: undefined, busy: false }),
  useBuyerProducts: () => ({ data: { data: [] } }),
  useBuyerCreateOrder: () => ({ mutateAsync, isPending: false }),
  useBuyerActiveOrder: (_path?: string, day = "") => ({
    data: openFor(day),
    isSuccess: true,
    isError: false,
    refetch: jest.fn(),
  }),
  useBuyerPromotions: () => ({ data: [] }),
  toPromotionRules: () => [],
}));

beforeEach(() => {
  jest.clearAllMocks();
  openFor = () => null;
  mutateAsync.mockResolvedValue({ id: "o1", orderNumber: "SO-1" });
});

describe("buyer cart — requested delivery date gate", () => {
  it("ship-only seller (no fleet): no delivery date input, none sent", async () => {
    capability = { portalMethods: ["SHIP"], portalDefault: "SHIP", fleet: false };
    render(<BuyerCartPage />);
    fireEvent.click(await screen.findByRole("button", { name: /place order/i }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Requested delivery date")).not.toBeInTheDocument();
    expect(mutateAsync.mock.calls[0][0].requestedDeliveryDate).toBeUndefined();
  });

  it("route-capable seller: the delivery date input is shown", async () => {
    capability = { portalMethods: ["ROUTE"], portalDefault: "ROUTE", fleet: true };
    render(<BuyerCartPage />);
    expect(await screen.findByText("Requested delivery date")).toBeInTheDocument();
  });

  it("unset / unread capability: today's screen, the input is shown", async () => {
    capability = undefined;
    render(<BuyerCartPage />);
    expect(await screen.findByText("Requested delivery date")).toBeInTheDocument();
  });
});

describe("buyer cart — a typed delivery date follows the gate (B1164)", () => {
  it("date typed while capability is unresolved is NOT sent once the seller is ship-only", async () => {
    capability = undefined;
    const { container, rerender } = render(<BuyerCartPage />);
    const input = container.querySelector('input[type="date"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.change(input, { target: { value: "2026-12-01" } });
    expect(input.value).toBe("2026-12-01");

    capability = { portalMethods: ["SHIP"], portalDefault: "SHIP", fleet: false };
    rerender(<BuyerCartPage />);
    await waitFor(() =>
      expect(container.querySelector('input[type="date"]')).not.toBeInTheDocument(),
    );

    fireEvent.click(await screen.findByRole("button", { name: /place order/i }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync.mock.calls[0][0].requestedDeliveryDate).toBeUndefined();
  });

  it("route seller with a typed date still sends it", async () => {
    capability = { portalMethods: ["ROUTE"], portalDefault: "ROUTE", fleet: true };
    const { container } = render(<BuyerCartPage />);
    const input = container.querySelector('input[type="date"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: "2026-12-01" } });
    fireEvent.click(await screen.findByRole("button", { name: /place order/i }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync.mock.calls[0][0].requestedDeliveryDate).toBe("2026-12-01");
  });
});

describe("buyer cart — orders for different days stay different orders (W-3578)", () => {
  const friday = {
    id: "o9",
    orderNumber: "ORD-9",
    fulfillPath: "ROUTE",
    requestedDeliveryDate: "2027-01-01T00:00:00.000Z",
  };
  const pick = (value: string) => {
    capability = { portalMethods: ["ROUTE"], portalDefault: "ROUTE", fleet: true };
    const { container } = render(<BuyerCartPage />);
    const input = container.querySelector('input[type="date"]') as HTMLInputElement;
    if (value) fireEvent.change(input, { target: { value } });
  };

  it.each(["", "2027-01-01"])("day %p: the banner names the order's day", (day) => {
    openFor = (d) => (d === "" || d === "2027-01-01" ? friday : null);
    pick(day);
    expect(screen.getByText(/will be added to your existing order/)).toHaveTextContent(
      "Items will be added to your existing order #ORD-9 (delivery requested Jan 1, 2027)",
    );
    expect(screen.getByRole("button", { name: "Add to existing order" })).toBeEnabled();
    expect(screen.queryByText(/stays as it is/)).not.toBeInTheDocument();
  });

  it("another day: the waiting order stays as it is, and the button places a new one", async () => {
    openFor = (d) => (d === "" ? friday : null);
    pick("2027-01-04");
    expect(screen.getByText(/stays as it is/)).toHaveTextContent(
      "Your order #ORD-9 stays as it is. This cart becomes its own order for Jan 4, 2027.",
    );
    expect(screen.queryByText(/will be added to your existing order/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Place order" }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync.mock.calls[0][0]).toMatchObject({
      requestedDeliveryDate: "2027-01-04",
      forceNew: false,
    });
  });

  it("an order without a day: the banner names none; no open order: no sentence", () => {
    openFor = (d) => (d === "" ? { ...friday, requestedDeliveryDate: null } : null);
    pick("");
    expect(screen.getByText(/will be added to your existing order/)).not.toHaveTextContent(
      /delivery requested/,
    );
  });
});
