import * as React from "react";
import {
  act,
  render,
  renderHook,
  screen,
  fireEvent,
  waitFor,
  cleanup,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { queryClientWithGlobalErrorToast } from "@/test-utils/global-error-toast";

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
let capability: { acceptingOrders: boolean } | undefined;
jest.mock("@/lib/api/buyer-capabilities", () => ({
  useBuyerSellerCapabilities: () => ({ data: capability, isLoading: false, isError: false }),
}));

const post = jest.fn();
const get = jest.fn(); // only the earlier order is read through the client here
jest.mock("@/lib/buyer-api-client", () => ({
  __esModule: true,
  buyerApiClient: { post: (...a: unknown[]) => post(...a), get: (...g: unknown[]) => get(...g) },
  default: { post: (...a: unknown[]) => post(...a), get: (...g: unknown[]) => get(...g) },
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
  "Your earlier order went through with what was in your cart then. Nothing more was sent.";
const REPLAYED =
  "Your earlier order had already gone through. Nothing was added twice. A note or delivery choice you changed since then was not saved.";
const lost = () => post.mockRejectedValueOnce(new Error("Network Error"));

function mount(prime?: (client: QueryClient) => void) {
  const Page = require("./page").default as React.ComponentType;
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false, staleTime: 60_000 } },
  });
  prime?.(client);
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
  get.mockReset();
  get.mockImplementation(() => new Promise(() => undefined));
  capability = undefined;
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

  it("a replayed answer says nothing was added twice, links the order, empties the cart, drops the key", async () => {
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
    cleanup();
    seedCart();
    mount();
    await press(2);
    expect(keyOf(1)).toBe(keyOf(0));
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

  it.each(["the bin", "minus at 1"])(
    "the buyer taking the last line out with %s keeps the key",
    async (how) => {
      localStorage.setItem(
        CART,
        JSON.stringify({ items: [{ productId: "p1", qty: 1, name: "Widget", unit: "Each" }] }),
      );
      lost();
      mount();
      await press(1);
      await failed();
      const name = how === "the bin" ? "Remove Widget" : "Decrease Widget";
      fireEvent.click(screen.getAllByRole("button", { name })[0]!);
      expect(stored()).toEqual([]);
      expect(submitKeys()).toHaveLength(1);
    },
  );

  /** The Shop's bin and its Undo, through the same cart hook the Shop page uses. */
  function shopBinThenPutBack() {
    const { useBuyerCart } = require("@/lib/buyer-cart");
    const shop = renderHook(() => useBuyerCart("b1", "acme"));
    const line = (shop.result.current as any).items[0];
    act(() => (shop.result.current as any).updateQty("p1", 0));
    expect(stored()).toEqual([]);
    act(() => (shop.result.current as any).addItem(line));
    expect(stored()).toHaveLength(1);
    shop.unmount();
  }

  it("the Shop bin and then Undo: the next press sends the first key", async () => {
    lost();
    lost();
    mount();
    await press(1);
    await failed();
    cleanup();
    shopBinThenPutBack();
    mount();
    await press(2);
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("the only line binned and added again while the answer is pending, then lost: same key", async () => {
    let fail!: (e: Error) => void;
    post.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    lost();
    mount();
    await press(1);
    cleanup(); // over to the Shop
    shopBinThenPutBack();
    await act(async () => fail(new Error("Network Error")));
    mount();
    await press(2);
    expect(keyOf(1)).toBe(keyOf(0));
  });

  const mismatch = { code: "IDEMPOTENCY_KEY_CART_MISMATCH", orderId: "o-9" };
  const tooButton = () => screen.getByRole("button", { name: "Order this cart too" });
  const pressToo = () => fireEvent.click(tooButton());
  const sent = (n: number) => post.mock.calls[n]![1] as Record<string, unknown>;
  const calls = (n: number) => waitFor(() => expect(post).toHaveBeenCalledTimes(n));

  it("a cart changed after a fold is the same refusal (IDEMPOTENCY_KEY_CONFLICT, CART_MISMATCH)", async () => {
    refused({ code: "IDEMPOTENCY_KEY_CONFLICT", reason: "CART_MISMATCH", orderId: "o-9" });
    mount();
    await press(1);
    expect((await failed()).textContent).toContain(MISMATCH);
    expect(screen.getByRole("link", { name: "Open that order" })).toBeTruthy();
    expect(tooButton()).toBeTruthy();
    expect(screen.getByRole("button", { name: "Empty cart" })).toBeTruthy();
  });

  it("Order this cart too: a new key, its own order, then the cart and both keys are gone", async () => {
    refused(mismatch);
    post.mockResolvedValueOnce({ data: { id: "o2", orderNumber: "ORD-2" } });
    mount();
    await press(1);
    await failed();
    expect(
      screen.getByText("This orders everything in the cart again, on top of your earlier order."),
    ).toBeTruthy();
    pressToo();
    await screen.findByText("Order placed");
    expect(sent(1).forceNew).toBe(true);
    expect(sent(1)).not.toHaveProperty("again");
    expect(keyOf(1)).not.toBe(keyOf(0));
    expect(stored()).toEqual([]);
    expect(submitKeys()).toEqual([]);
  });

  it("Order this cart too with its own answer lost: the next press reuses that key", async () => {
    refused(mismatch);
    lost();
    refused(mismatch);
    lost();
    mount();
    await press(1);
    await failed();
    pressToo();
    await calls(2);
    await screen.findByText(/couldn't confirm your order/i);
    pressToo(); // the box is still there
    await calls(3);
    expect(keyOf(2)).toBe(keyOf(1));
    cleanup();
    mount(); // after a reload the main button is refused again, and the box sends the same key
    await press(4);
    expect(keyOf(3)).toBe(keyOf(0));
  });

  it("Place order alone never sends Order this cart too", async () => {
    refused(mismatch);
    refused(mismatch);
    mount();
    await press(1);
    await failed();
    await press(2);
    expect(sent(1).forceNew).toBe(false);
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("Order this cart too refused as changed (it had landed): the next one is a new key", async () => {
    refused(mismatch);
    refused({ ...mismatch, orderId: "o-10" });
    lost();
    mount();
    await press(1);
    await failed();
    pressToo();
    await calls(2);
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Open that order" }).getAttribute("href")).toContain(
        "o-10",
      ),
    );
    pressToo();
    await calls(3);
    expect(keyOf(2)).not.toBe(keyOf(1));
  });

  it("opening the earlier order keeps the cart and the key", async () => {
    refused(mismatch);
    mount();
    await press(1);
    await failed();
    fireEvent.click(screen.getByRole("link", { name: "Open that order" }));
    expect(stored()).toHaveLength(1);
    expect(submitKeys()).toHaveLength(1);
  });

  it.each([
    ["held by another order", { code: "IDEMPOTENCY_KEY_CONFLICT", reason: "HELD_BY_OTHER_ORDER" }],
    ["the new-order path's code", { code: "IDEMPOTENCY_KEY_OTHER_ORDER" }],
    [
      "the fold's uncoded refusal",
      { message: "Idempotency-Key already used for a different order" },
    ],
  ])("a key %s: nothing was sent, and Send order uses a new key", async (_name, body) => {
    refused(body);
    lost();
    mount();
    await press(1);
    const alert = await failed();
    expect(alert.textContent).toContain("Your order was not sent. Your cart is unchanged.");
    expect(alert.textContent).not.toMatch(/idempotency/i);
    fireEvent.click(screen.getByRole("button", { name: "Send order" }));
    await calls(2);
    expect(keyOf(1)).not.toBe(keyOf(0));
    expect(stored()).toHaveLength(1);
  });

  it.each([
    [409, "MERGE_IN_PROGRESS"],
    [503, "LOCK_UNAVAILABLE"],
  ])(
    "%s %s: says an earlier change is still saving, and the next press keeps the key",
    async (status, code) => {
      post.mockRejectedValueOnce(
        Object.assign(new Error("x"), {
          response: { status, data: { code, message: "raw server text" } },
        }),
      );
      lost();
      mount();
      await press(1);
      expect((await failed()).textContent).toBe(
        "We're still saving an earlier change to your orders. Wait a moment, then press the button again.",
      );
      await press(2);
      expect(keyOf(1)).toBe(keyOf(0));
    },
  );

  it("an earlier order saved as a draft keeps its words and gets the same way out", async () => {
    refused({ code: "IDEMPOTENCY_KEY_DRAFT_MISMATCH", orderId: "o-9" });
    mount();
    await press(1);
    const alert = await failed();
    expect(alert.textContent).toContain("Your order was already placed. Open it.");
    expect(alert.textContent).toContain("This cart was not sent.");
    expect(tooButton()).toBeTruthy();
    expect(screen.getByRole("button", { name: "Empty cart" })).toBeTruthy();
  });

  it("a replay drops only the key it sent, not a newer one from another tab", async () => {
    post.mockImplementationOnce(async () => {
      for (const k of submitKeys())
        localStorage.setItem(k, JSON.stringify({ key: "other-tab", at: Date.now() }));
      return { data: { id: "o1", orderNumber: "ORD-1", replayed: true } };
    });
    mount();
    await press(1);
    await screen.findByText(REPLAYED);
    expect(submitKeys()).toHaveLength(1);
  });

  it("the earlier-order page has a heading and Continue Shopping", async () => {
    post.mockResolvedValueOnce({ data: { id: "o1", orderNumber: "ORD-1", replayed: true } });
    mount();
    await press(1);
    expect(await screen.findByRole("heading", { name: "Order already placed" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /continue shopping/i })).toBeTruthy();
  });

  const CANCELLED = "Your earlier order was cancelled. This cart was not sent.";
  const dead = (status: string, id = "o-9") =>
    post.mockResolvedValueOnce({ data: { id, orderNumber: "ORD-9", replayed: true, status } });
  const emptyButton = () => screen.getByRole("button", { name: "Empty cart" });

  it("a repeat that points to a CANCELLED order keeps the cart and the key, and offers to order it", async () => {
    lost();
    dead("CANCELLED");
    post.mockResolvedValueOnce({ data: { id: "o2", orderNumber: "ORD-2" } });
    mount();
    await press(1);
    await failed();
    await press(2);
    await screen.findByText(CANCELLED);
    expect(screen.queryByText("Order already placed")).toBeNull();
    expect(screen.getByRole("link", { name: "Open that order" }).getAttribute("href")).toBe(
      "/buyer/portal/acme/orders/o-9",
    );
    expect(screen.queryByText(/on top of your earlier order/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Order this cart too" })).toBeNull();
    expect(emptyButton()).toBeTruthy();
    expect(stored()).toHaveLength(1);
    expect(submitKeys()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Order this cart" }));
    await screen.findByText("Order placed");
    expect(sent(2).forceNew).toBe(true);
    expect(keyOf(2)).not.toBe(keyOf(0));
    expect(stored()).toEqual([]);
    expect(submitKeys()).toEqual([]);
  });

  it("a repeat that points to a REFUSED order keeps the cart and the key: the changed-cart box", async () => {
    dead("REFUSED");
    mount();
    await press(1);
    expect((await failed()).textContent).toContain(MISMATCH);
    expect(tooButton()).toBeTruthy();
    expect(stored()).toHaveLength(1);
    expect(submitKeys()).toHaveLength(1);
  });

  const ORDER_KEY = ["buyer", "order", "o-9"];
  const cached = (status: string) => (client: QueryClient) =>
    client.setQueryData(ORDER_KEY, { id: "o-9", status });

  it.each(["CANCELLED"])(
    "a changed cart whose earlier order now reads %s: the cancelled box, over a cached answer",
    async (status) => {
      refused(mismatch);
      lost();
      get.mockResolvedValue({ data: { id: "o-9", status } });
      mount(cached("PENDING"));
      await press(1);
      await screen.findByText(CANCELLED);
      expect(get).toHaveBeenCalledWith("/buyer/orders/o-9");
      expect(screen.getByRole("link", { name: "Open that order" })).toBeTruthy();
      expect(screen.queryByText(/on top of your earlier order/)).toBeNull();
      expect(emptyButton()).toBeTruthy();
      expect(stored()).toHaveLength(1);
      expect(submitKeys()).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Order this cart" }));
      await calls(2);
      expect(sent(1).forceNew).toBe(true);
      expect(keyOf(1)).not.toBe(keyOf(0));
      expect(submitKeys()).toHaveLength(2);
    },
  );

  it("a REFUSED earlier order keeps the changed-cart words and the warning line", async () => {
    refused(mismatch);
    get.mockResolvedValue({ data: { id: "o-9", status: "REFUSED" } });
    mount();
    await press(1);
    await failed();
    await waitFor(() => expect(get).toHaveBeenCalled());
    await act(async () => undefined);
    expect(screen.getByRole("alert").textContent).toContain(MISMATCH);
    expect(screen.getByText(/on top of your earlier order/)).toBeTruthy();
    expect(tooButton()).toBeTruthy();
  });

  it("a changed cart keeps today's words while the earlier order loads", async () => {
    refused(mismatch);
    mount(cached("CANCELLED")); // only a fresh answer counts
    await press(1);
    expect((await failed()).textContent).toContain(MISMATCH);
    await waitFor(() => expect(get).toHaveBeenCalledWith("/buyer/orders/o-9"));
    expect(screen.getByRole("alert").textContent).toContain(MISMATCH);
    expect(tooButton()).toBeTruthy();
  });

  it("a changed cart keeps today's words when the earlier order cannot be read", async () => {
    refused(mismatch);
    get.mockRejectedValue(new Error("Network Error"));
    mount(cached("CANCELLED"));
    await press(1);
    await failed();
    await waitFor(() => expect(get).toHaveBeenCalled());
    await act(async () => undefined);
    expect(screen.getByRole("alert").textContent).toContain(MISMATCH);
    expect(tooButton()).toBeTruthy();
  });

  it("Order this cart too answered with a cancelled order: the first key stays, the next press is new", async () => {
    refused(mismatch);
    dead("CANCELLED", "o-10");
    lost();
    mount();
    await press(1);
    await failed();
    pressToo();
    await screen.findByText(CANCELLED);
    expect(submitKeys()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Order this cart" }));
    await calls(3);
    expect(keyOf(2)).not.toBe(keyOf(1));
  });

  it("during a send all three controls of the box are off, and Empty cart changes nothing", async () => {
    refused(mismatch);
    post.mockReturnValueOnce(new Promise(() => undefined));
    mount();
    await press(1);
    await failed();
    const link = screen.getByRole("link", { name: "Open that order" });
    expect(link.getAttribute("aria-disabled")).toBeNull();
    pressToo();
    await calls(2);
    await waitFor(() => expect(link.getAttribute("aria-disabled")).toBe("true"));
    expect(link.getAttribute("tabindex")).toBe("-1");
    expect(link.className).toContain("opacity-50");
    expect(fireEvent.click(link)).toBe(false); // default prevented: no navigation
    for (const button of [tooButton(), emptyButton()]) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
      expect(button.className).toContain("disabled:opacity-50");
    }
    const keys = submitKeys();
    fireEvent.click(emptyButton());
    expect(stored()).toHaveLength(1);
    expect(submitKeys()).toEqual(keys);
    expect(keys).toHaveLength(2);
  });

  it("a paused seller: the link and Empty cart still work, the order button is off and looks off", async () => {
    refused(mismatch);
    mount();
    await press(1);
    await failed();
    capability = { acceptingOrders: false };
    fireEvent.change(screen.getByPlaceholderText("Special instructions…"), {
      target: { value: "x" },
    });
    expect((tooButton() as HTMLButtonElement).disabled).toBe(true);
    expect(tooButton().className).toContain("disabled:opacity-50");
    const link = screen.getByRole("link", { name: "Open that order" });
    expect(link.getAttribute("aria-disabled")).toBeNull();
    expect((emptyButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(emptyButton());
    expect(stored()).toEqual([]);
    expect(submitKeys()).toHaveLength(1);
  });

  it("Send order looks off when it is off", async () => {
    refused({ code: "IDEMPOTENCY_KEY_OTHER_ORDER" });
    mount();
    await press(1);
    await failed();
    expect(screen.getByRole("button", { name: "Send order" }).className).toContain(
      "disabled:opacity-50",
    );
  });

  it("the warning line is tied to Order this cart too", async () => {
    refused(mismatch);
    mount();
    await press(1);
    await failed();
    const id = tooButton().getAttribute("aria-describedby")!;
    expect(document.getElementById(id)?.textContent).toBe(
      "This orders everything in the cart again, on top of your earlier order.",
    );
  });

  it("during a send the bin and minus change nothing; after it fails both work again", async () => {
    let fail!: (e: Error) => void;
    post.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    mount();
    await press(1);
    const minus = screen.getByRole("button", { name: "Decrease Widget" });
    const bin = () => screen.getAllByRole("button", { name: "Remove Widget" })[0]!;
    const keys = submitKeys();
    act(() => minus.click());
    act(() => bin().click());
    expect(stored()).toMatchObject([{ qty: 3 }]);
    expect(submitKeys()).toEqual(keys);
    expect(keys).toHaveLength(1);
    await act(async () => fail(new Error("Network Error")));
    await failed();
    fireEvent.click(minus);
    expect(stored()).toMatchObject([{ qty: 2 }]);
    fireEvent.click(bin());
    expect(stored()).toEqual([]);
    expect(submitKeys()).toEqual(keys);
  });

  const replayed = (id = "o-9", status = "PENDING") =>
    post.mockResolvedValueOnce({ data: { id, orderNumber: "ORD-9", replayed: true, status } });
  const placed = () => post.mockResolvedValueOnce({ data: { id: "o2", orderNumber: "ORD-2" } });
  /** The buyer takes the only line out by hand, then fills the cart again. */
  function binThenSameCart() {
    fireEvent.click(screen.getAllByRole("button", { name: "Remove Widget" })[0]!);
    cleanup();
    seedCart();
    mount();
  }

  it("the next day's same cart: the box, nothing emptied; Order this cart too places it", async () => {
    lost();
    replayed();
    placed();
    mount();
    await press(1);
    await failed();
    binThenSameCart();
    await press(2);
    expect((await failed()).textContent).toContain(MISMATCH);
    expect(screen.queryByText("Order already placed")).toBeNull();
    expect(screen.getByRole("link", { name: "Open that order" }).getAttribute("href")).toBe(
      "/buyer/portal/acme/orders/o-9",
    );
    expect(stored()).toHaveLength(1);
    expect(submitKeys()).toHaveLength(1);
    pressToo();
    await screen.findByText("Order placed");
    expect(keyOf(2)).not.toBe(keyOf(0));
    expect(stored()).toEqual([]);
    expect(submitKeys()).toEqual([]);
  });

  it("Order this cart too landed unseen, Empty cart, the same cart: no third order", async () => {
    refused(mismatch);
    lost(); // "too" landed
    refused(mismatch);
    replayed("o2");
    placed();
    mount();
    await press(1);
    await failed();
    pressToo();
    await calls(2);
    await screen.findByText(/couldn't confirm your order/i);
    fireEvent.click(emptyButton());
    cleanup();
    seedCart();
    mount();
    await press(3);
    await failed();
    pressToo();
    await screen.findByText(REPLAYED);
    expect(keyOf(3)).toBe(keyOf(1));
    expect(screen.getByRole("link", { name: "Open that order" }).getAttribute("href")).toBe(
      "/buyer/portal/acme/orders/o2",
    );
    expect(stored()).toEqual([]);
    expect(submitKeys()).toEqual([]);
    cleanup();
    seedCart();
    mount();
    await press(5);
    await screen.findByText("Order placed");
  });

  it("the Shop bin and then Undo after a lost answer that landed: the box, one order", async () => {
    lost();
    replayed();
    mount();
    await press(1);
    await failed();
    cleanup();
    shopBinThenPutBack();
    mount();
    await press(2);
    expect((await failed()).textContent).toContain(MISMATCH);
    expect(stored()).toHaveLength(1);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("lines binned and the first order never landed: the next cart is placed at once", async () => {
    lost();
    placed();
    mount();
    await press(1);
    await failed();
    binThenSameCart();
    await press(2);
    await screen.findByText("Order placed");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(submitKeys()).toEqual([]);
  });

  it("a marked key answered with a cancelled order: the cancelled box", async () => {
    lost();
    replayed("o-9", "CANCELLED");
    mount();
    await press(1);
    await failed();
    binThenSameCart();
    await press(2);
    expect((await failed()).textContent).toContain(CANCELLED);
  });

  it("marking a key does not restart its 24 hours", async () => {
    lost();
    mount();
    await press(1);
    await failed();
    const held = () => JSON.parse(localStorage.getItem(submitKeys()[0]!)!);
    const before = held();
    const later = jest.spyOn(Date, "now").mockReturnValue(before.at + 60 * 60 * 1000);
    fireEvent.click(screen.getAllByRole("button", { name: "Remove Widget" })[0]!);
    later.mockRestore();
    expect(held()).toEqual({ ...before, emptied: true });
  });
});

describe("W-2977: the answer is lost", () => {
  const UNSURE = "We couldn't confirm your order. Check Orders before you press the button again.";
  const failWith = (status: number, data: unknown) =>
    post.mockRejectedValueOnce(Object.assign(new Error("x"), { response: { status, data } }));
  it.each<[string, () => unknown]>([
    ["no answer", lost],
    ["a 500 with no words", () => failWith(500, {})],
    ["a 502 with no body", () => failWith(502, "")],
    ["a 504 page", () => failWith(504, "<html>Gateway Timeout</html>")],
    [
      "the API's plain 500",
      () => failWith(500, { statusCode: 500, message: "Internal server error" }),
    ],
  ])("%s: says where to look, keeps the cart, sends the same key", async (_n, answer) => {
    answer();
    answer();
    mount();
    await press(1);
    expect((await failed()).textContent).toBe(UNSURE);
    expect(stored()).toHaveLength(1);
    await press(2);
    expect(keyOf(1)).toBe(keyOf(0));
  });

  // At 390 px the message is drawn below the screen: each press brings it into view.
  it.each<[string, () => unknown, boolean]>([
    ["a lost answer", lost, false],
    ["a 500", () => failWith(500, {}), false],
    ["a refusal", () => failWith(400, { message: "Minimum order is $50." }), false],
    ["a lost answer, reduced motion", lost, true],
  ])("%s: the message is scrolled into view, again on the next press", async (_n, answer, calm) => {
    const scroll = jest.fn();
    Element.prototype.scrollIntoView = scroll;
    jest
      .spyOn(window, "matchMedia")
      .mockImplementation((q) => ({ matches: calm && q.includes("reduce") }) as MediaQueryList);
    answer();
    answer();
    mount();
    await press(1);
    const box = await failed();
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
    expect(scroll.mock.instances[0]).toBe(box);
    expect(scroll).toHaveBeenCalledWith({ block: "center", behavior: calm ? "auto" : "smooth" });
    await press(2);
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(2));
    expect(scroll.mock.instances[1]).toBe(await failed());
  });

  // The other box in the same place: the earlier order's answer.
  it("the earlier-order box is scrolled into view by the press that shows it, not on opening", async () => {
    const scroll = jest.fn();
    Element.prototype.scrollIntoView = scroll;
    refused({ code: "IDEMPOTENCY_KEY_CONFLICT", reason: "CART_MISMATCH", orderId: "o1" });
    mount();
    expect(scroll).not.toHaveBeenCalled();
    await press(1);
    const box = await failed();
    expect(box.textContent).toContain(MISMATCH);
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
    expect(scroll.mock.instances[0]).toBe(box);
    // "Order this cart too" with its answer lost: the new message is what scrolls, not the old box.
    lost();
    fireEvent.click(screen.getByRole("button", { name: "Order this cart too" }));
    const unsure = await screen.findByText(UNSURE);
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(2));
    expect(scroll.mock.instances[1]).toBe(unsure);
    // Pressed again: the old box does not jump into view while the answer is out.
    post.mockReturnValueOnce(new Promise(() => undefined));
    fireEvent.click(screen.getByRole("button", { name: "Order this cart too" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(scroll).toHaveBeenCalledTimes(2);
    reload();
    await screen.findByRole("button", { name: /place order/i });
    expect(scroll).toHaveBeenCalledTimes(2);
  });

  it("a 503 with a code keeps its own words", async () => {
    failWith(503, { code: "INVOICE_SWITCH_UNREADABLE", message: "Nothing was saved." });
    mount();
    await press(1);
    expect((await failed()).textContent).toBe("Nothing was saved.");
  });

  it.each<[string, boolean, number]>([
    ["while open, the page says it alone", false, 0],
    ["left while sending, the app says it", true, 1],
  ])("%s", async (_n, leave, times) => {
    const app = jest.fn();
    let drop!: (e: unknown) => void;
    post.mockReturnValueOnce(new Promise((_r, reject) => (drop = reject)));
    const Page = require("./page").default as React.ComponentType;
    const view = render(
      <QueryClientProvider client={queryClientWithGlobalErrorToast(app)}>
        <Page />
      </QueryClientProvider>,
    );
    await press(1);
    if (leave) view.unmount();
    await act(async () => drop(new Error("Network Error")));
    if (!leave) await failed();
    expect(app).toHaveBeenCalledTimes(times);
  });
});
