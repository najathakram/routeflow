/**
 * W-2754: the answer is lost, the session expires, the buyer presses "Sign in again" on the banner,
 * signs back in, puts the same items back and orders. The same key must go out, so the server keeps
 * one order. Real auth provider, real layout, real cart page; only the network and reads are stubbed.
 */
import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, cleanup } from "@/test-utils/render";

jest.mock("next/navigation", () => ({
  useParams: () => ({ seller: "acme" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/buyer/portal/acme/cart",
}));

const mockSeller = {
  linkId: "l-1",
  linkStatus: "ACTIVE",
  tenant: { id: "t-1", slug: "acme", name: "Acme", logoKey: null, primaryColor: null },
  customer: { id: "c-1", businessName: "Sample Buyer Co", email: null },
};
jest.mock("axios", () => {
  const real = jest.requireActual("axios").default;
  return {
    __esModule: true,
    default: {
      create: real.create,
      post: jest.fn().mockResolvedValue({}),
      get: jest.fn(async () => ({ data: [mockSeller] })),
    },
  };
});

const mockPost = jest.fn();
jest.mock("@/lib/buyer-api-client", () => ({
  __esModule: true,
  buyerApiClient: {
    post: (...a: unknown[]) => mockPost(...a),
    get: jest.fn(async () => ({ data: [] })),
  },
}));
jest.mock("@/lib/api/buyer-capabilities", () => ({
  useBuyerSellerCapabilities: () => ({ data: undefined, isLoading: false, isError: false }),
}));
const catalog = {
  data: { data: [{ id: "p1", buyerPrice: 5, category: null, unitsPerBox: null }] },
  isSuccess: true,
};
const noActive = { data: undefined, isSuccess: true, isError: false, refetch: () => undefined };
jest.mock("@/lib/api/buyer", () => ({
  ...jest.requireActual("@/lib/api/buyer"),
  useBuyerCartQuote: () => ({ quote: undefined, busy: false }),
  useBuyerProducts: () => catalog,
  useBuyerActiveOrder: () => noActive,
  useBuyerPromotions: () => ({ data: undefined }),
  useBuyerExpiringAuthorizations: () => ({ data: [] }),
}));
jest.mock("@/lib/hooks/useBuyerNotifications", () => ({
  useBuyerNotifications: () => ({
    notifications: [],
    unreadCount: 0,
    markAllRead: jest.fn(),
    clearAll: jest.fn(),
    push: jest.fn(),
    sessionExpired: true,
  }),
}));

import BuyerPortalLayout from "./layout";
import CartPage from "./[seller]/cart/page";

const CART = "buyerCart_b1_acme";
function signInWithCart() {
  const payload = { sub: "b1", type: "BUYER", email: "buyer@example.com", name: "Buyer" };
  localStorage.setItem("rf:buyer:accessToken", `x.${btoa(JSON.stringify(payload))}.x`);
  localStorage.setItem("rf:buyer:activeSeller", JSON.stringify(mockSeller));
  localStorage.setItem(
    CART,
    JSON.stringify({ items: [{ productId: "p1", qty: 3, name: "Widget", unit: "Each" }] }),
  );
}
const mount = () =>
  renderWithProviders(
    <BuyerPortalLayout>
      <CartPage />
    </BuyerPortalLayout>,
  );
const keyOf = (n: number): string => mockPost.mock.calls[n][2].headers["Idempotency-Key"];

it("the banner's sign-in keeps the key for the same buyer's same cart", async () => {
  jest.spyOn(console, "error").mockImplementation(() => {}); // jsdom cannot navigate
  const user = userEvent.setup();
  mockPost.mockRejectedValue(new Error("Network Error"));
  signInWithCart();
  mount();
  await user.click(await screen.findByRole("button", { name: /place order/i }));
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));

  await user.click(screen.getByRole("button", { name: /sign in again/i }));
  await waitFor(() => expect(localStorage.getItem("rf:buyer:accessToken")).toBeNull());
  expect(localStorage.getItem(CART)).toBeNull(); // the banner empties the cart, as before
  cleanup();
  signInWithCart();
  mount();
  await user.click(await screen.findByRole("button", { name: /place order/i }));
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
  expect(keyOf(1)).toBe(keyOf(0));
});
