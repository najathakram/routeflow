import * as React from "react";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * W-2762: a buyer presses Place order, the answer is lost, and presses again. The second press must carry the SAME
 * Idempotency-Key, or the API folds the same cart into the open order a second time.
 * "Reload" is jest.resetModules (the key module's memory is gone); only React and React Query are kept across it.
 */
jest.mock("react", () => ((globalThis as any).__react ??= jest.requireActual("react")));
jest.mock("react-dom", () => ((globalThis as any).__reactDom ??= jest.requireActual("react-dom")));
jest.mock(
  "@tanstack/react-query",
  () => ((globalThis as any).__rq ??= jest.requireActual("@tanstack/react-query")),
);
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
  useBuyerSellerCapabilities: () => ({ data: undefined, isLoading: false, isError: false }),
}));

const post = jest.fn();
jest.mock("@/lib/buyer-api-client", () => ({
  __esModule: true,
  buyerApiClient: { post: (...a: unknown[]) => post(...a), get: jest.fn() },
  default: { post: (...a: unknown[]) => post(...a), get: jest.fn() },
}));

const catalog = {
  data: { data: [{ id: "p1", buyerPrice: 5, category: null, unitsPerBox: null }] },
  isSuccess: true,
};
const noActive = { data: undefined, isSuccess: true, isError: false, refetch: () => undefined };
const noPromos = { data: undefined };
jest.mock("@/lib/api/buyer", () => ({
  ...jest.requireActual("@/lib/api/buyer"), // the REAL useBuyerCreateOrder and its REAL key module
  useBuyerCartQuote: () => ({ quote: undefined, busy: false }),
  useBuyerProducts: () => catalog,
  useBuyerActiveOrder: () => noActive,
  useBuyerPromotions: () => noPromos,
}));

const CART = "buyerCart_b1_acme";
const seller = (id: string) => ({ linkId: `l-${id}`, tenant: { id, slug: id, name: id } }) as never;
const seedCart = () =>
  localStorage.setItem(
    CART,
    JSON.stringify({ items: [{ productId: "p1", qty: 3, name: "Widget", unit: "Each" }] }),
  );
const keyOf = (n: number): string => post.mock.calls[n][2].headers["Idempotency-Key"];
const stored = () => JSON.parse(localStorage.getItem(CART) ?? "{}").items as unknown[];
const submitKeys = () => Object.keys(localStorage).filter((k) => k.startsWith("buyerSubmitKey_"));
/** A token shaped like the buyer's, so the key module can read WHO is signed in. */
const signIn = (sub: string) =>
  localStorage.setItem(
    "rf:buyer:accessToken",
    `x.${btoa(JSON.stringify({ sub, type: "BUYER" }))}.x`,
  );
const refused = (data: Record<string, unknown>) =>
  post.mockRejectedValueOnce(Object.assign(new Error("x"), { response: { status: 409, data } }));
const MISMATCH =
  "Your earlier order went through, so this changed cart was not sent. Open that order, then empty this cart and add only what is missing.";
const REPLAYED =
  "Your earlier order had already gone through. Nothing was added. A note or delivery choice you changed since then was not saved.";
const lost = () => post.mockRejectedValueOnce(new Error("Network Error"));

function mount() {
  const Page = require("./page").default as React.ComponentType;
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
}
/** The tab is gone: unmount, drop every module, mount again. */
function reload() {
  cleanup();
  const before = require("@/lib/api/buyer-submit-key");
  jest.resetModules();
  expect(require("@/lib/api/buyer-submit-key")).not.toBe(before); // a true fresh module state
  return mount();
}
async function press(calls: number) {
  fireEvent.click(await screen.findByRole("button", { name: /place order/i }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(calls));
}
const failed = () => screen.findByRole("alert");

beforeEach(() => {
  jest.resetModules();
  post.mockReset();
  jest.restoreAllMocks(); // a failed storage case must not leave setItem throwing
  localStorage.clear();
  seedCart();
});

describe("W-2762 buyer cart: the same order, pressed again after a lost answer", () => {
  it("reload: the second press sends the first key", async () => {
    lost();
    lost();
    mount();
    await press(1);
    await failed();
    reload();
    await press(2);
    expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]); // same body
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("same page, only the note changed: the second press sends the first key", async () => {
    lost();
    lost();
    mount();
    await press(1);
    await failed();
    fireEvent.change(screen.getByPlaceholderText("Special instructions…"), {
      target: { value: "Back door" },
    });
    await press(2);
    expect(post.mock.calls[1][1].items).toEqual(post.mock.calls[0][1].items); // same lines
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("same page, nothing changed: same key", async () => {
    lost();
    lost();
    mount();
    await press(1);
    await failed();
    await press(2);
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("after a success, the next order has a new key", async () => {
    post.mockResolvedValue({ data: { id: "o1", orderNumber: "ORD-1" } });
    mount();
    await press(1);
    await screen.findByText("Order placed");
    cleanup();
    seedCart(); // the buyer fills the same cart again
    mount();
    await press(2);
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  it("switching seller and back keeps this seller's key", async () => {
    lost();
    lost();
    mount();
    await press(1);
    await failed();
    const auth = require("@/lib/buyer-auth");
    auth.storeActiveSeller(seller("other"));
    auth.clearActiveSeller();
    await press(2);
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("logout clears the key", async () => {
    lost();
    lost();
    mount();
    await press(1);
    await failed();
    await require("@/lib/buyer-auth").buyerLogout();
    cleanup();
    seedCart(); // logout empties the cart
    mount();
    await press(2);
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  it("two buyers on one device never share a key", async () => {
    signIn("b1");
    lost();
    lost();
    mount();
    await press(1);
    await failed();
    cleanup();
    signIn("b2"); // no logout in between: the first buyer's session just lapsed
    mount();
    await press(2);
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  it("a key older than 24 hours is not reused", async () => {
    lost();
    lost();
    mount();
    await press(1);
    await failed();
    const later = Date.now() + 24 * 60 * 60 * 1000 + 1;
    const now = jest.spyOn(Date, "now").mockReturnValue(later);
    await press(2);
    now.mockRestore();
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  it("storage that refuses writes still places the order, and a retry keeps the key", async () => {
    mount();
    await screen.findByRole("button", { name: /place order/i });
    const full = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    lost();
    post.mockResolvedValueOnce({ data: { id: "o1", orderNumber: "ORD-1" } });
    await press(1);
    await failed();
    await press(2);
    await screen.findByText("Order placed");
    full.mockRestore();
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("a replayed answer says nothing was added, links the order, empties the cart, drops the key", async () => {
    post.mockResolvedValueOnce({ data: { id: "o1", orderNumber: "ORD-1", replayed: true } });
    mount();
    await press(1);
    expect(await screen.findByText(REPLAYED)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open that order" }).getAttribute("href")).toBe(
      "/buyer/portal/acme/orders/o1",
    );
    expect(screen.queryByText("Order placed")).toBeNull();
    expect(stored()).toEqual([]);
    expect(submitKeys()).toEqual([]);
  });

  it("an edited cart after the first order landed: the words, the link, and Empty cart", async () => {
    refused({ code: "IDEMPOTENCY_KEY_CART_MISMATCH", orderId: "o-9", message: "raw server text" });
    lost();
    mount();
    await press(1);
    expect((await failed()).textContent).toContain(MISMATCH);
    expect(screen.getByRole("link", { name: "Open that order" }).getAttribute("href")).toBe(
      "/buyer/portal/acme/orders/o-9",
    );
    expect(screen.queryByText(/raw server text/)).toBeNull();
    expect(stored()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Empty cart" }));
    expect(stored()).toEqual([]);
    expect(submitKeys()).toEqual([]);
    cleanup();
    seedCart();
    mount();
    await press(2);
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  it("an edited cart refusal with no order id links My orders instead", async () => {
    refused({ code: "IDEMPOTENCY_KEY_CART_MISMATCH" });
    mount();
    await press(1);
    expect((await failed()).textContent).toContain(MISMATCH);
    expect(screen.getByRole("link", { name: "Check My orders" }).getAttribute("href")).toBe(
      "/buyer/portal/acme/orders",
    );
    expect(screen.queryByRole("link", { name: "Open that order" })).toBeNull();
    expect(screen.getByRole("button", { name: "Empty cart" })).toBeTruthy();
  });

  it("the buyer removing the last line drops the key", async () => {
    lost();
    mount();
    await press(1);
    await failed();
    fireEvent.click(screen.getAllByRole("button", { name: "Remove Widget" })[0]!);
    expect(stored()).toEqual([]);
    expect(submitKeys()).toEqual([]);
  });
});
