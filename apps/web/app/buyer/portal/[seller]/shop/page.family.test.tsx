import * as React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ToastProvider } from "@routeflow/ui/web";
import type { BuyerProduct } from "@routeflow/types";
import BuyerShopPage from "./page";

/**
 * W-4027: the shop shows one tile (or list row) per main product, and a window with one line per variant. The cart is
 * the real one, so "6 Adds = 6 cart lines" is read back from what checkout would send.
 */
const mockProducts = jest.fn();
const mockPromotions = jest.fn();
const mockFavorites = jest.fn();
const mockAddFavorite = jest.fn();
const mockSubscribe = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ seller: "acme" }),
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ children, ...rest }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...rest}>{children}</a>
  ),
}));
jest.mock("@/lib/buyer-auth-context", () => ({
  useBuyerAuth: () => ({
    buyer: { id: "b1" },
    activeSeller: { tenant: { id: "t1", slug: "acme", name: "Acme" } },
  }),
}));
jest.mock("@/components/SellerUnavailableLine", () => ({ SellerUnavailableLine: () => null }));
jest.mock("@/lib/api/buyer", () => ({
  ...jest.requireActual("@/lib/api/buyer"),
  useBuyerProducts: (params: unknown) => mockProducts(params),
  useBuyerCatalogCounts: () => ({ data: undefined }),
  useBuyerPromotions: () => ({ data: mockPromotions() }),
  useBuyerReplenishment: () => ({ data: [] }),
  useBuyerShelf: () => ({ data: undefined }),
  useBuyerFavorites: () => ({ data: mockFavorites() }),
  useBuyerAddFavorite: () => ({ mutate: mockAddFavorite }),
  useBuyerRemoveFavorite: () => ({ mutate: jest.fn() }),
  useBuyerStockAlerts: () => ({ data: { productIds: [] } }),
  useSubscribeStockAlert: () => ({ mutate: mockSubscribe }),
  useUnsubscribeStockAlert: () => ({ mutate: jest.fn() }),
}));

const product = (id: string, over: Partial<BuyerProduct> = {}): BuyerProduct => ({
  id,
  name: id,
  description: null,
  sku: null,
  barcode: null,
  unit: "ea",
  category: "Snacks",
  buyerPrice: 55,
  unitsPerBox: null,
  thumbnailUrl: null,
  imageKeys: [],
  isFeatured: false,
  isNew: false,
  isDeal: false,
  imageUrls: [],
  inStock: true,
  stockStatus: "IN_STOCK",
  stockLeft: null,
  ...over,
});
const FAMILY = { id: "fam", name: "Acme 50K 5ct" };
const FLAVORS = ["Mint", "Grape", "Peach", "Lime", "Cola", "Berry"];
const nameOf = (flavor: string) => `Acme 50K - ${flavor} - 5ct`;
const flavor = (f: string, over: Partial<BuyerProduct> = {}) =>
  product(f.toLowerCase(), { name: nameOf(f), family: FAMILY, ...over });
const six = () => FLAVORS.map((f) => flavor(f, f === "Lime" ? { buyerPrice: 48.75 } : {}));

let list: BuyerProduct[] = [];
const CART = "buyerCart_b1_acme";
const cartLines = () =>
  (
    JSON.parse(localStorage.getItem(CART) ?? '{"items":[]}').items as Array<{
      productId: string;
      qty: number;
    }>
  ).map((i) => [i.productId, i.qty]);
const page = () => (
  <ToastProvider>
    <BuyerShopPage />
  </ToastProvider>
);
const open = () => {
  fireEvent.click(screen.getByRole("button", { name: "Choose from Acme 50K 5ct" }));
  return within(screen.getByRole("dialog"));
};
const add = (w: ReturnType<typeof open>, f: string) =>
  fireEvent.click(w.getByRole("button", { name: `Add ${nameOf(f)}` }));

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  list = [...six(), product("single", { name: "Acme Cola", buyerPrice: 9 })];
  mockPromotions.mockReturnValue([]);
  mockFavorites.mockReturnValue([]);
  mockProducts.mockImplementation(() => ({
    data: {
      data: list,
      meta: { total: 2, products: list.length, page: 1, limit: 20, totalPages: 1 },
    },
  }));
});

describe("shop: one tile per main product", () => {
  it("six flavors are one tile with the count and the lowest price; a single product is as today", () => {
    render(page());
    const tile = screen.getByTestId("family-tile");
    expect(tile).toHaveTextContent("Acme 50K 5ct");
    expect(tile).toHaveTextContent("6 options");
    expect(tile).toHaveTextContent("from $48.75");
    const single = screen.getByTestId("product-tile");
    expect(single).toHaveTextContent("Acme Cola");
    expect(within(single).getByRole("button", { name: /^add$/i })).toBeInTheDocument();
    expect(
      screen.getByText(/Showing 1 to 2 of 2 main products \(7 with every option\)/),
    ).toBeVisible();
  });

  it("only the shop's own list asks for families; the search suggestions do not", () => {
    render(page());
    const asked = mockProducts.mock.calls.map(([p]) => p as Record<string, unknown>);
    expect(asked.some((p) => p.sort === "best" && p.group === "family")).toBe(true);
    expect(asked.filter((p) => p.limit === 6).every((p) => !("group" in p))).toBe(true);
  });

  it("without families the page says what it said before", () => {
    list = [product("a"), product("b")];
    render(page());
    expect(screen.getByText("Showing 1 to 2 of 2 products")).toBeVisible();
    expect(screen.queryByTestId("family-tile")).toBeNull();
    expect(screen.getAllByTestId("product-tile")).toHaveLength(2);
  });

  it("one price for all shows no 'from'; two families side by side stay two tiles", () => {
    const other = { id: "fam2", name: "Acme Wraps" };
    list = [
      flavor("Mint"),
      flavor("Grape"),
      product("w1", { family: other }),
      product("w2", { family: other }),
    ];
    render(page());
    const [first, second] = screen.getAllByTestId("family-tile");
    expect(first).toHaveTextContent("$55.00");
    expect(first).not.toHaveTextContent("from");
    expect(second).toHaveTextContent("Acme Wraps");
  });

  it("the same number per piece and per case is not one price: 'from'", () => {
    list = [flavor("Mint"), flavor("Grape", { unitsPerBox: 12 })];
    render(page());
    expect(screen.getByTestId("family-tile")).toHaveTextContent("from $55.00");
  });

  it("the lowest price is the promoted one, the same number the window and the cart show", () => {
    mockPromotions.mockReturnValue([
      {
        id: "promo",
        name: "Deal",
        type: "PERCENT",
        value: 10,
        scope: "PRODUCTS",
        productIds: ["lime"],
        category: null,
        endsAt: "2099-01-01",
      },
    ]);
    render(page());
    const expected = screen.getByTestId("family-tile").textContent!.match(/from (\$[\d.]+)/)![1];
    expect(expected).toBe("$43.88");
    const w = open();
    const line = w.getByText(nameOf("Lime")).closest("li")!;
    expect(line).toHaveTextContent("$43.88");
    expect(within(line).getByText("$48.75").className).toMatch(/\bstrike\b/);
  });

  it("list view: one row per main product, and Choose opens the same window", () => {
    localStorage.setItem("rf:buyer:shop:view", "list");
    render(page());
    expect(screen.getAllByRole("row")).toHaveLength(3); // the heading, the family, the single product
    expect(screen.getByTestId("family-tile")).toHaveTextContent("from $48.75");
    add(open(), "Mint");
    expect(cartLines()).toEqual([["mint", 1]]);
  });
});

describe("shop: the window with one line per variant", () => {
  it("6 Adds are 6 cart lines; the window and the tile count them", () => {
    render(page());
    const w = open();
    expect(w.getAllByRole("listitem")).toHaveLength(6);
    FLAVORS.forEach((f) => add(w, f));
    expect(cartLines()).toEqual(FLAVORS.map((f) => [f.toLowerCase(), 1]));
    expect(w.getByText("6 in cart")).toBeVisible();
    fireEvent.click(w.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("family-tile")).toHaveTextContent("6 in cart");
    expect(cartLines()).toHaveLength(6); // closing keeps the cart
  });

  it("adding twice is 2 on one line; a typed number is that line's quantity", () => {
    render(page());
    const w = open();
    add(w, "Mint");
    fireEvent.click(w.getByRole("button", { name: `Increase ${nameOf("Mint")}` }));
    expect(cartLines()).toEqual([["mint", 2]]);
    const box = w.getByRole("textbox", { name: "Quantity" });
    fireEvent.change(box, { target: { value: "12" } });
    fireEvent.blur(box);
    expect(cartLines()).toEqual([["mint", 12]]);
  });

  it("taking a line off offers Undo, which puts the same quantity back", async () => {
    render(page());
    const w = open();
    add(w, "Mint");
    const box = w.getByRole("textbox", { name: "Quantity" });
    fireEvent.change(box, { target: { value: "3" } });
    fireEvent.blur(box);
    fireEvent.change(box, { target: { value: "0" } });
    fireEvent.blur(box);
    expect(cartLines()).toEqual([]);
    fireEvent.click(await screen.findByText("Undo"));
    await waitFor(() => expect(cartLines()).toEqual([["mint", 3]]));
    expect(screen.getByRole("dialog")).toBeInTheDocument(); // Undo does not close the window
  });

  it("focus goes into the window; Escape closes it and focus goes back to Choose", async () => {
    render(page());
    const choose = screen.getByRole("button", { name: "Choose from Acme 50K 5ct" });
    choose.focus();
    const w = open();
    add(w, "Grape");
    const dialog = screen.getByRole("dialog");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(choose).toHaveFocus());
    expect(cartLines()).toEqual([["grape", 1]]);
  });

  it.each([
    [false, "Out of stock", "Notify me"],
    [true, "Ships when restocked", "Add"],
  ])("no stock, back-order %s: '%s' and '%s'", (canBackorder, text, button) => {
    list[1] = flavor("Grape", { stockStatus: "OUT_OF_STOCK", inStock: false, canBackorder });
    render(page());
    const w = open();
    expect(w.getByText(text)).toBeVisible();
    fireEvent.click(w.getByRole("button", { name: `${button} ${nameOf("Grape")}` }));
    expect(cartLines()).toEqual(canBackorder ? [["grape", 1]] : []);
    expect(mockSubscribe.mock.calls).toEqual(canBackorder ? [] : [["grape"]]);
  });

  it("all out of stock: the tile says so and still opens, so Notify me stays in reach", () => {
    list = list.slice(0, 2).map((p) => ({ ...p, stockStatus: "OUT_OF_STOCK", inStock: false }));
    render(page());
    expect(screen.getByTestId("family-tile")).toHaveTextContent("Out of stock");
    expect(open().getAllByRole("button", { name: /^Notify me/ })).toHaveLength(2);
  });

  it("a boxed variant goes in as a case and can switch to each", () => {
    list[0] = flavor("Mint", { unitsPerBox: 12 });
    render(page());
    const w = open();
    add(w, "Mint");
    expect(cartLines()).toEqual([["mint", 12]]);
    expect(w.getByText("1 in cart")).toBeVisible(); // one Case, what the quantity box shows
    fireEvent.click(w.getByRole("button", { name: `Order ${nameOf("Mint")} by the each` }));
    expect(cartLines()).toEqual([["mint", 12]]);
    expect(w.getByText("12 in cart")).toBeVisible();
  });

  it("the heart works per variant, and the name opens that variant's page", () => {
    render(page());
    const w = open();
    fireEvent.click(w.getByRole("button", { name: `Add ${nameOf("Peach")} to favorites` }));
    expect(mockAddFavorite).toHaveBeenCalledWith("peach");
    expect(w.getByRole("link", { name: nameOf("Peach") })).toHaveAttribute(
      "href",
      "/buyer/portal/acme/shop/peach",
    );
  });

  it("a deal without a lower price is told per variant, and on the tile only when every variant has it", () => {
    const bogo = (productIds: string[]) => [
      {
        id: "bogo",
        name: "Bogo",
        type: "BUY_N_GET_M",
        value: 1,
        minQty: 5,
        scope: "PRODUCTS",
        productIds,
        category: null,
        bannerText: "Buy 5 get 1 free",
        endsAt: "2099-01-01",
      },
    ];
    mockPromotions.mockReturnValue(bogo(["mint"]));
    const view = render(page());
    expect(screen.getByTestId("family-tile")).not.toHaveTextContent("Buy 5 get 1 free");
    const w = open();
    expect(w.getByText(nameOf("Mint")).closest("li")).toHaveTextContent("Buy 5 get 1 free");
    expect(w.getByText(nameOf("Lime")).closest("li")).not.toHaveTextContent("Buy 5 get 1 free");
    fireEvent.click(w.getByRole("button", { name: "Done" }));
    mockPromotions.mockReturnValue(bogo(FLAVORS.map((f) => f.toLowerCase())));
    view.rerender(page());
    expect(screen.getByTestId("family-tile")).toHaveTextContent("Buy 5 get 1 free");
  });

  it("the window stays while the list behind it loads again without its products", () => {
    const view = render(page());
    open();
    list = [product("single")];
    view.rerender(page());
    expect(within(screen.getByRole("dialog")).getAllByRole("listitem")).toHaveLength(6);
  });

  it("names are never cut and every button is at least 44 px", () => {
    render(page());
    const w = open();
    add(w, "Mint");
    for (const f of FLAVORS)
      expect(w.getByText(nameOf(f)).className).not.toMatch(/truncate|line-clamp/);
    for (const b of w.getAllByRole("button"))
      expect(b.className).toMatch(/\b(min-h-11|h-11|min-h-\[44px\])\b|min-h-\[44px\]/);
  });

  it("a typed number counts when Escape closes the window, as it does with Done", () => {
    render(page());
    let w = open();
    add(w, "Mint");
    const box = w.getByRole("textbox", { name: "Quantity" });
    box.focus();
    fireEvent.change(box, { target: { value: "12" } });
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(cartLines()).toEqual([["mint", 12]]);
    w = open();
    expect(w.getByRole("textbox", { name: "Quantity" })).toHaveValue("12");
  });

  it("0 in one flavor, then a press on another's count or Add: the focus goes where the press goes", () => {
    render(page());
    const w = open();
    add(w, "Mint");
    add(w, "Grape");
    const [mint, grape] = w.getAllByRole("textbox", { name: "Quantity" });
    mint.focus();
    fireEvent.change(mint, { target: { value: "0" } });
    fireEvent.blur(mint, { relatedTarget: grape }); // the press on Grape: Mint's box goes before the focus arrives
    expect(grape).toHaveFocus();
    fireEvent.change(grape, { target: { value: "7" } });
    fireEvent.blur(grape);
    expect(cartLines()).toEqual([["grape", 7]]);
  });

  it("a flavor sold by the case keeps its height: the Case / Each switch has its place before Add", () => {
    list[0] = flavor("Mint", { unitsPerBox: 12 });
    render(page());
    const w = open();
    const unit = () => w.getByTestId("cart-line-unit");
    expect(unit()).toHaveClass("invisible");
    add(w, "Mint");
    expect(unit()).not.toHaveClass("invisible");
  });

  it("the keyboard stays at the flavor after Add, and after its number is set to 0", () => {
    render(page());
    const w = open();
    const rowOf = (f: string) => w.getByText(nameOf(f)).closest("li")!;
    expect(rowOf("Berry")).not.toContainElement(document.activeElement as HTMLElement);
    const button = w.getByRole("button", { name: `Add ${nameOf("Grape")}` });
    button.focus();
    fireEvent.click(button);
    const at = document.activeElement as HTMLElement;
    expect(at).toHaveAccessibleName(nameOf("Grape"));
    expect(rowOf("Grape")).toContainElement(at);
    expect(at).toContainElement(w.getByRole("button", { name: `Increase ${nameOf("Grape")}` }));
    const box = w.getByRole("textbox", { name: "Quantity" });
    box.focus();
    fireEvent.change(box, { target: { value: "0" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(cartLines()).toEqual([]);
    expect(document.activeElement).toContainElement(
      w.getByRole("button", { name: `Add ${nameOf("Grape")}` }),
    );
  });

  it("with the Undo message open, the first Escape closes the window and the message stays", async () => {
    render(page());
    const w = open();
    add(w, "Mint");
    fireEvent.click(w.getByRole("button", { name: `Remove ${nameOf("Mint")} from cart` }));
    await screen.findByText("Undo");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByText("Undo")); // still there
    await waitFor(() => expect(cartLines()).toEqual([["mint", 1]]));
  });

  it("messages sit above the window's Done button while it is open, and where they were after", () => {
    render(page());
    const inset = () => document.documentElement.style.getPropertyValue("--toast-bottom-inset");
    expect(inset()).toBe("");
    const w = open();
    expect(inset()).toBe("calc(4vh + 7rem)");
    fireEvent.click(w.getByRole("button", { name: "Done" }));
    expect(inset()).toBe("");
  });

  it("favorites: taking a heart off drops it from the list behind; the window keeps the line and its cart", () => {
    mockFavorites.mockReturnValue([{ productId: "mint" }, { productId: "grape" }]);
    list = [flavor("Mint"), flavor("Grape")];
    const view = render(page());
    add(open(), "Mint");
    mockFavorites.mockReturnValue([{ productId: "grape" }]);
    list = [flavor("Grape", { family: undefined, buyerPrice: 60 })]; // what the server answers for the one left
    view.rerender(page());
    const w = within(screen.getByRole("dialog"));
    expect(w.getAllByRole("listitem")).toHaveLength(2);
    expect(w.getByRole("button", { name: `Add ${nameOf("Mint")} to favorites` })).toBeVisible();
    expect(w.getByText("$60.00")).toBeVisible(); // the line still listed follows the new answer
    fireEvent.click(w.getByRole("button", { name: "Done" }));
    expect(screen.queryByTestId("family-tile")).toBeNull();
    expect(screen.getByTestId("product-tile")).toHaveTextContent(nameOf("Grape"));
    expect(cartLines()).toEqual([["mint", 1]]);
  });

  it("the window and the number of options hold exactly what the server sent, never a sibling", () => {
    list = [flavor("Mint"), flavor("Grape")]; // the server left four flavors out
    render(page());
    expect(screen.getByTestId("family-tile")).toHaveTextContent("2 options");
    const w = open();
    expect(w.getByText("2 options")).toBeVisible();
    expect(w.getAllByRole("link").map((a) => a.textContent)).toEqual([
      nameOf("Mint"),
      nameOf("Grape"),
    ]);
  });

  it("a cart saved before this change keeps its lines, and the family counts them", () => {
    const old = [
      { productId: "mint", name: "Mint", unit: "ea", qty: 3 },
      { productId: "elsewhere", name: "Other", unit: "ea", qty: 2 },
    ];
    localStorage.setItem(CART, JSON.stringify({ items: old }));
    render(page());
    expect(screen.getByTestId("family-tile")).toHaveTextContent("3 in cart");
    add(open(), "Grape");
    expect(cartLines()).toEqual([
      ["mint", 3],
      ["elsewhere", 2],
      ["grape", 1],
    ]);
  });

  it("390 px: a sheet over the full width, each line stacked, nothing that forces a width", () => {
    const wide = window.matchMedia;
    window.matchMedia = ((q: string) => ({ ...wide(q), matches: /max-width/.test(q) })) as never;
    try {
      render(page());
      const w = open();
      const sheet = screen.getByRole("dialog");
      expect(sheet.className).toMatch(/\binset-x-0\b/);
      for (const li of w.getAllByRole("listitem")) expect(li.className).toMatch(/\bflex-col\b/);
      for (const a of w.getAllByRole("link"))
        expect(a.className).toContain("overflow-wrap:anywhere");
      for (const el of sheet.querySelectorAll("ul, ul *"))
        expect(el.getAttribute("class") ?? "").not.toMatch(/min-w-\[\d{3}|overflow-x|\btruncate\b/);
    } finally {
      window.matchMedia = wide;
    }
  });
});
